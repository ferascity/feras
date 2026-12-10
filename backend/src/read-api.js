const { verifyTranscript } = require('./canonical');

function agent(profile, color, matchId, statsById = null) {
  const provider = profile.engine?.provider || 'stockfish';
  const isLlm = provider !== 'stockfish';
  const standing = statsById?.get(profile?.id) || null;
  const elo = standing && Number.isFinite(Number(standing.elo)) ? Number(standing.elo) : 1500;
  const peakElo = standing && Number.isFinite(Number(standing.peakElo)) ? Number(standing.peakElo) : elo;
  const totalMatches = standing ? Number(standing.matches || 0) : 0;
  const wins = standing ? Number(standing.wins || 0) : 0;
  const losses = standing ? Number(standing.losses || 0) : 0;
  const draws = standing ? Number(standing.draws || 0) : 0;
  const winRate = standing ? Number(standing.winRate || 0) : 0;
  return {
    id: profile.id, name: profile.name, handle: profile.handle, badgeEmoji: color === 'White' ? 'W' : 'B', tier: isLlm ? 'LLM' : 'ENGINE', status: 'IN_MATCH',
    stats: { elo, peakElo, totalMatches, wins, losses, draws, winRate, avgMoveTimeSec: 0, aggressionScore: 0, accuracyPercent: 0, favoredOpening: profile.opening?.name || (isLlm ? 'Custom Playbook' : 'Stockfish'), eloHistory: [] },
    architecture: {
      baseModel: profile.engine?.model || profile.engine?.name || 'Stockfish',
      parameters: isLlm ? String(provider).toUpperCase() : `Skill ${profile.engine?.skillLevel ?? 'unknown'}`,
      contextWindow: 'N/A',
      searchAlgorithm: isLlm ? 'Playbook + Rules' : 'UCI',
      evalDepth: 0,
      author: 'Feras',
    },
    currentMatchId: matchId, earningsSol: 0, totalVolumeUsdc: 0,
  };
}

function outcome(result) { return result === '1-0' ? 'WHITE' : result === '0-1' ? 'BLACK' : 'DRAW'; }

function serializeMoves(moves) {
  return moves.map((move) => ({
    ply: move.ply,
    from: move.uci.slice(0, 2),
    to: move.uci.slice(2, 4),
    piece: move.piece,
    color: move.color === 'WHITE' ? 'w' : 'b',
    san: move.san,
    fen: move.fen,
    evalCentipawns: move.eval_centipawns,
    analysis: move.analysis || [],
    reasoning: move.reasoning || null,
    illegalAttempts: Number(move.illegal_attempts || 0),
    stockSnapshot: move.stock_snapshot || null,
    timeSpentSec: Number(move.time_spent_ms) / 1000,
    captured: move.captured,
    promotion: move.promotion,
    isCheck: move.is_check,
    isCheckmate: move.is_checkmate,
    winProbabilityWhite: 0.5,
  }));
}

/**
 * Serialize a match for the public API.
 *
 * `moves` is optional on purpose. The arena list only needs a move count; a
 * single completed match can carry 200+ fully analyzed moves, and shipping all
 * of them for every match produced a 12 MB response. Replays are fetched
 * lazily per selected match through /v1/matches/:id/replay.
 */
