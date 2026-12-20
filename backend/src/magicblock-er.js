'use strict';

/*
 * MagicBlock Ephemeral Rollups Integration for Feras.
 *
 * Lifecycle per match:
 *   1. initialize_arena (Solana Devnet L1) -> creates LiveArena PDA
 *   2. delegate_arena   (Solana Devnet L1) -> delegates LiveArena PDA to MagicBlock ER
 *   3. record_move      (MagicBlock ER)    -> streams every AI move on-chain in ~20-50ms, 0 gas
 *   4. place_inplay_prediction (ER)        -> users submit live in-play predictions mid-game, 0 gas
 *   5. settle_and_undelegate (ER -> L1)    -> commits final state & returns PDA to Solana L1
 */

const crypto = require('node:crypto');
const fs = require('node:fs');
const {
  Connection,
  Keypair,
  PublicKey,
  SystemProgram,
  Transaction,
  TransactionInstruction,
} = require('@coral-xyz/anchor').web3;

const DEFAULT_ER_PROGRAM_ID = 'PK9RAdP4YnPxoFgKHwf1bjio4bf8uhvLGeH8q7HarRE';
const DEFAULT_ER_RPC_URL = 'https://devnet-eu.magicblock.app';
const DEFAULT_ER_VALIDATOR = 'MEUGGrYPxKk17hCr7wpT6s8dtNokZj5U2L57vjYMS8e';

const DELEGATION_PROGRAM_ID = new PublicKey('DELeGGvXpWV2fqJUhqcF5ZSYMS4JTLjteaAMARRSaeSh');
const MAGIC_PROGRAM_ID = new PublicKey('Magic11111111111111111111111111111111111111');
const MAGIC_CONTEXT_ID = new PublicKey('MagicContext1111111111111111111111111111111');

const LIVE_ARENA_SEED = Buffer.from('live_arena');
const INPLAY_PREDICTION_SEED = Buffer.from('inplay');
const BUFFER_SEED = Buffer.from('buffer');
const DELEGATION_SEED = Buffer.from('delegation');
const DELEGATION_METADATA_SEED = Buffer.from('delegation-metadata');

const OUTCOME_BY_RESULT = { '1-0': 0, '1/2-1/2': 1, '0-1': 2 };

function anchorDiscriminator(name) {
  return crypto.createHash('sha256').update(`global:${name}`).digest().subarray(0, 8);
}

function u16LE(value) {
  const buf = Buffer.alloc(2);
  buf.writeUInt16LE(Number(value) & 0xffff, 0);
  return buf;
}

function i32LE(value) {
  const buf = Buffer.alloc(4);
  buf.writeInt32LE(Math.max(-2147483648, Math.min(2147483647, Math.round(Number(value) || 0))), 0);
  return buf;
}

function u64LE(value) {
  const buf = Buffer.alloc(8);
  buf.writeBigUInt64LE(BigInt(value), 0);
  return buf;
}

function encodeMoveUci(uci) {
  const buf = Buffer.alloc(8);
  const clean = String(uci || '').trim().slice(0, 8);
  buf.write(clean, 0, 'ascii');
  return buf;
}

function decodeMoveUci(buf) {
  return Buffer.from(buf).toString('ascii').replace(/\0+$/g, '');
}

function hashMatchId(matchId) {
  return crypto.createHash('sha256').update(String(matchId), 'utf8').digest();
}

function getErProgramId() {
  return new PublicKey((process.env.FERAS_ER_PROGRAM_ID || DEFAULT_ER_PROGRAM_ID).trim());
}

function getErRpcUrl() {
  return (process.env.FERAS_MAGICBLOCK_ER_RPC_URL || DEFAULT_ER_RPC_URL).trim();
}

function getErValidatorPubkey() {
  return new PublicKey((process.env.FERAS_MAGICBLOCK_VALIDATOR || DEFAULT_ER_VALIDATOR).trim());
}

function deriveLiveArenaPda(matchId, programId = getErProgramId()) {
  const matchHash = hashMatchId(matchId);
  const [liveArenaPda, bump] = PublicKey.findProgramAddressSync(
    [LIVE_ARENA_SEED, matchHash],
    programId,
  );
  return { matchHash, liveArenaPda, bump };
}

