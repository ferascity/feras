const crypto = require('node:crypto');
const fs = require('node:fs');
const { Connection, Keypair, PublicKey, SystemProgram, Transaction, TransactionInstruction } = require('@coral-xyz/anchor').web3;
const { ASSOCIATED_TOKEN_PROGRAM_ID, TOKEN_PROGRAM_ID, getAssociatedTokenAddressSync } = require('@solana/spl-token');
const { configuredHouseLiquidity, countMarketBettors, inspectMarketPools } = require('./house-liquidity');

const CONFIG_SEED = Buffer.from('config');
const MARKET_SEED = Buffer.from('market');
const discriminator = (name) => crypto.createHash('sha256').update(`global:${name}`).digest().subarray(0, 8);
const u64 = (value) => { const out = Buffer.alloc(8); out.writeBigUInt64LE(BigInt(value)); return out; };
const outcome = (result) => ({ '1-0': 0, '1/2-1/2': 1, '0-1': 2 }[result]);
// feras_market::MarketError::NoWinningPool
const NO_WINNING_POOL = 6022;
// feras_market::MarketError::MarketNotLocked
const MARKET_NOT_LOCKED = 6018;

function required(name) { const value = process.env[name]?.trim(); if (!value) throw new Error(`${name} is required for automated market signing`); return value; }
function loadKeypair(path, name) {
  if (!path) throw new Error(`${name} is not configured`);
  return Keypair.fromSecretKey(Uint8Array.from(JSON.parse(fs.readFileSync(path, 'utf8'))));
}

class DevnetMarketSigner {
  constructor({ repository }) {
    this.repository = repository;
    this.connection = new Connection(required('FERAS_SOLANA_RPC_URL'), 'confirmed');
    this.programId = new PublicKey(required('FERAS_PROGRAM_ID'));
    this.mint = new PublicKey(required('FERAS_DEVNET_USDC_MINT'));
    this.treasury = new PublicKey(required('FERAS_TREASURY_TOKEN_ACCOUNT'));
    this.platform = loadKeypair(process.env.FERAS_AUTOMATION_PLATFORM_KEYPAIR_PATH, 'FERAS_AUTOMATION_PLATFORM_KEYPAIR_PATH');
    this.settlement = loadKeypair(process.env.FERAS_AUTOMATION_SETTLEMENT_KEYPAIR_PATH, 'FERAS_AUTOMATION_SETTLEMENT_KEYPAIR_PATH');
    if (!this.platform.publicKey.equals(new PublicKey(required('FERAS_PLATFORM_AUTHORITY'))) || !this.settlement.publicKey.equals(new PublicKey(required('FERAS_SETTLEMENT_AUTHORITY')))) throw new Error('Automation signer addresses do not match configured Devnet authorities');
    this.house = configuredHouseLiquidity({
      connection: this.connection,
      programId: this.programId,
      mint: this.mint,
    });
    if (this.house) {
      process.stdout.write(
        `[HouseLiquidity] Enabled for ${this.house.address} ($${this.house.seedUsdc} USDC seed per market)\n`,
      );
    }
  }

  async lookupMatchElos(match) {
    try {
      const board = await this.repository.getLeaderboard();
      const byId = new Map((board?.models || []).map((m) => [m.id, m.elo]));
      return {
        whiteElo: byId.get(match.white_profile?.id) ?? 1500,
        blackElo: byId.get(match.black_profile?.id) ?? 1500,
      };
    } catch {
      return { whiteElo: 1500, blackElo: 1500 };
    }
  }

  async reclaimHouseAfterFinish(match, addresses, { kind, winningOutcomeIndex = null }) {
    if (!this.house) return;
    try {
      await this.house.reclaimFromMarket(match, addresses, { kind, winningOutcomeIndex });
    } catch (error) {
      process.stderr.write(
        `[HouseLiquidity] Auto-${kind} failed for ${match.id}: ${error instanceof Error ? error.message : error}\n`,
      );
    }
  }

  addresses(matchId) {
    const matchHash = crypto.createHash('sha256').update(matchId, 'utf8').digest();
    const [config] = PublicKey.findProgramAddressSync([CONFIG_SEED], this.programId);
    const [market] = PublicKey.findProgramAddressSync([MARKET_SEED, matchHash], this.programId);
    const vault = getAssociatedTokenAddressSync(this.mint, market, true, TOKEN_PROGRAM_ID, ASSOCIATED_TOKEN_PROGRAM_ID);
    return { config, matchHash, market, vault };
  }

