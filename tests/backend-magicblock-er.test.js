'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { Keypair } = require('@coral-xyz/anchor').web3;

const {
  DELEGATION_PROGRAM_ID,
  MAGIC_PROGRAM_ID,
  MAGIC_CONTEXT_ID,
  deriveLiveArenaPda,
  deriveInPlayPredictionPda,
  decodeLiveArenaAccount,
  computeLiveDynamicOdds,
  buildInitializeArenaInstruction,
  buildDelegateArenaInstruction,
  buildRecordMoveInstruction,
  buildPlaceInPlayPredictionInstruction,
  buildSettleAndUndelegateInstruction,
} = require('../backend/src/magicblock-er');

test('deriveLiveArenaPda and deriveInPlayPredictionPda are deterministic', () => {
  const a = deriveLiveArenaPda('gp-328');
  const b = deriveLiveArenaPda('gp-328');
  const c = deriveLiveArenaPda('gp-329');
  assert.equal(a.liveArenaPda.toBase58(), b.liveArenaPda.toBase58());
  assert.notEqual(a.liveArenaPda.toBase58(), c.liveArenaPda.toBase58());

  const predictor = Keypair.generate().publicKey;
  const p1 = deriveInPlayPredictionPda(a.liveArenaPda, predictor, 1001n);
  const p2 = deriveInPlayPredictionPda(a.liveArenaPda, predictor, 1001n);
  const p3 = deriveInPlayPredictionPda(a.liveArenaPda, predictor, 1002n);
  assert.equal(p1.predictionPda.toBase58(), p2.predictionPda.toBase58());
  assert.notEqual(p1.predictionPda.toBase58(), p3.predictionPda.toBase58());
});

test('decodeLiveArenaAccount parses LiveArena binary layout accurately', () => {
  const authority = Keypair.generate().publicKey;
  const buf = Buffer.alloc(157);
  buf.fill(0xab, 8, 40);
  authority.toBuffer().copy(buf, 40);
  buf[72] = 1; // LIVE_ER
  buf.writeUInt16LE(24, 73);
  buf.write('e2e4', 75, 'ascii');
  buf.writeInt32LE(145, 83);
  buf.fill(0xcd, 87, 119);
  buf.writeBigUInt64LE(45_000_000n, 119);
  buf.writeBigUInt64LE(10_000_000n, 127);
  buf.writeBigUInt64LE(45_000_000n, 135);
  buf.writeUInt32LE(14, 143);
  buf[147] = 255; // undecided
  buf.writeBigInt64LE(1766260000000n, 148);
  buf[156] = 254;

  const decoded = decodeLiveArenaAccount(buf);
  assert.equal(decoded.status, 'LIVE_ER');
  assert.equal(decoded.authority, authority.toBase58());
  assert.equal(decoded.ply, 24);
  assert.equal(decoded.lastMoveUci, 'e2e4');
  assert.equal(decoded.evalCp, 145);
  assert.equal(decoded.totalPoolUnits, 100_000_000);
  assert.equal(decoded.predictionCount, 14);
  assert.equal(decoded.winningOutcome, null);
});

test('computeLiveDynamicOdds switches cleanly between live-eval and er-pool modes', () => {
  const evalMode = computeLiveDynamicOdds({ evalCp: 220 });
  assert.equal(evalMode.source, 'live-eval');
  assert.ok(evalMode.white < evalMode.black, 'White favorite has lower multiplier when ahead +2.20');

  const poolMode = computeLiveDynamicOdds({
    whitePoolUnits: 60_000_000,
    drawPoolUnits: 10_000_000,
    blackPoolUnits: 30_000_000,
    evalCp: 0,
  });
  assert.equal(poolMode.source, 'er-pool');
  assert.equal(poolMode.white, 1.63);
  assert.equal(poolMode.black, 3.27);
});

test('MagicBlock ER instruction builders produce valid account layouts', () => {
  const authority = Keypair.generate().publicKey;
  const predictor = Keypair.generate().publicKey;

  const init = buildInitializeArenaInstruction({ matchId: 'gp-328', authority });
  assert.equal(init.instruction.keys.length, 3);
  assert.equal(init.instruction.data.length, 8 + 32);

  const del = buildDelegateArenaInstruction({ matchId: 'gp-328', payer: authority });
  assert.equal(del.instruction.keys.length, 9);
  assert.ok(del.instruction.keys.some((k) => k.pubkey.equals(DELEGATION_PROGRAM_ID)));

  const move = buildRecordMoveInstruction({
    matchId: 'gp-328',
    authority,
    ply: 12,
    uci: 'g1f3',
    evalCp: 42,
  });
  assert.equal(move.instruction.keys.length, 2);
  assert.equal(move.instruction.data.length, 8 + 2 + 8 + 4 + 32);

  const pred = buildPlaceInPlayPredictionInstruction({
    matchId: 'gp-328',
    predictor,
    outcomeIndex: 0,
    stakeUnits: 5_000_000,
    clientNonce: 99n,
  });
  assert.equal(pred.instruction.keys.length, 4);
  assert.equal(pred.instruction.data.length, 8 + 1 + 8 + 8);

  const settle = buildSettleAndUndelegateInstruction({
    matchId: 'gp-328',
    payer: authority,
    winningOutcomeIndex: 0,
  });
  assert.equal(settle.instruction.keys.length, 4);
  assert.ok(settle.instruction.keys.some((k) => k.pubkey.equals(MAGIC_PROGRAM_ID)));
  assert.ok(settle.instruction.keys.some((k) => k.pubkey.equals(MAGIC_CONTEXT_ID)));
});
