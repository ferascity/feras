'use strict';

/*
 * Automated House Liquidity Seeding & Recycling.
 *
 * Right after a Devnet market is created on-chain, the House Liquidity Wallet
 * places 3 Elo-weighted opening positions (White / Draw / Black) in one atomic
 * transaction. That eliminates cold-start 0.98x / NoWinningPool edge cases so
 * the very first human bettor always sees live ~2x / ~7x odds and real profit.
 *
 * Right after a market settles or cancels, the coordinator automatically claims
 * (or refunds) the house wallet's winning position(s) so the USDC float recycles
 * back into the house wallet after every match.
 */

const crypto = require('node:crypto');
const fs = require('node:fs');
const { Connection, Keypair, PublicKey, SystemProgram, Transaction, TransactionInstruction } =
  require('@coral-xyz/anchor').web3;
const {
  ASSOCIATED_TOKEN_PROGRAM_ID,
  TOKEN_PROGRAM_ID,
  getAssociatedTokenAddressSync,
} = require('@solana/spl-token');

const POSITION_SEED = Buffer.from('position');
const PLACE_POSITION_DISCRIMINATOR = Buffer.from([218, 31, 90, 75, 101, 209, 5, 253]);
const POSITION_DISCRIMINATOR = Buffer.from([170, 188, 143, 228, 122, 64, 247, 208]);
const CLAIM_DISCRIMINATOR = Buffer.from([62, 198, 214, 193, 213, 159, 108, 210]);
const CLAIM_REFUND_DISCRIMINATOR = Buffer.from([15, 16, 30, 161, 255, 228, 97, 60]);

const USDC_DECIMALS = 1_000_000;
const MIN_SIDE_USDC = 1;

function u64Bytes(value) {
  const out = Buffer.alloc(8);
  out.writeBigUInt64LE(BigInt(value));
  return out;
}

function readU64Number(data, offset) {
  return data.length >= offset + 8 ? Number(data.readBigUInt64LE(offset)) : 0;
}

/**
 * Inspect on-chain market account bytes to determine whether fewer than 2
 * outcomes hold bets (one-sided pool). Used as an Option 3 safety net if the
 * house wallet ever runs dry so a solo bettor gets a 100% refund instead of 98%.
 */
function inspectMarketPools(marketData) {
  if (!marketData || marketData.length < 179) return null;
  const status = marketData[144];
  const hasResult = marketData[145] === 1;
  const base = hasResult ? 147 : 146;
  const white = readU64Number(marketData, base);
  const draw = readU64Number(marketData, base + 8);
  const black = readU64Number(marketData, base + 16);
  const total = readU64Number(marketData, base + 24);
  const nonZeroSides = [white, draw, black].filter((v) => v > 0).length;
  return {
    status,
    white,
    draw,
    black,
    total,
    nonZeroSides,
    isOneSided: total > 0 && nonZeroSides < 2,
  };
}

/**
 * Summarize on-chain Position accounts for a market to count unique bettor
 * wallets. Used at settlement so that if only a single bettor participated in
 * a game (even across multiple outcomes), the market cancels cleanly and gives
 * them a 100% refund with zero protocol fee.
 *
 * Position layout (Anchor):
 *   0..8   discriminator
 *   8..40  market pubkey
 *   40..72 owner pubkey
 *   72     outcome index (u8)
 *   73..81 amount (u64 LE)
 */
function summarizeMarketPositions(accounts) {
  const owners = new Set();
  let positionCount = 0;
  for (const item of accounts || []) {
    const data = item?.account?.data;
    if (!data || data.length < 81) continue;
    const amount = readU64Number(data, 73);
    if (amount <= 0) continue;
    positionCount += 1;
    owners.add(new PublicKey(data.subarray(40, 72)).toBase58());
  }
  return {
    positionCount,
    uniqueBettorCount: owners.size,
    isSoloBettor: owners.size === 1,
  };
}

async function countMarketBettors({ connection, programId, marketAddress }) {
  const marketKey = typeof marketAddress === 'string' ? marketAddress : marketAddress.toBase58();
  const accounts = await connection.getProgramAccounts(programId, {
    commitment: 'confirmed',
    filters: [
      { memcmp: { offset: 0, bytes: POSITION_DISCRIMINATOR.toString('base64'), encoding: 'base64' } },
      { memcmp: { offset: 8, bytes: marketKey } },
    ],
  });
  return summarizeMarketPositions(accounts);
}