  async submit(command) {
    const match = await this.repository.getMatch(command.match_id);
    if (!match) throw new Error('Market command references a missing match');
    const addresses = this.addresses(match.id);

    // Safety net: if fewer than 2 outcomes hold bets OR only 1 unique bettor
    // participated in the game (e.g. house seeding is switched off in Admin),
    // cancel instead of settling so the solo bettor receives a 100% refund
    // with zero protocol fee.
    if (command.command_type === 'SETTLE') {
      try {
        const marketAccount = await this.connection.getAccountInfo(addresses.market, 'confirmed');
        const pools = inspectMarketPools(marketAccount?.data);
        let cancelReason = null;
        if (pools?.isOneSided) {
          cancelReason = 'One-sided market at settlement; cancelled automatically for 100% refunds.';
        } else if (pools && pools.total > 0) {
          const bettors = await countMarketBettors({
            connection: this.connection,
            programId: this.programId,
            marketAddress: addresses.market,
          });
          if (bettors.isSoloBettor) {
            cancelReason = 'Single bettor in match at settlement; cancelled automatically for 100% refund.';
          }
        }
        if (cancelReason) {
          const result = await this.send(this.build({ ...command, command_type: 'CANCEL' }, match), match);
          await this.reclaimHouseAfterFinish(match, addresses, { kind: 'refund' });
          return {
            ...result,
            error: cancelReason,
          };
        }
      } catch {
        // Proceed with normal settlement if inspection fails.
      }
    }

    try {
      const res = await this.send(this.build(command, match), match);

      // Option 1: Auto-seed newly created markets with Elo-weighted house liquidity
      // (only when enabled in Admin -> House Liquidity Settings).
      if (command.command_type === 'CREATE' && this.house) {
        try {
          const houseSettings = await this.repository.getHouseLiquiditySettings().catch(() => ({ enabled: true }));
          if (!houseSettings.enabled) {
            process.stdout.write(`[HouseLiquidity] Auto-seed disabled by admin; skipping ${match.id}\n`);
          } else {
            const elos = await this.lookupMatchElos(match);
            await this.house.seedMarket(match, addresses, elos);
          }
        } catch (seedErr) {
          process.stderr.write(
            `[HouseLiquidity] Auto-seed failed for ${match.id}: ${seedErr instanceof Error ? seedErr.message : seedErr}\n`,
          );
        }
      }

      if (command.command_type === 'SETTLE') {
        await this.reclaimHouseAfterFinish(match, addresses, {
          kind: 'claim',
          winningOutcomeIndex: outcome(command.payload.result),
        });
      } else if (command.command_type === 'CANCEL') {
        await this.reclaimHouseAfterFinish(match, addresses, { kind: 'refund' });
      }

      return res;
    } catch (error) {
      // An operator can force a result before the scheduled lock, or the lock
      // command can lag behind settlement. Lock first, then retry the settle.
      if (command.command_type === 'SETTLE' && error.customCode === MARKET_NOT_LOCKED) {
        await this.send(this.build({ ...command, command_type: 'LOCK' }, match), match);
        await this.repository.pool.query(
          "UPDATE matches SET status='LIVE', started_at=COALESCE(started_at, NOW()), updated_at=NOW() WHERE id=$1 AND status='SCHEDULED'",
          [match.id],
        );
        const result = await this.send(this.build(command, match), match);
        await this.reclaimHouseAfterFinish(match, addresses, {
          kind: 'claim',
          winningOutcomeIndex: outcome(command.payload.result),
        });
        return { ...result, error: 'Market was still open at settlement; locked automatically before settling.' };
      }
      // A market cannot be settled unless the winning outcome holds positions.
      // Cancelling instead enables refunds for everyone who did take a position.
      if (command.command_type === 'SETTLE' && error.customCode === NO_WINNING_POOL) {
        const result = await this.send(this.build({ ...command, command_type: 'CANCEL' }, match), match);
        await this.reclaimHouseAfterFinish(match, addresses, { kind: 'refund' });
        return { ...result, error: 'No winning positions at settlement; market cancelled with refunds enabled.' };
      }
      throw error;
    }
  }

