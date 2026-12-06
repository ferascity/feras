'use strict';

const fs = require('node:fs');
const path = require('node:path');

const DEFAULT_STOCK_ROSTER_PATH = path.resolve(__dirname, '..', '..', 'config', 'stock-profiles.json');
const CACHE_TTL_MS = Number(process.env.FERAS_STOCK_FEED_TTL_MS || 20_000);
const FETCH_TIMEOUT_MS = Number(process.env.FERAS_STOCK_FEED_TIMEOUT_MS || 3_500);

const cache = new Map();

function readStockRoster(file = DEFAULT_STOCK_ROSTER_PATH) {
  const roster = JSON.parse(fs.readFileSync(file, 'utf8'));
  if (!Array.isArray(roster) || roster.length < 2) {
    throw new Error('stock-profiles.json must contain at least two stock profiles');
  }
  return roster;
}

function clamp(value, min, max) {
  return Math.min(max, Math.max(min, value));
}

function normalizeMetrics(ticker, raw, source = 'fallback') {
  const priceUsd = Number(raw?.priceUsd ?? 100);
  const return24hPct = clamp(Number(raw?.return24hPct ?? 0), -50, 50);
  const volatilityPct = clamp(Math.abs(Number(raw?.volatilityPct ?? 2)), 0.1, 25);
  const volume24hUsd = Math.max(0, Number(raw?.volume24hUsd ?? 1_000_000));
  const rsi = clamp(Number(raw?.rsi ?? 50), 0, 100);
  const momentum5mPct = clamp(Number(raw?.momentum5mPct ?? 0), -15, 15);

  return {
    ticker: String(ticker || '').toUpperCase(),
    priceUsd: Number.isFinite(priceUsd) ? priceUsd : 100,
    return24hPct: Number.isFinite(return24hPct) ? return24hPct : 0,
    volatilityPct: Number.isFinite(volatilityPct) ? volatilityPct : 2,
    volume24hUsd: Number.isFinite(volume24hUsd) ? volume24hUsd : 1_000_000,
    rsi: Number.isFinite(rsi) ? rsi : 50,
    momentum5mPct: Number.isFinite(momentum5mPct) ? momentum5mPct : 0,
    source,
    fetchedAt: new Date().toISOString(),
  };
}

/**
 * Fetch 24/7 Base DEX metrics for a tokenized stock via DexScreener when a
 * Base token address is configured; otherwise return fallback metrics.
 */
async function fetchStockMetrics(profile, { fetchImpl = globalThis.fetch } = {}) {
  const ticker = profile?.ticker || profile?.name?.replace(/^\$/, '') || 'STOCK';
  const cacheKey = `${ticker}:${profile?.baseTokenAddress || 'fallback'}`;
  const cached = cache.get(cacheKey);
  if (cached && Date.now() - cached.ts < CACHE_TTL_MS) {
    return cached.data;
  }

  const fallback = normalizeMetrics(ticker, profile?.fallbackMetrics, 'fallback');
  const tokenAddress = String(profile?.baseTokenAddress || '').trim();
  if (!tokenAddress || typeof fetchImpl !== 'function') {
    cache.set(cacheKey, { ts: Date.now(), data: fallback });
    return fallback;
  }

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), FETCH_TIMEOUT_MS);
  try {
    const response = await fetchImpl(
      `https://api.dexscreener.com/latest/dex/tokens/${encodeURIComponent(tokenAddress)}`,
      { signal: controller.signal },
    );
    if (!response.ok) throw new Error(`DexScreener HTTP ${response.status}`);
    const payload = await response.json();
    const basePairs = (payload?.pairs || []).filter((p) => p.chainId === 'base');
    const topPair = basePairs.sort(
      (a, b) => Number(b?.liquidity?.usd || 0) - Number(a?.liquidity?.usd || 0),
    )[0];
    if (!topPair) {
      cache.set(cacheKey, { ts: Date.now(), data: fallback });
      return fallback;
    }

    const h24 = Number(topPair.priceChange?.h24 ?? fallback.return24hPct);
    const h1 = Number(topPair.priceChange?.h1 ?? 0);
    const m5 = Number(topPair.priceChange?.m5 ?? 0);
    const estimatedVolatility = Math.max(Math.abs(h24) * 0.8, Math.abs(h1) * 2.5, 0.5);
    const estimatedRsi = clamp(50 + h24 * 3.5 + h1 * 2, 15, 88);

    const live = normalizeMetrics(
      ticker,
      {
        priceUsd: Number(topPair.priceUsd ?? fallback.priceUsd),
        return24hPct: h24,
        volatilityPct: estimatedVolatility,
        volume24hUsd: Number(topPair.volume?.h24 ?? fallback.volume24hUsd),
        rsi: estimatedRsi,
        momentum5mPct: m5,
      },
      'dexscreener-base',
    );
    cache.set(cacheKey, { ts: Date.now(), data: live });
    return live;
  } catch {
    cache.set(cacheKey, { ts: Date.now(), data: fallback });
    return fallback;
  } finally {
    clearTimeout(timer);
  }
}

module.exports = {
  DEFAULT_STOCK_ROSTER_PATH,
  readStockRoster,
  normalizeMetrics,
  fetchStockMetrics,
};