/**
 * Split `seedUsdc` across White (0), Draw (1), and Black (2) proportional to
 * chess Elo fair probabilities (+35 Elo White first-move edge), guaranteeing at
 * least $1 on every outcome and exact base-unit sum.
 */
function computeEloSeedSplits(seedUsdc, whiteEloRaw = 1500, blackEloRaw = 1500) {
  const totalUsdc = Number(seedUsdc);
  if (!Number.isFinite(totalUsdc) || totalUsdc < MIN_SIDE_USDC * 3) {
    throw new Error(`House seed must be at least ${MIN_SIDE_USDC * 3} USDC`);
  }
  const whiteElo = Number.isFinite(whiteEloRaw) && whiteEloRaw > 400 ? whiteEloRaw : 1500;
  const blackElo = Number.isFinite(blackEloRaw) && blackEloRaw > 400 ? blackEloRaw : 1500;
  const diff = whiteElo + 35 - blackElo;
  const expectedWhite = 1 / (1 + Math.pow(10, -diff / 400));
  const drawProb = Math.max(0.06, Math.min(0.18, 0.16 * Math.exp(-Math.abs(diff) / 450)));
  const whiteProb = Math.max(0.05, Math.min(0.9, expectedWhite - drawProb / 2));
  const blackProb = Math.max(0.05, 1 - whiteProb - drawProb);
  const sum = whiteProb + drawProb + blackProb;

  const totalUnits = Math.round(totalUsdc * USDC_DECIMALS);
  const minUnits = MIN_SIDE_USDC * USDC_DECIMALS;

  // Allocate proportional integer dollars first so pools look clean in the UI ($22 / $7 / $21).
  let whiteUnits = Math.max(minUnits, Math.round((totalUsdc * (whiteProb / sum))) * USDC_DECIMALS);
  let drawUnits = Math.max(minUnits, Math.round((totalUsdc * (drawProb / sum))) * USDC_DECIMALS);
  let blackUnits = totalUnits - whiteUnits - drawUnits;

  if (blackUnits < minUnits) {
    const deficit = minUnits - blackUnits;
    blackUnits = minUnits;
    if (whiteUnits - deficit >= minUnits) {
      whiteUnits -= deficit;
    } else {
      drawUnits = Math.max(minUnits, drawUnits - deficit);
      whiteUnits = totalUnits - drawUnits - blackUnits;
    }
  }

  return {
    totalUnits,
    whiteUnits,
    drawUnits,
    blackUnits,
    whiteUsdc: Number((whiteUnits / USDC_DECIMALS).toFixed(2)),
    drawUsdc: Number((drawUnits / USDC_DECIMALS).toFixed(2)),
    blackUsdc: Number((blackUnits / USDC_DECIMALS).toFixed(2)),
  };
}

function buildPlacePositionInstruction({
  programId,
  config,
  market,
  vault,
  mint,
  owner,
  ownerToken,
  outcomeIndex,
  amountUnits,
  clientNonce,
}) {
  const [position] = PublicKey.findProgramAddressSync(
    [POSITION_SEED, market.toBuffer(), owner.toBuffer(), u64Bytes(clientNonce)],
    programId,
  );
  const data = Buffer.concat([
    PLACE_POSITION_DISCRIMINATOR,
    Buffer.from([outcomeIndex]),
    u64Bytes(amountUnits),
    u64Bytes(clientNonce),
  ]);
  const instruction = new TransactionInstruction({
    programId,
    keys: [
      { pubkey: config, isSigner: false, isWritable: false },
      { pubkey: market, isSigner: false, isWritable: true },
      { pubkey: position, isSigner: false, isWritable: true },
      { pubkey: ownerToken, isSigner: false, isWritable: true },
      { pubkey: vault, isSigner: false, isWritable: true },
      { pubkey: mint, isSigner: false, isWritable: false },
      { pubkey: owner, isSigner: true, isWritable: true },
      { pubkey: TOKEN_PROGRAM_ID, isSigner: false, isWritable: false },
      { pubkey: SystemProgram.programId, isSigner: false, isWritable: false },
    ],
    data,
  });
  return { position, instruction };
}

function buildClaimInstruction({
  programId,
  config,
  market,
  position,
  ownerToken,
  vault,
  mint,
  owner,
  kind = 'claim',
}) {
  const discriminator = kind === 'refund' ? CLAIM_REFUND_DISCRIMINATOR : CLAIM_DISCRIMINATOR;
  return new TransactionInstruction({
    programId,
    keys: [
      { pubkey: config, isSigner: false, isWritable: false },
      { pubkey: market, isSigner: false, isWritable: true },
      { pubkey: position, isSigner: false, isWritable: true },
      { pubkey: ownerToken, isSigner: false, isWritable: true },
      { pubkey: vault, isSigner: false, isWritable: true },
      { pubkey: mint, isSigner: false, isWritable: false },
      { pubkey: owner, isSigner: true, isWritable: false },
      { pubkey: TOKEN_PROGRAM_ID, isSigner: false, isWritable: false },
    ],
    data: discriminator,
  });
}