function deriveInPlayPredictionPda(liveArenaPda, predictorPubkey, clientNonce, programId = getErProgramId()) {
  const [predictionPda, bump] = PublicKey.findProgramAddressSync(
    [
      INPLAY_PREDICTION_SEED,
      liveArenaPda.toBuffer(),
      predictorPubkey.toBuffer(),
      u64LE(clientNonce),
    ],
    programId,
  );
  return { predictionPda, bump };
}

function deriveDelegationAccounts(pda, ownerProgramId) {
  const [bufferPda] = PublicKey.findProgramAddressSync(
    [BUFFER_SEED, pda.toBuffer()],
    ownerProgramId,
  );
  const [delegationRecordPda] = PublicKey.findProgramAddressSync(
    [DELEGATION_SEED, pda.toBuffer()],
    DELEGATION_PROGRAM_ID,
  );
  const [delegationMetadataPda] = PublicKey.findProgramAddressSync(
    [DELEGATION_METADATA_SEED, pda.toBuffer()],
    DELEGATION_PROGRAM_ID,
  );
  return { bufferPda, delegationRecordPda, delegationMetadataPda };
}

/**
 * Decode on-chain LiveArena account bytes (matches programs/feras_er_arena/src/lib.rs).
 *
 * Layout after 8-byte Anchor discriminator:
 *   8..40   match_hash ([u8; 32])
 *   40..72  authority (Pubkey)
 *   72      status (u8: 0=OPEN, 1=LIVE_ER, 2=SETTLED)
 *   73..75  ply (u16 LE)
 *   75..83  last_move_uci ([u8; 8])
 *   83..87  eval_cp (i32 LE)
 *   87..119 move_hash ([u8; 32])
 *   119..127 white_pool_units (u64 LE)
 *   127..135 draw_pool_units (u64 LE)
 *   135..143 black_pool_units (u64 LE)
 *   143..147 prediction_count (u32 LE)
 *   147     winning_outcome (u8)
 *   148..156 last_updated_ms (i64 LE)
 *   156     bump (u8)
 */
function decodeLiveArenaAccount(data) {
  if (!data || data.length < 157) return null;
  const buf = Buffer.from(data);
  const statusCode = buf[72];
  const status = statusCode === 2 ? 'SETTLED' : statusCode === 1 ? 'LIVE_ER' : 'OPEN';
  const whiteUnits = Number(buf.readBigUInt64LE(119));
  const drawUnits = Number(buf.readBigUInt64LE(127));
  const blackUnits = Number(buf.readBigUInt64LE(135));
  return {
    matchHash: buf.subarray(8, 40).toString('hex'),
    authority: new PublicKey(buf.subarray(40, 72)).toBase58(),
    status,
    ply: buf.readUInt16LE(73),
    lastMoveUci: decodeMoveUci(buf.subarray(75, 83)),
    evalCp: buf.readInt32LE(83),
    moveHash: buf.subarray(87, 119).toString('hex'),
    whitePoolUnits: whiteUnits,
    drawPoolUnits: drawUnits,
    blackPoolUnits: blackUnits,
    totalPoolUnits: whiteUnits + drawUnits + blackUnits,
    predictionCount: buf.readUInt32LE(143),
    winningOutcome: buf[147] === 255 ? null : buf[147],
    lastUpdatedMs: Number(buf.readBigInt64LE(148)),
  };
}

/**
 * Compute live in-play prediction multipliers combining on-chain ER pool depth
 * and the current engine centipawn evaluation.
 */
function computeLiveDynamicOdds({ whitePoolUnits = 0, drawPoolUnits = 0, blackPoolUnits = 0, evalCp = 0 } = {}) {
  const total = whitePoolUnits + drawPoolUnits + blackPoolUnits;
  if (total > 0 && whitePoolUnits > 0 && blackPoolUnits > 0) {
    const net = total * 0.98;
    const clamp = (v) => Number(Math.max(1.05, Math.min(25, v)).toFixed(2));
    return {
      white: clamp(net / whitePoolUnits),
      draw: drawPoolUnits > 0 ? clamp(net / drawPoolUnits) : 6.5,
      black: clamp(net / blackPoolUnits),
      source: 'er-pool',
    };
  }
  // Live eval-driven odds when pool is warming up inside ER
  const clampedCp = Math.max(-900, Math.min(900, Number(evalCp) || 0));
  const expectedWhite = 1 / (1 + Math.pow(10, -clampedCp / 400));
  const drawProb = Math.max(0.06, Math.min(0.22, 0.18 * Math.exp(-Math.abs(clampedCp) / 360)));
  const whiteProb = Math.max(0.04, Math.min(0.92, expectedWhite - drawProb / 2));
  const blackProb = Math.max(0.04, 1 - whiteProb - drawProb);
  const clamp = (p) => Number(Math.max(1.05, Math.min(25, 0.98 / p)).toFixed(2));
  return {
    white: clamp(whiteProb),
    draw: clamp(drawProb),
    black: clamp(blackProb),
    source: 'live-eval',
  };
}

