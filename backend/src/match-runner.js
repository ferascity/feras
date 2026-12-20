const { Chess } = require('chess.js');
const { nextTranscriptHash } = require('./canonical');
const { fetchStockMetrics } = require('./stock-feed');
const { buildStockEngineParams, selectStockMove } = require('./stock-engine');

const INITIAL_FEN = 'rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1';

function uciToMove(uci) {
  if (!/^[a-h][1-8][a-h][1-8][qrbn]?$/.test(uci)) throw new Error(`Engine returned invalid UCI move: ${uci}`);
  return { from: uci.slice(0, 2), to: uci.slice(2, 4), promotion: uci[4] };
}

function resultForGame(chess) {
  if (chess.isCheckmate()) return chess.turn() === 'w' ? { result: '0-1', reason: 'Checkmate' } : { result: '1-0', reason: 'Checkmate' };
  if (chess.isDraw()) return { result: '1/2-1/2', reason: chess.isStalemate() ? 'Stalemate' : 'Draw by rule' };
  return { result: '*', reason: null };
}

function openingMove(profile, currentPly, chess) {
  const move = profile.opening?.moves?.[Math.floor(currentPly / 2)];
  if (!move) return null;
  try {
    const candidate = chess.move(uciToMove(move));
    chess.undo();
    return candidate ? move : null;
  } catch {
    return null;
  }
}

class MatchRunner {
  constructor({ repository, engineFactory, erManager = null, now = () => Date.now() }) {
    this.repository = repository;
    this.engineFactory = engineFactory;
    this.erManager = erManager;
    this.now = now;
  }

