'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { buildStockEngineParams, selectStockMove } = require('../backend/src/stock-engine');
const { readStockRoster } = require('../backend/src/stock-feed');
const { matchIdToBytes32 } = require('../backend/src/market-chain-base');

test('readStockRoster loads at least two stock profiles', () => {
  const roster = readStockRoster();
  assert.ok(roster.length >= 2);
  assert.ok(roster.some((p) => p.ticker === 'NVDA'));
});

test('buildStockEngineParams clamps skillLevel to 13..18 and scales multiPv and moveTimeMs', () => {
  const hot = buildStockEngineParams({ threads: 1, hashMb: 64 }, {
    return24hPct: 12,
    volatilityPct: 7.5,
    volume24hUsd: 9_000_000,
    rsi: 82,
    momentum5mPct: 1.5,
  });
  assert.ok(hot.effectiveEngine.skillLevel >= 13 && hot.effectiveEngine.skillLevel <= 18);
  assert.equal(hot.effectiveEngine.multiPv, 3);
  assert.ok(hot.effectiveEngine.moveTimeMs >= 600 && hot.effectiveEngine.moveTimeMs <= 1800);
  assert.equal(hot.modulation.overextended, true);

  const calm = buildStockEngineParams({ threads: 1, hashMb: 64 }, {
    return24hPct: -10,
    volatilityPct: 1.2,
    volume24hUsd: 50_000,
    rsi: 50,
    momentum5mPct: -1.0,
  });
  assert.ok(calm.effectiveEngine.skillLevel >= 13 && calm.effectiveEngine.skillLevel <= 18);
  assert.equal(calm.effectiveEngine.multiPv, 1);
  assert.equal(calm.modulation.overextended, false);
});

test('selectStockMove picks alternative line on tilt when within centipawn window', () => {
  const searchResult = {
    uci: 'e2e4',
    analysis: [
      { uci: 'e2e4', scoreCp: 35 },
      { uci: 'd2d4', scoreCp: 10 },
    ],
  };
  const { modulation } = buildStockEngineParams({}, {
    return24hPct: 2,
    volatilityPct: 6,
    volume24hUsd: 2_000_000,
    rsi: 80,
    momentum5mPct: 0,
  });
  const picked = selectStockMove(searchResult, modulation, () => 0.05);
  assert.equal(picked.uci, 'd2d4');
  assert.equal(picked.reason, 'RSI_TILT');
});

test('matchIdToBytes32 produces deterministic 32-byte hex hash', () => {
  const h1 = matchIdToBytes32('stocks-001');
  const h2 = matchIdToBytes32('stocks-001');
  assert.equal(h1, h2);
  assert.match(h1, /^0x[0-9a-f]{64}$/);
});