function loadHouseKeypair() {
  const secretEnv = (process.env.FERAS_HOUSE_SECRET_KEY || '').trim();
  if (secretEnv) {
    return Keypair.fromSecretKey(Uint8Array.from(JSON.parse(secretEnv)));
  }
  const keypairPath = (process.env.FERAS_HOUSE_KEYPAIR_PATH || '/run/secrets/feras-house.json').trim();
  if (keypairPath && fs.existsSync(keypairPath)) {
    return Keypair.fromSecretKey(Uint8Array.from(JSON.parse(fs.readFileSync(keypairPath, 'utf8'))));
  }
  return null;
}

class HouseLiquidityManager {
  constructor({
    connection,
    programId,
    mint,
    keypair,
    seedUsdc = 50,
    minSol = 0.02,
  }) {
    this.connection = connection;
    this.programId = programId;
    this.mint = mint;
    this.keypair = keypair;
    this.seedUsdc = seedUsdc;
    this.minSol = minSol;
    this.ownerToken = getAssociatedTokenAddressSync(
      this.mint,
      this.keypair.publicKey,
      false,
      TOKEN_PROGRAM_ID,
      ASSOCIATED_TOKEN_PROGRAM_ID,
    );
  }

  get address() {
    return this.keypair.publicKey.toBase58();
  }

  async getBalances() {
    const [lamports, tokenBal] = await Promise.all([
      this.connection.getBalance(this.keypair.publicKey, 'confirmed'),
      this.connection.getTokenAccountBalance(this.ownerToken, 'confirmed').catch(() => null),
    ]);
    return {
      address: this.address,
      solBalance: Number((lamports / 1e9).toFixed(4)),
      usdcBalance: tokenBal ? Number(tokenBal.value.uiAmount || 0) : 0,
      usdcUnits: tokenBal ? BigInt(tokenBal.value.amount) : 0n,
    };
  }

  async seedMarket(match, addresses, { whiteElo = 1500, blackElo = 1500 } = {}) {
    if (!(this.seedUsdc >= MIN_SIDE_USDC * 3)) {
      return { seeded: false, reason: 'DISABLED' };
    }
    const balances = await this.getBalances();
    const splits = computeEloSeedSplits(this.seedUsdc, whiteElo, blackElo);

    if (balances.solBalance < this.minSol) {
      process.stderr.write(
        `[HouseLiquidity] Skipping seed for ${match.id}: SOL balance ${balances.solBalance} < ${this.minSol} (${this.address})\n`,
      );
      return { seeded: false, reason: 'LOW_SOL', balances };
    }
    if (balances.usdcUnits < BigInt(splits.totalUnits)) {
      process.stderr.write(
        `[HouseLiquidity] Skipping seed for ${match.id}: USDC balance ${balances.usdcBalance} < ${this.seedUsdc} (${this.address})\n`,
      );
      return { seeded: false, reason: 'LOW_USDC', balances };
    }

    const legs = [
      { outcomeIndex: 0, amountUnits: splits.whiteUnits },
      { outcomeIndex: 1, amountUnits: splits.drawUnits },
      { outcomeIndex: 2, amountUnits: splits.blackUnits },
    ];

    const transaction = new Transaction();
    const positions = [];
    for (const leg of legs) {
      const clientNonce = crypto.randomBytes(8).readBigUInt64LE();
      const built = buildPlacePositionInstruction({
        programId: this.programId,
        config: addresses.config,
        market: addresses.market,
        vault: addresses.vault,
        mint: this.mint,
        owner: this.keypair.publicKey,
        ownerToken: this.ownerToken,
        outcomeIndex: leg.outcomeIndex,
        amountUnits: leg.amountUnits,
        clientNonce,
      });
      transaction.add(built.instruction);
      positions.push({
        outcomeIndex: leg.outcomeIndex,
        address: built.position.toBase58(),
        amountUsdc: leg.amountUnits / USDC_DECIMALS,
      });
    }

    const latest = await this.connection.getLatestBlockhash('confirmed');
    transaction.feePayer = this.keypair.publicKey;
    transaction.recentBlockhash = latest.blockhash;
    transaction.lastValidBlockHeight = latest.lastValidBlockHeight;
    transaction.sign(this.keypair);

    const simulation = await this.connection.simulateTransaction(transaction, [this.keypair]);
    if (simulation.value.err) {
      throw new Error(`House seed simulation failed: ${JSON.stringify(simulation.value.err)}`);
    }

    const signature = await this.connection.sendRawTransaction(transaction.serialize());
    await this.connection.confirmTransaction({ signature, ...latest }, 'confirmed');

    process.stdout.write(
      `[HouseLiquidity] Seeded ${match.id} with $${this.seedUsdc} USDC (W $${splits.whiteUsdc} / D $${splits.drawUsdc} / B $${splits.blackUsdc}) tx=${signature}\n`,
    );
    return {
      seeded: true,
      signature,
      totalUsdc: this.seedUsdc,
      splits,
      positions,
    };
  }

