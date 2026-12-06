'use strict';

function clampInt(value, min, max) {
  return Math.min(max, Math.max(min, Math.round(value)));
}

/**
 * Map 5 stock metrics onto Stockfish parameters for a single ply:
 *  1. 24h Return        -> Base Skill Level (14..17)
 *  2. Volatility        -> MultiPV breadth (1..3) + tactical variance
 *  3. 24h Volume        -> Think time (600..1800 ms)
 *  4. RSI Overextension -> Small tilt probability when RSI > 75 or < 25
 *  5. 5m Momentum       -> Live +/-1 Skill Level nudge
 */
function buildStockEngineParams(baseEngine = {}, metrics = {}) {
  const return24h = Number(metrics.return24hPct ?? 0);
  const volatility = Math.abs(Number(metrics.volatilityPct ?? 2));
  const volume = Math.max(0, Number(metrics.volume24hUsd ?? 1_000_000));
  const rsi = Number(metrics.rsi ?? 50);
  const momentum5m = Number(metrics.momentum5mPct ?? 0);

  // 1. Base skill in a tight competitive band (14..17) so upsets remain possible.
  const baseSkill = clampInt(15.5 + return24h * 0.3, 14, 17);

  // 5. Rolling 5m momentum gives +/-1 live nudge.
  const momentumNudge = momentum5m >= 0.4 ? 1 : momentum5m <= -0.4 ? -1 : 0;
  const skillLevel = clampInt(baseSkill + momentumNudge, 13, 18);

  // 2. High volatility widens MultiPV (more aggressive/unorthodox lines).
  const multiPv = volatility >= 5 ? 3 : volatility >= 2.5 ? 2 : 1;

  // 3. Volume scales calculation time between 600ms and 1800ms.
  const logVol = Math.log10(Math.max(volume, 10_000));
  const moveTimeMs = clampInt(600 + (logVol - 4) * 350, 600, 1800);

  // 4. Overbought/oversold RSI introduces a small tilt chance.
  const overextended = rsi >= 75 || rsi <= 25;
  const tiltChance = overextended ? 0.18 : volatility >= 5 ? 0.08 : 0.0;

  return {
    effectiveEngine: {
      ...baseEngine,
      skillLevel,
      moveTimeMs,
      multiPv,
    },
    modulation: {
      skillLevel,
      baseSkill,
      momentumNudge,
      multiPv,
      moveTimeMs,
      overextended,
      tiltChance,
      metrics,
    },
  };
}

/**
 * Select a move from Stockfish MultiPV analysis according to the stock's
 * volatility and RSI tilt state.
 */
function selectStockMove(searchResult, modulation, rng = Math.random) {
  const analysis = Array.isArray(searchResult?.analysis) ? searchResult.analysis : [];
  if (analysis.length <= 1 || !modulation) {
    return { uci: searchResult.uci, reason: 'BEST_LINE' };
  }

  const best = analysis[0];
  const roll = rng();

  if (modulation.tiltChance > 0 && roll < modulation.tiltChance) {
    const candidate = analysis.find(
      (line, idx) =>
        idx > 0 &&
        line.uci &&
        typeof best.scoreCp === 'number' &&
        typeof line.scoreCp === 'number' &&
        best.scoreCp - line.scoreCp <= 90,
    );
    if (candidate) {
      return {
        uci: candidate.uci,
        reason: modulation.overextended ? 'RSI_TILT' : 'VOLATILITY_GAMBIT',
      };
    }
  }

  // Moderate volatility can vary among near-equal lines (<= 25 cp drop).
  if (modulation.multiPv > 1 && roll < 0.3) {
    const candidate = analysis.find(
      (line, idx) =>
        idx > 0 &&
        line.uci &&
        typeof best.scoreCp === 'number' &&
        typeof line.scoreCp === 'number' &&
        best.scoreCp - line.scoreCp <= 25,
    );
    if (candidate) {
      return { uci: candidate.uci, reason: 'HIGH_BETA_LINE' };
    }
  }

  return { uci: searchResult.uci, reason: 'BEST_LINE' };
}

module.exports = {
  buildStockEngineParams,
  selectStockMove,
};