function buildInitializeArenaInstruction({ matchId, authority, programId = getErProgramId() }) {
  const { matchHash, liveArenaPda } = deriveLiveArenaPda(matchId, programId);
  return {
    liveArenaPda,
    instruction: new TransactionInstruction({
      programId,
      keys: [
        { pubkey: liveArenaPda, isSigner: false, isWritable: true },
        { pubkey: authority, isSigner: true, isWritable: true },
        { pubkey: SystemProgram.programId, isSigner: false, isWritable: false },
      ],
      data: Buffer.concat([anchorDiscriminator('initialize_arena'), matchHash]),
    }),
  };
}

function buildDelegateArenaInstruction({
  matchId,
  payer,
  programId = getErProgramId(),
  validator = getErValidatorPubkey(),
}) {
  const { matchHash, liveArenaPda } = deriveLiveArenaPda(matchId, programId);
  const { bufferPda, delegationRecordPda, delegationMetadataPda } = deriveDelegationAccounts(
    liveArenaPda,
    programId,
  );
  const keys = [
    { pubkey: payer, isSigner: true, isWritable: true },
    { pubkey: bufferPda, isSigner: false, isWritable: true },
    { pubkey: delegationRecordPda, isSigner: false, isWritable: true },
    { pubkey: delegationMetadataPda, isSigner: false, isWritable: true },
    { pubkey: liveArenaPda, isSigner: false, isWritable: true },
    { pubkey: programId, isSigner: false, isWritable: false },
    { pubkey: DELEGATION_PROGRAM_ID, isSigner: false, isWritable: false },
    { pubkey: SystemProgram.programId, isSigner: false, isWritable: false },
  ];
  if (validator) {
    keys.push({ pubkey: validator, isSigner: false, isWritable: false });
  }
  return {
    liveArenaPda,
    instruction: new TransactionInstruction({
      programId,
      keys,
      data: Buffer.concat([anchorDiscriminator('delegate_arena'), matchHash]),
    }),
  };
}

function buildRecordMoveInstruction({
  matchId,
  authority,
  ply,
  uci,
  evalCp = 0,
  transcriptHash,
  programId = getErProgramId(),
}) {
  const { liveArenaPda } = deriveLiveArenaPda(matchId, programId);
  const moveHashBuf = /^[0-9a-f]{64}$/i.test(String(transcriptHash || ''))
    ? Buffer.from(transcriptHash, 'hex')
    : crypto.createHash('sha256').update(`${matchId}:${ply}:${uci}`, 'utf8').digest();

  return {
    liveArenaPda,
    instruction: new TransactionInstruction({
      programId,
      keys: [
        { pubkey: liveArenaPda, isSigner: false, isWritable: true },
        { pubkey: authority, isSigner: true, isWritable: false },
      ],
      data: Buffer.concat([
        anchorDiscriminator('record_move'),
        u16LE(ply),
        encodeMoveUci(uci),
        i32LE(evalCp),
        moveHashBuf,
      ]),
    }),
  };
}

function buildPlaceInPlayPredictionInstruction({
  matchId,
  predictor,
  outcomeIndex,
  stakeUnits,
  clientNonce,
  programId = getErProgramId(),
}) {
  const { liveArenaPda } = deriveLiveArenaPda(matchId, programId);
  const predictorPk = typeof predictor === 'string' ? new PublicKey(predictor) : predictor;
  const { predictionPda } = deriveInPlayPredictionPda(liveArenaPda, predictorPk, clientNonce, programId);

  return {
    liveArenaPda,
    predictionPda,
    instruction: new TransactionInstruction({
      programId,
      keys: [
        { pubkey: liveArenaPda, isSigner: false, isWritable: true },
        { pubkey: predictionPda, isSigner: false, isWritable: true },
        { pubkey: predictorPk, isSigner: true, isWritable: true },
        { pubkey: SystemProgram.programId, isSigner: false, isWritable: false },
      ],
      data: Buffer.concat([
        anchorDiscriminator('place_inplay_prediction'),
        Buffer.from([Number(outcomeIndex) & 0xff]),
        u64LE(stakeUnits),
        u64LE(clientNonce),
      ]),
    }),
  };
}