  async runOnePly(match) {
    const chess = new Chess(match.current_fen || match.initial_fen || INITIAL_FEN);
    if (chess.isGameOver()) return this.complete(match, chess);

    const isWhite = chess.turn() === 'w';
    const profile = isWhite ? match.white_profile : match.black_profile;
    const remaining = Number(isWhite ? match.white_clock_ms : match.black_clock_ms);
    if (remaining <= 0) return this.timeout(match, isWhite);

    const started = this.now();
    let effectiveEngine = profile.engine;
    let stockModulation = null;
    if (match.arena_mode === 'STOCKS' || profile.ticker) {
      const metrics = await fetchStockMetrics(profile);
      const computed = buildStockEngineParams(profile.engine, metrics);
      effectiveEngine = computed.effectiveEngine;
      stockModulation = computed.modulation;
    }

    const engine = await this.engineFactory(effectiveEngine, profile);
    let uci;
    let analysis = [];
    let moveReason = null;
    let reasoning = null;
    let illegalAttempts = 0;
    const bookMove = openingMove(profile, Number(match.current_ply), chess);
    try {
      if (bookMove) {
        uci = bookMove;
      } else if (engine.bestMoveWithAnalysis) {
        const search = await engine.bestMoveWithAnalysis({
          fen: chess.fen(),
          pgn: match.pgn || '',
          moveTimeMs: Math.min(effectiveEngine.moveTimeMs || 1200, remaining),
          multiPv: effectiveEngine.multiPv || 1,
        });
        if (stockModulation) {
          const picked = selectStockMove(search, stockModulation);
          uci = picked.uci;
          moveReason = picked.reason;
        } else {
          uci = search.uci;
        }
        analysis = search.analysis || [];
        reasoning = typeof search.reasoning === 'string' ? search.reasoning : null;
        illegalAttempts = Number(search.illegalAttempts || 0);
      } else {
        uci = await engine.bestMove({
          fen: chess.fen(),
          pgn: match.pgn || '',
          moveTimeMs: Math.min(effectiveEngine.moveTimeMs || 1200, remaining),
        });
      }
    } finally {
      await engine.stop?.();
    }
    const elapsed = Math.max(0, this.now() - started);
    const adjusted = Math.max(0, remaining - elapsed);
    if (adjusted === 0) return this.timeout(match, isWhite);

    const move = chess.move(uciToMove(uci));
    if (!move) throw new Error(`Engine produced an illegal move for ${match.id}: ${uci}`);
    const whiteClock = isWhite ? adjusted + Number(match.increment_ms) : Number(match.white_clock_ms);
    const blackClock = isWhite ? Number(match.black_clock_ms) : adjusted + Number(match.increment_ms);
    const gameResult = resultForGame(chess);
    const stockSnapshot = stockModulation ? { ...stockModulation, moveReason } : null;
    const source = bookMove
      ? 'OPENING_BOOK'
      : profile.engine?.provider && profile.engine.provider !== 'stockfish'
        ? String(profile.engine.provider).toUpperCase()
        : 'STOCKFISH';
    const event = {
      type: 'MOVE',
      matchId: match.id,
      ply: Number(match.current_ply) + 1,
      uci,
      san: move.san,
      fen: chess.fen(),
      whiteClockMs: whiteClock,
      blackClockMs: blackClock,
      timeSpentMs: elapsed,
      source,
      analysis,
      ...(reasoning ? { reasoning } : {}),
      ...(illegalAttempts > 0 ? { illegalAttempts } : {}),
      ...(stockSnapshot ? { stockSnapshot } : {}),
    };

    const eventHash = nextTranscriptHash(match.transcript_hash, event);
    const updated = await this.repository.recordMove({
      matchId: match.id,
      expectedPly: Number(match.current_ply),
      move: {
        ply: event.ply,
        uci,
        san: move.san,
        fen: chess.fen(),
        pgn: chess.pgn({ maxWidth: 0, newline: '\n' }),
        color: isWhite ? 'WHITE' : 'BLACK',
        piece: move.piece,
        captured: move.captured || null,
        promotion: move.promotion || null,
        isCheck: chess.isCheck(),
        isCheckmate: chess.isCheckmate(),
        timeSpentMs: elapsed,
        whiteClockMs: whiteClock,
        blackClockMs: blackClock,
        evalCentipawns: analysis[0]?.scoreCp ?? null,
        analysis,
        reasoning,
        illegalAttempts,
        stockSnapshot,
      },
      event,
      eventHash,
      complete: gameResult.result !== '*',
      result: gameResult.result,
      terminationReason: gameResult.reason,
    });

    if (this.erManager && match.chain !== 'BASE') {
      try {
        await this.erManager.streamMove({
          matchId: match.id,
          ply: event.ply,
          uci,
          evalCp: analysis[0]?.scoreCp ?? 0,
          transcriptHash: eventHash,
        });
        if (gameResult.result !== '*') {
          await this.erManager.settleAndUndelegate({
            matchId: match.id,
            result: gameResult.result,
          });
        }
      } catch (erErr) {
        process.stderr.write(
          `[MagicBlock ER] Stream error on ${match.id} ply=${event.ply}: ${erErr instanceof Error ? erErr.message : erErr}\n`,
        );
      }
    }

    return updated;
  }

  async timeout(match, whiteTimedOut) {
    const result = whiteTimedOut ? '0-1' : '1-0';
    const event = { type: 'GAME_COMPLETED', matchId: match.id, result, reason: 'Time forfeit' };
    const completed = await this.repository.completeMatch({
      matchId: match.id,
      result,
      terminationReason: 'Time forfeit',
      event,
      eventHash: nextTranscriptHash(match.transcript_hash, event),
    });
    if (this.erManager && match.chain !== 'BASE') {
      await this.erManager.settleAndUndelegate({ matchId: match.id, result }).catch(() => {});
    }
    return completed;
  }

  async complete(match, chess) {
    const { result, reason } = resultForGame(chess);
    if (result === '*') return match;
    const event = { type: 'GAME_COMPLETED', matchId: match.id, result, reason };
    const completed = await this.repository.completeMatch({
      matchId: match.id,
      result,
      terminationReason: reason,
      event,
      eventHash: nextTranscriptHash(match.transcript_hash, event),
    });
    if (this.erManager && match.chain !== 'BASE') {
      await this.erManager.settleAndUndelegate({ matchId: match.id, result }).catch(() => {});
    }
    return completed;
  }
}

module.exports = { MatchRunner, INITIAL_FEN, uciToMove, resultForGame, openingMove };