  /**
   * Automatically claim winning house position(s) after SETTLE, or refund all
   * house positions after CANCEL, recycling USDC straight back into the float.
   */
  async reclaimFromMarket(match, addresses, { kind = 'claim', winningOutcomeIndex = null } = {}) {
    const accounts = await this.connection.getProgramAccounts(this.programId, {
      commitment: 'confirmed',
      filters: [
        { memcmp: { offset: 0, bytes: POSITION_DISCRIMINATOR.toString('base64'), encoding: 'base64' } },
        { memcmp: { offset: 8, bytes: addresses.market.toBase58() } },
        { memcmp: { offset: 40, bytes: this.keypair.publicKey.toBase58() } },
      ],
    });

    const eligible = accounts.filter(({ account }) => {
      if (!account?.data || account.data.length < 91) return false;
      const outcomeIdx = account.data[72];
      const claimed = account.data[89] === 1;
      const refunded = account.data[90] === 1;
      if (claimed || refunded) return false;
      if (kind === 'claim' && winningOutcomeIndex !== null && outcomeIdx !== winningOutcomeIndex) {
        return false;
      }
      return true;
    });

    if (eligible.length === 0) {
      return { reclaimed: 0, signature: null };
    }

    const transaction = new Transaction();
    for (const { pubkey } of eligible) {
      transaction.add(
        buildClaimInstruction({
          programId: this.programId,
          config: addresses.config,
          market: addresses.market,
          position: pubkey,
          ownerToken: this.ownerToken,
          vault: addresses.vault,
          mint: this.mint,
          owner: this.keypair.publicKey,
          kind,
        }),
      );
    }

    const latest = await this.connection.getLatestBlockhash('confirmed');
    transaction.feePayer = this.keypair.publicKey;
    transaction.recentBlockhash = latest.blockhash;
    transaction.lastValidBlockHeight = latest.lastValidBlockHeight;
    transaction.sign(this.keypair);

    const simulation = await this.connection.simulateTransaction(transaction, [this.keypair]);
    if (simulation.value.err) {
      throw new Error(`House ${kind} simulation failed: ${JSON.stringify(simulation.value.err)}`);
    }

    const signature = await this.connection.sendRawTransaction(transaction.serialize());
    await this.connection.confirmTransaction({ signature, ...latest }, 'confirmed');

    process.stdout.write(
      `[HouseLiquidity] Auto-${kind}ed ${eligible.length} position(s) on ${match.id} tx=${signature}\n`,
    );
    return { reclaimed: eligible.length, signature };
  }
}

function configuredHouseLiquidity({ connection, programId, mint } = {}) {
  const keypair = loadHouseKeypair();
  if (!keypair) return null;
  const seedUsdc = Number(process.env.FERAS_HOUSE_SEED_USDC ?? 50);
  const minSol = Number(process.env.FERAS_HOUSE_MIN_SOL ?? 0.02);
  if (!Number.isFinite(seedUsdc) || seedUsdc <= 0) return null;
  return new HouseLiquidityManager({
    connection: connection || new Connection(process.env.FERAS_SOLANA_RPC_URL || 'https://api.devnet.solana.com', 'confirmed'),
    programId: programId || new PublicKey(process.env.FERAS_PROGRAM_ID),
    mint: mint || new PublicKey(process.env.FERAS_DEVNET_USDC_MINT),
    keypair,
    seedUsdc,
    minSol,
  });
}

module.exports = {
  HouseLiquidityManager,
  configuredHouseLiquidity,
  computeEloSeedSplits,
  inspectMarketPools,
  summarizeMarketPositions,
  countMarketBettors,
  buildPlacePositionInstruction,
  buildClaimInstruction,
};