function buildSettleAndUndelegateInstruction({
  matchId,
  payer,
  winningOutcomeIndex,
  programId = getErProgramId(),
}) {
  const { liveArenaPda } = deriveLiveArenaPda(matchId, programId);
  return {
    liveArenaPda,
    instruction: new TransactionInstruction({
      programId,
      keys: [
        { pubkey: payer, isSigner: true, isWritable: true },
        { pubkey: liveArenaPda, isSigner: false, isWritable: true },
        { pubkey: MAGIC_PROGRAM_ID, isSigner: false, isWritable: false },
        { pubkey: MAGIC_CONTEXT_ID, isSigner: false, isWritable: true },
      ],
      data: Buffer.concat([
        anchorDiscriminator('settle_and_undelegate'),
        Buffer.from([Number(winningOutcomeIndex) & 0xff]),
      ]),
    }),
  };
}

function loadAuthorityKeypair() {
  const keypairPath = process.env.FERAS_AUTOMATION_PLATFORM_KEYPAIR_PATH?.trim();
  if (!keypairPath || !fs.existsSync(keypairPath)) return null;
  return Keypair.fromSecretKey(Uint8Array.from(JSON.parse(fs.readFileSync(keypairPath, 'utf8'))));
}

class MagicBlockErManager {
  constructor({
    l1RpcUrl = process.env.FERAS_SOLANA_RPC_URL || 'https://api.devnet.solana.com',
    erRpcUrl = getErRpcUrl(),
    programId = getErProgramId(),
    validator = getErValidatorPubkey(),
    authority = loadAuthorityKeypair(),
  } = {}) {
    this.l1RpcUrl = l1RpcUrl;
    this.erRpcUrl = erRpcUrl;
    this.programId = programId;
    this.validator = validator;
    this.authority = authority;
    this.l1Connection = new Connection(l1RpcUrl, 'confirmed');
    this.erConnection = new Connection(erRpcUrl, 'confirmed');
    this._delegated = new Set();
    this._telemetry = new Map();
  }

  get enabled() {
    return Boolean(this.authority) && process.env.FERAS_MAGICBLOCK_ER_ENABLED !== 'false';
  }

  async _send(connection, instruction, { skipPreflight = false } = {}) {
    const started = Date.now();
    const tx = new Transaction().add(instruction);
    const latest = await connection.getLatestBlockhash('confirmed');
    tx.feePayer = this.authority.publicKey;
    tx.recentBlockhash = latest.blockhash;
    tx.sign(this.authority);
    const signature = await connection.sendRawTransaction(tx.serialize(), {
      skipPreflight,
      maxRetries: 2,
    });
    await connection.confirmTransaction({ signature, ...latest }, 'confirmed');
    return { signature, latencyMs: Math.max(1, Date.now() - started) };
  }

  async ensureDelegated(matchId) {
    if (!this.enabled) return null;
    if (this._delegated.has(matchId)) {
      return { liveArenaPda: deriveLiveArenaPda(matchId, this.programId).liveArenaPda.toBase58(), alreadyDelegated: true };
    }
    const { liveArenaPda } = deriveLiveArenaPda(matchId, this.programId);
    const existing = await this.l1Connection.getAccountInfo(liveArenaPda, 'confirmed').catch(() => null);

    if (!existing) {
      const { instruction } = buildInitializeArenaInstruction({
        matchId,
        authority: this.authority.publicKey,
        programId: this.programId,
      });
      await this._send(this.l1Connection, instruction);
    }

    const afterInit = existing || (await this.l1Connection.getAccountInfo(liveArenaPda, 'confirmed').catch(() => null));
    if (afterInit && !afterInit.owner.equals(DELEGATION_PROGRAM_ID)) {
      const { instruction } = buildDelegateArenaInstruction({
        matchId,
        payer: this.authority.publicKey,
        programId: this.programId,
        validator: this.validator,
      });
      const res = await this._send(this.l1Connection, instruction);
      process.stdout.write(`[MagicBlock ER] Delegated ${matchId} (${liveArenaPda.toBase58()}) tx=${res.signature}\n`);
    }

    this._delegated.add(matchId);
    return { liveArenaPda: liveArenaPda.toBase58(), alreadyDelegated: false };
  }

