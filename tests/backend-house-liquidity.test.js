'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { Keypair, PublicKey } = require('@coral-xyz/anchor').web3;

const {
  computeEloSeedSplits,
  inspectMarketPools,
  summarizeMarketPositions,
  buildPlacePositionInstruction,
  buildClaimInstruction,
} = require('../backend/src/house-liquidity');

test('computeEloSeedSplits sums exactly to totalUnits and keeps >= $1 on every outcome', () => {
  const even = computeEloSeedSplits(50, 1500, 1500);
  assert.equal(even.whiteUnits + even.drawUnits + even.blackUnits, 50_000_000);
  assert.ok(even.whiteUsdc > even.blackUsdc, 'White gets slight first-move edge on equal Elo');
  assert.ok(even.drawUsdc >= 1 && even.whiteUsdc >= 1 && even.blackUsdc >= 1);

  const lopsided = computeEloSeedSplits(100, 2100, 1300);
  assert.equal(lopsided.whiteUnits + lopsided.drawUnits + lopsided.blackUnits, 100_000_000);
  assert.ok(lopsided.whiteUsdc > 70);
  assert.ok(lopsided.drawUsdc >= 1 && lopsided.blackUsdc >= 1);

  const tiny = computeEloSeedSplits(3, 1500, 1500);
  assert.equal(tiny.whiteUnits + tiny.drawUnits + tiny.blackUnits, 3_000_000);
  assert.equal(tiny.whiteUsdc, 1);
  assert.equal(tiny.drawUsdc, 1);
  assert.equal(tiny.blackUsdc, 1);
});

test('inspectMarketPools flags one-sided markets and clears multi-sided markets', () => {
  const buf = Buffer.alloc(180);
  buf[144] = 1; // LOCKED
  buf[145] = 0; // result = None -> base = 146
  // Solo bet: $5 on White only
  buf.writeBigUInt64LE(5_000_000n, 146);
  buf.writeBigUInt64LE(0n, 154);
  buf.writeBigUInt64LE(0n, 162);
  buf.writeBigUInt64LE(5_000_000n, 170);
  const oneSided = inspectMarketPools(buf);
  assert.equal(oneSided.isOneSided, true);
  assert.equal(oneSided.nonZeroSides, 1);

  // Seeded pool: $22 White / $7 Draw / $21 Black
  buf.writeBigUInt64LE(22_000_000n, 146);
  buf.writeBigUInt64LE(7_000_000n, 154);
  buf.writeBigUInt64LE(21_000_000n, 162);
  buf.writeBigUInt64LE(50_000_000n, 170);
  const seeded = inspectMarketPools(buf);
  assert.equal(seeded.isOneSided, false);
  assert.equal(seeded.nonZeroSides, 3);
});

test('buildPlacePositionInstruction & buildClaimInstruction match feras_market layout', () => {
  const programId = new PublicKey('3UJi7D53Cbj5TLGbbxFCzqW9vE7Ji5N5KKEdbQMWFaFA');
  const config = Keypair.generate().publicKey;
  const market = Keypair.generate().publicKey;
  const vault = Keypair.generate().publicKey;
  const mint = new PublicKey('CwhBMtAs7tAHSabWrW2Dg2hgQ7Ktt7pW86UR35Be9VrU');
  const owner = Keypair.generate().publicKey;
  const ownerToken = Keypair.generate().publicKey;

  const placed = buildPlacePositionInstruction({
    programId,
    config,
    market,
    vault,
    mint,
    owner,
    ownerToken,
    outcomeIndex: 2,
    amountUnits: 21_000_000,
    clientNonce: 42n,
  });
  assert.equal(placed.instruction.keys.length, 9);
  assert.equal(placed.instruction.data.length, 25);
  assert.equal(placed.instruction.data[8], 2);
  assert.equal(placed.instruction.data.readBigUInt64LE(9), 21_000_000n);
  assert.equal(placed.instruction.data.readBigUInt64LE(17), 42n);

  const claimIx = buildClaimInstruction({
    programId,
    config,
    market,
    position: placed.position,
    ownerToken,
    vault,
    mint,
    owner,
    kind: 'claim',
  });
  assert.equal(claimIx.keys.length, 8);
  assert.equal(claimIx.data.length, 8);

  const refundIx = buildClaimInstruction({
    programId,
    config,
    market,
    position: placed.position,
    ownerToken,
    vault,
    mint,
    owner,
    kind: 'refund',
  });
  assert.equal(refundIx.keys.length, 8);
  assert.notDeepEqual(refundIx.data, claimIx.data);
});

test('summarizeMarketPositions detects solo bettor even across multiple outcomes', () => {
  const mkPosition = (owner, outcomeIndex, amountUnits) => {
    const data = Buffer.alloc(91);
    owner.toBuffer().copy(data, 40);
    data[72] = outcomeIndex;
    data.writeBigUInt64LE(BigInt(amountUnits), 73);
    return { account: { data } };
  };

  const alice = Keypair.generate().publicKey;
  const bob = Keypair.generate().publicKey;

  // Alice alone bets on both White and Draw -> still only 1 unique bettor -> 100% refund
  const soloHedged = summarizeMarketPositions([
    mkPosition(alice, 0, 10_000_000),
    mkPosition(alice, 1, 5_000_000),
  ]);
  assert.equal(soloHedged.positionCount, 2);
  assert.equal(soloHedged.uniqueBettorCount, 1);
  assert.equal(soloHedged.isSoloBettor, true);

  // Alice and Bob both participate -> 2 unique bettors -> normal settlement
  const multiBettor = summarizeMarketPositions([
    mkPosition(alice, 0, 10_000_000),
    mkPosition(bob, 2, 10_000_000),
  ]);
  assert.equal(multiBettor.positionCount, 2);
  assert.equal(multiBettor.uniqueBettorCount, 2);
  assert.equal(multiBettor.isSoloBettor, false);

  // Empty market -> 0 bettors -> not solo
  const empty = summarizeMarketPositions([]);
  assert.equal(empty.uniqueBettorCount, 0);
  assert.equal(empty.isSoloBettor, false);
});