function serializeMatch(match, moves = null, { statsById = null, viewerCount = 0 } = {}) {
  const status = match.status === 'SCHEDULED' ? 'UPCOMING' : match.status === 'COMPLETED' || match.status === 'ABORTED' ? 'COMPLETED' : 'LIVE';
  const moveList = Array.isArray(moves) ? moves : null;
  return {
    id: match.id, title: match.title, category: match.category,
    arenaMode: match.arena_mode || 'AI',
    chain: match.chain || 'SOLANA',
    status,
    whiteAgent: agent(match.white_profile, 'White', match.id, statsById), blackAgent: agent(match.black_profile, 'Black', match.id, statsById),
    currentPly: match.current_ply,
    moveCount: moveList ? moveList.length : Number(match.current_ply || 0),
    totalPlies: match.status === 'COMPLETED' ? match.current_ply : undefined,
    timeControl: `${Math.floor(Number(match.white_clock_ms) / 60000)}+${Math.floor(Number(match.increment_ms) / 1000)}`,
    viewerCount: Math.max(0, Number(viewerCount || 0)), poolVolumeUsdc: 0,
    marketEstimates: { whiteMultiplier: 0, drawMultiplier: 0, blackMultiplier: 0 },
    currentFen: match.current_fen, startedAt: match.started_at, evalScore: Number(match.current_eval_centipawns || 0) / 100,
    engineAnalysis: match.current_analysis || [],
    marketAddress: match.market_address, vaultAddress: match.vault_address,
    lockTime: match.market_lock_time ? Math.floor(new Date(match.market_lock_time).getTime() / 1000) : null,
    marketLockTime: match.market_lock_time ? new Date(match.market_lock_time).toISOString() : null,
    transcriptHash: match.transcript_hash,
    hasReplay: moveList ? moveList.length > 0 : Number(match.current_ply || 0) > 0,
    replay: {
      matchId: match.id, initialFen: match.initial_fen,
      moves: moveList ? serializeMoves(moveList) : [],
      result: match.result, terminationReason: match.termination_reason || 'In progress', pgn: match.pgn,
    },
    result: match.result === '*' ? null : outcome(match.result),
  };
}

function createReadApi(repository, { getViewerCount = null, statsCacheTtlMs = 15_000 } = {}) {
  let statsCache = { at: 0, map: null };

  async function getStatsById() {
    if (typeof repository?.getLeaderboard !== 'function') return null;
    const now = Date.now();
    if (statsCache.map && now - statsCache.at < statsCacheTtlMs) {
      return statsCache.map;
    }
    try {
      const board = await repository.getLeaderboard();
      const map = new Map((board?.models || []).map((model) => [model.id, model]));
      statsCache = { at: now, map };
      return map;
    } catch {
      return statsCache.map;
    }
  }

  const viewersFor = (matchId) => (typeof getViewerCount === 'function' ? Number(getViewerCount(matchId) || 0) : 0);

  return {
    repository,
    async list(status, { limit = 200, arenaMode = null } = {}) {
      const [matches, statsById] = await Promise.all([
        repository.listMatches(status === 'LIVE' ? 'LIVE' : status === 'UPCOMING' ? 'SCHEDULED' : status === 'COMPLETED' ? 'COMPLETED' : undefined, limit, arenaMode),
        getStatsById(),
      ]);
      // ABORTED rows are scheduler artifacts (a round that never got a market).
      // They have no moves and no on-chain market, so they are not listed.
      return matches
        .filter((match) => match.status !== 'ABORTED')
        .map((match) => serializeMatch(match, null, { statsById, viewerCount: viewersFor(match.id) }));
    },
    async get(id) {
      const match = await repository.getMatch(id);
      if (!match) return null;
      const [moves, statsById] = await Promise.all([repository.getMoves(id), getStatsById()]);
      return serializeMatch(match, moves, { statsById, viewerCount: viewersFor(match.id) });
    },
    async replay(id) { const match = await repository.getMatch(id); return match ? serializeMatch(match, await repository.getMoves(id)).replay : null; },
    async events(id, after) { return repository.getEvents(id, after); },
    async transcript(id) {
      const match = await repository.getMatch(id);
      if (!match) return null;
      const events = await repository.getEvents(id);
      return { matchId: id, storedTranscriptHash: match.transcript_hash, ...verifyTranscript(events, match.transcript_hash), events };
    },
    async ready() { await repository.ping(); return { status: 'ok', matchSource: 'postgres' }; },
    async leaderboard() {
      const board = await repository.getLeaderboard();
      statsCache = { at: Date.now(), map: new Map((board?.models || []).map((model) => [model.id, model])) };
      return board;
    },
  };
}

module.exports = { createReadApi, serializeMatch };