  async streamMove({ matchId, ply, uci, evalCp = 0, transcriptHash }) {
    if (!this.enabled) return null;
    await this.ensureDelegated(matchId);
    const { liveArenaPda, instruction } = buildRecordMoveInstruction({
      matchId,
      authority: this.authority.publicKey,
      ply,
      uci,
      evalCp,
      transcriptHash,
      programId: this.programId,
    });
    const res = await this._send(this.erConnection, instruction, { skipPreflight: true });
    const entry = {
      matchId,
      liveArenaPda: liveArenaPda.toBase58(),
      ply,
      uci,
      evalCp,
      signature: res.signature,
      latencyMs: res.latencyMs,
      erRpcUrl: this.erRpcUrl,
      timestamp: new Date().toISOString(),
    };
    this._telemetry.set(matchId, entry);
    process.stdout.write(
      `[MagicBlock ER] Move ply=${ply} (${uci}) on ${matchId} confirmed in ${res.latencyMs}ms (0 gas) tx=${res.signature}\n`,
    );
    return entry;
  }

  async settleAndUndelegate({ matchId, result }) {
    if (!this.enabled) return null;
    const winningOutcomeIndex = OUTCOME_BY_RESULT[result];
    if (winningOutcomeIndex === undefined) return null;
    const { instruction } = buildSettleAndUndelegateInstruction({
      matchId,
      payer: this.authority.publicKey,
      winningOutcomeIndex,
      programId: this.programId,
    });
    const res = await this._send(this.erConnection, instruction, { skipPreflight: true });
    this._delegated.delete(matchId);
    process.stdout.write(
      `[MagicBlock ER] Settled & undelegated ${matchId} (${result}) in ${res.latencyMs}ms tx=${res.signature}\n`,
    );
    return res;
  }

  async getLiveArenaSnapshot(matchId) {
    const { liveArenaPda } = deriveLiveArenaPda(matchId, this.programId);
    const [erAccount, l1Account] = await Promise.all([
      this.erConnection.getAccountInfo(liveArenaPda, 'confirmed').catch(() => null),
      this.l1Connection.getAccountInfo(liveArenaPda, 'confirmed').catch(() => null),
    ]);
    const delegated = Boolean(l1Account?.owner?.equals(DELEGATION_PROGRAM_ID));
    const decoded = decodeLiveArenaAccount(erAccount?.data || l1Account?.data);
    const lastTelemetry = this._telemetry.get(matchId) || null;
    return {
      programId: this.programId.toBase58(),
      erRpcUrl: this.erRpcUrl,
      validator: this.validator.toBase58(),
      liveArenaAddress: liveArenaPda.toBase58(),
      delegated,
      state: decoded,
      liveOdds: computeLiveDynamicOdds(decoded || {}),
      lastMoveTx: lastTelemetry,
    };
  }
}

function configuredMagicBlockEr() {
  if (process.env.FERAS_MAGICBLOCK_ER_ENABLED !== 'true') return null;
  const manager = new MagicBlockErManager();
  return manager.enabled ? manager : null;
}

module.exports = {
  DEFAULT_ER_PROGRAM_ID,
  DEFAULT_ER_RPC_URL,
  DEFAULT_ER_VALIDATOR,
  DELEGATION_PROGRAM_ID,
  MAGIC_PROGRAM_ID,
  MAGIC_CONTEXT_ID,
  MagicBlockErManager,
  configuredMagicBlockEr,
  deriveLiveArenaPda,
  deriveInPlayPredictionPda,
  deriveDelegationAccounts,
  decodeLiveArenaAccount,
  computeLiveDynamicOdds,
  buildInitializeArenaInstruction,
  buildDelegateArenaInstruction,
  buildRecordMoveInstruction,
  buildPlaceInPlayPredictionInstruction,
  buildSettleAndUndelegateInstruction,
};