  async send({ transaction, signer, attachedMarket }, match) {
    const latest = await this.connection.getLatestBlockhash('confirmed');
    transaction.feePayer = signer.publicKey;
    transaction.recentBlockhash = latest.blockhash;
    transaction.lastValidBlockHeight = latest.lastValidBlockHeight;
    transaction.sign(signer);
    const simulation = await this.connection.simulateTransaction(transaction, [signer]);
    if (simulation.value.err) {
      const code = simulation.value.err?.InstructionError?.[1]?.Custom;
      const error = new Error(`Devnet simulation failed: ${JSON.stringify(simulation.value.err)}`);
      if (typeof code === 'number') error.customCode = code;
      throw error;
    }
    const signature = await this.connection.sendRawTransaction(transaction.serialize());
    await this.connection.confirmTransaction({ signature, ...latest }, 'confirmed');
    if (attachedMarket) await this.repository.attachMarket(match.id, attachedMarket);
    return { status: 'CONFIRMED', signature };
  }

  build(command, match) {
    const addresses = this.addresses(match.id);
    if (command.command_type === 'CREATE') {
      const data = Buffer.concat([discriminator('create_market'), addresses.matchHash, u64(Math.floor(new Date(match.market_lock_time).getTime() / 1000))]);
      return { signer: this.platform, attachedMarket: { marketAddress: addresses.market.toBase58(), vaultAddress: addresses.vault.toBase58() }, transaction: new Transaction().add(new TransactionInstruction({ programId: this.programId, keys: [
        { pubkey: addresses.config, isSigner: false, isWritable: true }, { pubkey: addresses.market, isSigner: false, isWritable: true }, { pubkey: addresses.vault, isSigner: false, isWritable: true }, { pubkey: this.mint, isSigner: false, isWritable: false }, { pubkey: this.platform.publicKey, isSigner: true, isWritable: true }, { pubkey: TOKEN_PROGRAM_ID, isSigner: false, isWritable: false }, { pubkey: ASSOCIATED_TOKEN_PROGRAM_ID, isSigner: false, isWritable: false }, { pubkey: SystemProgram.programId, isSigner: false, isWritable: false },
      ], data })) };
    }
    if (command.command_type === 'LOCK') return { signer: this.platform, transaction: new Transaction().add(new TransactionInstruction({ programId: this.programId, keys: [{ pubkey: addresses.config, isSigner: false, isWritable: false }, { pubkey: addresses.market, isSigner: false, isWritable: true }, { pubkey: this.platform.publicKey, isSigner: true, isWritable: false }], data: discriminator('lock_market') })) };
    if (command.command_type === 'SETTLE') {
      const result = outcome(command.payload.result);
      if (result === undefined || !/^[0-9a-f]{64}$/i.test(command.payload.transcriptHash || '')) throw new Error('Settlement command has invalid result or transcript hash');
      return { signer: this.settlement, transaction: new Transaction().add(new TransactionInstruction({ programId: this.programId, keys: [
        { pubkey: addresses.config, isSigner: false, isWritable: false }, { pubkey: addresses.market, isSigner: false, isWritable: true }, { pubkey: addresses.vault, isSigner: false, isWritable: true }, { pubkey: this.treasury, isSigner: false, isWritable: true }, { pubkey: this.mint, isSigner: false, isWritable: false }, { pubkey: this.settlement.publicKey, isSigner: true, isWritable: false }, { pubkey: TOKEN_PROGRAM_ID, isSigner: false, isWritable: false },
      ], data: Buffer.concat([discriminator('settle_market'), Buffer.from([result]), Buffer.from(command.payload.transcriptHash, 'hex')]) })) };
    }
    if (command.command_type === 'CANCEL') return { signer: this.platform, transaction: new Transaction().add(new TransactionInstruction({ programId: this.programId, keys: [{ pubkey: addresses.config, isSigner: false, isWritable: false }, { pubkey: addresses.market, isSigner: false, isWritable: true }, { pubkey: this.platform.publicKey, isSigner: true, isWritable: false }], data: discriminator('cancel_market') })) };
    throw new Error(`Unsupported market command ${command.command_type}`);
  }
}

function configuredMarketSigner(repository) { return process.env.FERAS_MARKET_SIGNER_MODE === 'automated-devnet' ? new DevnetMarketSigner({ repository }) : null; }
module.exports = { DevnetMarketSigner, configuredMarketSigner };
