const { Pool } = require('pg');
const { GENESIS_HASH, nextTranscriptHash } = require('./canonical');

class MatchRepository {
  constructor(connectionString) {
    this.pool = new Pool({ connectionString, max: Number(process.env.FERAS_DB_POOL_SIZE || 10) });
    this._settingsReady = false;
  }

  async close() { await this.pool.end(); }

  async _ensureSettingsTable() {
    if (this._settingsReady) return;
    await this.pool.query(
      `CREATE TABLE IF NOT EXISTS platform_settings (
         key TEXT PRIMARY KEY,
         value JSONB NOT NULL,
         updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
       )`,
    );
    this._settingsReady = true;
  }

  async getPauseState() {
    await this._ensureSettingsTable();
    const { rows } = await this.pool.query(
      'SELECT value, updated_at FROM platform_settings WHERE key = $1',
      ['arena_pause'],
    );
    if (!rows[0] || !rows[0].value) {
      return { paused: false, mode: 'drain', reason: null, pausedAt: null, updatedAt: null };
    }
    const val = rows[0].value;
    return {
      paused: val.paused === true,
      mode: val.mode === 'immediate' ? 'immediate' : 'drain',
      reason: val.reason || null,
      pausedAt: val.paused ? (val.pausedAt || new Date(rows[0].updated_at).toISOString()) : null,
      updatedAt: new Date(rows[0].updated_at).toISOString(),
    };
  }

  async setPauseState({ paused, mode = 'drain', reason = null, cancelScheduled = false } = {}) {
    await this._ensureSettingsTable();
    const isPaused = Boolean(paused);
    const normalizedMode = mode === 'immediate' ? 'immediate' : 'drain';
    const payload = {
      paused: isPaused,
      mode: normalizedMode,
      reason: isPaused ? (reason || 'Paused by operator') : null,
      pausedAt: isPaused ? new Date().toISOString() : null,
    };
    await this.pool.query(
      `INSERT INTO platform_settings (key, value, updated_at)
       VALUES ($1, $2, NOW())
       ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = NOW()`,
      ['arena_pause', payload],
    );
    const cancelledMatches = [];
    if (isPaused && cancelScheduled) {
      const scheduled = await this.listMatches('SCHEDULED', 100);
      for (const match of scheduled) {
        try {
          await this.cancelMatch(match.id, payload.reason || 'Arena paused by operator');
          cancelledMatches.push(match.id);
        } catch {
          // Ignore already completed/cancelled matches
        }
      }
    }
    return { ...(await this.getPauseState()), cancelledMatches };
  }

  async getHouseLiquiditySettings() {
    await this._ensureSettingsTable();
    const { rows } = await this.pool.query(
      'SELECT value, updated_at FROM platform_settings WHERE key = $1',
      ['house_liquidity'],
    );
    if (!rows[0] || !rows[0].value) {
      return { enabled: true, updatedAt: null };
    }
    const val = rows[0].value;
    return {
      enabled: val.enabled !== false,
      updatedAt: new Date(rows[0].updated_at).toISOString(),
    };
  }

  async setHouseLiquiditySettings({ enabled } = {}) {
    await this._ensureSettingsTable();
    const payload = { enabled: Boolean(enabled) };
    await this.pool.query(
      `INSERT INTO platform_settings (key, value, updated_at)
       VALUES ($1, $2, NOW())
       ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = NOW()`,
      ['house_liquidity', payload],
    );
    return this.getHouseLiquiditySettings();
  }

  async createMatch(match) {
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      await client.query(
        `INSERT INTO matches (id, title, category, arena_mode, chain, status, white_profile, black_profile, engine_settings, initial_fen, current_fen, white_clock_ms, black_clock_ms, increment_ms, market_lock_time, transcript_hash)
         VALUES ($1,$2,$3,$4,$5,'SCHEDULED',$6,$7,$8,$9,$9,$10,$10,$11,$12,$13)`,
        [match.id, match.title, match.category, match.arenaMode || 'AI', match.chain || 'SOLANA', match.whiteProfile, match.blackProfile, match.engineSettings, match.initialFen, match.baseTimeMs, match.incrementMs, match.marketLockTime, match.initialHash],
      );
      await this._appendEvent(client, match.id, 1, 'MATCH_CREATED', { type: 'MATCH_CREATED', matchId: match.id, initialFen: match.initialFen }, GENESIS_HASH, match.initialHash);
      await this.enqueueMarketCommand(client, match.id, 'CREATE', `market:create:${match.id}`, { matchId: match.id, lockTime: match.marketLockTime });
      await client.query('COMMIT');
    } catch (error) { await client.query('ROLLBACK'); throw error; } finally { client.release(); }
  }

  async claimNextRunnableMatch(leaseSeconds = 30) {
    const { rows } = await this.pool.query(
      `WITH candidate AS (
         SELECT id FROM matches
         WHERE status = 'LIVE' AND (runner_lease_expires_at IS NULL OR runner_lease_expires_at < NOW())
         ORDER BY created_at ASC FOR UPDATE SKIP LOCKED LIMIT 1
       )
       UPDATE matches SET status = 'LIVE', runner_lease_expires_at = NOW() + ($1 * INTERVAL '1 second'), updated_at = NOW()
       WHERE id IN (SELECT id FROM candidate) RETURNING *`, [leaseSeconds],
    );
    return rows[0] || null;
  }

  async recordMove({ matchId, expectedPly, move, event, eventHash, complete, result, terminationReason }) {
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      const { rows } = await client.query('SELECT * FROM matches WHERE id = $1 FOR UPDATE', [matchId]);
      const match = rows[0];
      if (!match) throw new Error('Match not found');
      if (match.current_ply !== expectedPly) throw new Error('Stale worker lease: match ply changed');
      const sequence = expectedPly + 2;
      const analysisJson = JSON.stringify(move.analysis || []);
      const stockSnapshotJson = move.stockSnapshot ? JSON.stringify(move.stockSnapshot) : null;
      await client.query(
        `INSERT INTO match_moves (match_id, ply, uci, san, fen, pgn, color, piece, captured, promotion, is_check, is_checkmate, time_spent_ms, white_clock_ms, black_clock_ms, eval_centipawns, analysis, stock_snapshot, reasoning, illegal_attempts)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20)`,
        [matchId, move.ply, move.uci, move.san, move.fen, move.pgn, move.color, move.piece, move.captured, move.promotion, move.isCheck, move.isCheckmate, move.timeSpentMs, move.whiteClockMs, move.blackClockMs, move.evalCentipawns, analysisJson, stockSnapshotJson, move.reasoning || null, Number(move.illegalAttempts || 0)],
      );
      await this._appendEvent(client, matchId, sequence, 'MOVE', event, match.transcript_hash || GENESIS_HASH, eventHash);
      await client.query(
        `UPDATE matches SET current_ply=$2, current_fen=$3, pgn=$4, white_clock_ms=$5, black_clock_ms=$6, transcript_hash=$7,
          current_eval_centipawns=$8, current_analysis=$9, status=CASE WHEN $10 THEN 'COMPLETED' ELSE 'LIVE' END, result=$11, termination_reason=$12,
          completed_at=CASE WHEN $10 THEN NOW() ELSE completed_at END, runner_lease_expires_at=NULL, updated_at=NOW() WHERE id=$1`,
        [matchId, move.ply, move.fen, move.pgn, move.whiteClockMs, move.blackClockMs, eventHash, move.evalCentipawns, analysisJson, complete, result, terminationReason],
      );
      if (complete) await this.enqueueMarketCommand(client, matchId, 'SETTLE', `market:settle:${matchId}`, { matchId, result, transcriptHash: eventHash });
      await client.query('COMMIT');
      return { ...match, current_ply: move.ply, current_fen: move.fen, transcript_hash: eventHash };
    } catch (error) { await client.query('ROLLBACK'); throw error; } finally { client.release(); }
  }

  async completeMatch({ matchId, result, terminationReason, event, eventHash }) {
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      const { rows } = await client.query('SELECT * FROM matches WHERE id = $1 FOR UPDATE', [matchId]);
      const match = rows[0];
      if (!match) throw new Error('Match not found');
      if (match.status === 'COMPLETED') return match;
      await this._appendEvent(client, matchId, Number(match.current_ply) + 2, 'GAME_COMPLETED', event, match.transcript_hash || GENESIS_HASH, eventHash);
      await client.query(`UPDATE matches SET status='COMPLETED', result=$2, termination_reason=$3, transcript_hash=$4, completed_at=NOW(), runner_lease_expires_at=NULL, updated_at=NOW() WHERE id=$1`, [matchId, result, terminationReason, eventHash]);
      await this.enqueueMarketCommand(client, matchId, 'SETTLE', `market:settle:${matchId}`, { matchId, result, transcriptHash: eventHash });
      await client.query('COMMIT');
      return { ...match, result, transcript_hash: eventHash };
    } catch (error) { await client.query('ROLLBACK'); throw error; } finally { client.release(); }
  }

  async enqueueMarketCommand(client, matchId, commandType, idempotencyKey, payload, { retryFailed = false } = {}) {
    // Operator actions must be able to retry a settlement that previously
    // failed. Resetting the existing row keeps the idempotency key stable and
    // avoids duplicate commands while the worker is running.
    if (retryFailed) {
      const { rowCount } = await client.query(
        `UPDATE market_commands
            SET status='PENDING', error=NULL, attempts=0, available_at=NOW(), updated_at=NOW()
          WHERE idempotency_key = $1 AND status = 'FAILED'`,
        [idempotencyKey],
      );
      if (rowCount > 0) return;
    }
    await client.query(
      `INSERT INTO market_commands (match_id, command_type, idempotency_key, payload)
       VALUES ($1,$2,$3,$4) ON CONFLICT (idempotency_key) DO NOTHING`,
      [matchId, commandType, idempotencyKey, payload],
    );
  }

  async _appendEvent(client, matchId, sequence, eventType, payload, previousHash, eventHash) {
    await client.query(
      'INSERT INTO match_events (match_id, sequence, event_type, payload, previous_hash, event_hash) VALUES ($1,$2,$3,$4,$5,$6)',
      [matchId, sequence, eventType, payload, previousHash, eventHash],
    );
  }

  async listMatches(status, limit = 200, arenaMode = null) {
    const safeLimit = Math.max(1, Math.min(500, Math.trunc(Number(limit) || 200)));
    const conditions = [];
    const params = [];
    if (status) {
      params.push(status);
      conditions.push(`status = $${params.length}`);
    }
    if (arenaMode) {
      params.push(arenaMode);
      conditions.push(`arena_mode = $${params.length}`);
    }
    const whereClause = conditions.length ? `WHERE ${conditions.join(' AND ')}` : '';
    const { rows } = await this.pool.query(
      `SELECT * FROM matches
        ${whereClause}
        ORDER BY CASE status
                   WHEN 'LIVE' THEN 0
                   WHEN 'SCHEDULED' THEN 1
                   WHEN 'COMPLETED' THEN 2
                   ELSE 3
                 END,
                 COALESCE(started_at, created_at) DESC
        LIMIT ${safeLimit}`,
      params,
    );
    return rows;
  }
  async getMatch(id) { return (await this.pool.query('SELECT * FROM matches WHERE id=$1', [id])).rows[0] || null; }
  async getMoves(id) { return (await this.pool.query('SELECT * FROM match_moves WHERE match_id=$1 ORDER BY ply', [id])).rows; }
  async getEvents(id, after = 0) { return (await this.pool.query('SELECT * FROM match_events WHERE match_id=$1 AND sequence > $2 ORDER BY sequence', [id, after])).rows; }
  async ping() { await this.pool.query('SELECT 1'); }

  /**
   * Abandons SCHEDULED matches that never received an on-chain market and whose
   * betting lock time has already passed. Without this, a single failed CREATE
   * blocks the background matchmaker forever. Matches that did get a market are
   * left untouched so any locked funds stay claimable.
   */
  async abandonStaleUnpairedMatches({ graceSeconds = 0 } = {}) {
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      const { rows } = await client.query(
        `UPDATE matches
            SET status='ABORTED',
                termination_reason='Abandoned: no on-chain market was created before the lock time',
                updated_at=NOW()
          WHERE status='SCHEDULED'
            AND market_address IS NULL
            AND market_lock_time IS NOT NULL
            AND market_lock_time <= NOW() - ($1 * INTERVAL '1 second')
          RETURNING id`,
        [Math.max(0, Math.trunc(graceSeconds))],
      );
      if (rows.length > 0) {
        const ids = rows.map((row) => row.id);
        await client.query(
          `UPDATE market_commands
              SET status='FAILED',
                  error='Abandoned by auto-pair cleanup: the match lock time passed before a market was created',
                  updated_at=NOW()
            WHERE match_id = ANY($1::text[])
              AND command_type = 'CREATE'
              AND status IN ('PENDING', 'AWAITING_SIGNATURE', 'SUBMITTED')`,
          [ids],
        );
      }
      await client.query('COMMIT');
      return rows.map((row) => row.id);
    } catch (error) { await client.query('ROLLBACK'); throw error; } finally { client.release(); }
  }

  async enqueueDueLocks() {
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      const { rows } = await client.query(`SELECT id FROM matches WHERE market_address IS NOT NULL AND status IN ('SCHEDULED','LIVE') AND market_lock_time <= NOW() FOR UPDATE SKIP LOCKED`);
      for (const { id } of rows) await this.enqueueMarketCommand(client, id, 'LOCK', `market:lock:${id}`, { matchId: id });
      await client.query('COMMIT');
      return rows.length;
    } catch (error) { await client.query('ROLLBACK'); throw error; } finally { client.release(); }
  }

  async claimNextMarketCommand() {
    const { rows } = await this.pool.query(
      `WITH candidate AS (
        SELECT id FROM market_commands WHERE status = 'PENDING' AND available_at <= NOW()
        ORDER BY created_at FOR UPDATE SKIP LOCKED LIMIT 1
      ) UPDATE market_commands SET attempts = attempts + 1, updated_at=NOW()
      WHERE id IN (SELECT id FROM candidate) RETURNING *`,
    );
    return rows[0] || null;
  }

  async updateMarketCommand(id, status, { signature = null, error = null } = {}) {
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      const { rows } = await client.query('UPDATE market_commands SET status=$2, transaction_signature=$3, error=$4, updated_at=NOW() WHERE id=$1 RETURNING match_id, command_type', [id, status, signature, error]);
      const command = rows[0];
      if (command && status === 'CONFIRMED' && command.command_type === 'LOCK') {
        await client.query("UPDATE matches SET status='LIVE', started_at=COALESCE(started_at, NOW()), updated_at=NOW() WHERE id=$1 AND status='SCHEDULED'", [command.match_id]);
      }
      if (command && status === 'CONFIRMED' && command.command_type === 'CANCEL') {
        await client.query("UPDATE matches SET status='ABORTED', termination_reason='Market cancelled', updated_at=NOW() WHERE id=$1 AND status <> 'COMPLETED'", [command.match_id]);
      }
      await client.query('COMMIT');
    } catch (error) { await client.query('ROLLBACK'); throw error; } finally { client.release(); }
  }

  async attachMarket(matchId, { marketAddress, vaultAddress }) {
    await this.pool.query('UPDATE matches SET market_address=$2, vault_address=$3, updated_at=NOW() WHERE id=$1', [matchId, marketAddress, vaultAddress]);
  }

  async confirmMarketCommand(matchId, commandType, signature) {
    const result = await this.pool.query(
      `UPDATE market_commands SET status='CONFIRMED', transaction_signature=$3, error=NULL, updated_at=NOW()
       WHERE match_id=$1 AND command_type=$2 AND status IN ('PENDING', 'AWAITING_SIGNATURE', 'SUBMITTED')
       RETURNING id`,
      [matchId, commandType, signature],
    );
    if (result.rowCount !== 1) throw new Error(`Expected exactly one pending ${commandType} command for ${matchId}`);
    if (commandType === 'LOCK') {
      await this.pool.query("UPDATE matches SET status='LIVE', started_at=COALESCE(started_at, NOW()), updated_at=NOW() WHERE id=$1 AND status='SCHEDULED'", [matchId]);
    }
  }

  /* ── Admin operations ────────────────────────────────────────────────
   * These are called only from the token-protected /v1/admin routes. They
   * mutate the database and enqueue on-chain work; the automation worker still
   * performs the actual transaction, so an admin action can never bypass the
   * program's state machine.
   */

  async listMarketCommands(matchId) {
    const { rows } = await this.pool.query(
      'SELECT * FROM market_commands WHERE match_id = $1 ORDER BY created_at DESC',
      [matchId],
    );
    return rows;
  }

  /** Highest `gp-NNN` id in the table, independent of the listing limit. */
  async maxGrandPrixNumber() {
    const { rows } = await this.pool.query(
      `SELECT COALESCE(MAX(SUBSTRING(id FROM '^gp-([0-9]+)$')::int), 0) AS max
         FROM matches WHERE id ~ '^gp-[0-9]+$'`,
    );
    return Number(rows[0]?.max || 0);
  }

  /** Highest `stocks-NNN` id in the table, independent of the listing limit. */
  async maxStocksNumber() {
    const { rows } = await this.pool.query(
      `SELECT COALESCE(MAX(SUBSTRING(id FROM '^stocks-([0-9]+)$')::int), 0) AS max
         FROM matches WHERE id ~ '^stocks-[0-9]+$'`,
    );
    return Number(rows[0]?.max || 0);
  }

  /** Force a final result. The settlement worker retries the on-chain lock if needed. */
  async forceResult(matchId, { result, terminationReason = 'Result set by operator' }) {
    if (!['1-0', '0-1', '1/2-1/2'].includes(result)) {
      throw Object.assign(new Error('Result must be 1-0, 0-1, or 1/2-1/2'), { status: 400 });
    }
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      const { rows } = await client.query('SELECT * FROM matches WHERE id = $1 FOR UPDATE', [matchId]);
      const match = rows[0];
      if (!match) throw Object.assign(new Error('Match not found'), { status: 404 });
      if (match.status === 'COMPLETED' && match.result !== result) {
        throw Object.assign(
          new Error(`Match already completed with result ${match.result}; the on-chain result cannot be changed`),
          { status: 409 },
        );
      }

      let transcriptHash = match.transcript_hash || GENESIS_HASH;
      if (match.status !== 'COMPLETED') {
        const event = {
          type: 'GAME_COMPLETED',
          matchId,
          result,
          terminationReason,
          operator: true,
        };
        transcriptHash = nextTranscriptHash(match.transcript_hash || GENESIS_HASH, event);
        await this._appendEvent(client, matchId, Number(match.current_ply) + 2, 'GAME_COMPLETED', event, match.transcript_hash || GENESIS_HASH, transcriptHash);
        await client.query(
          `UPDATE matches SET status='COMPLETED', result=$2, termination_reason=$3, transcript_hash=$4,
             market_lock_time=LEAST(COALESCE(market_lock_time, NOW()), NOW() - INTERVAL '1 second'),
             completed_at=NOW(), runner_lease_expires_at=NULL, updated_at=NOW() WHERE id=$1`,
          [matchId, result, terminationReason, transcriptHash],
        );
      }

      // A market with no positions will be cancelled by the worker instead of
      // settled, which is the correct outcome and keeps refunds available.
      if (match.market_address) {
        await this.enqueueMarketCommand(
          client,
          matchId,
          'SETTLE',
          `market:settle:${matchId}`,
          { matchId, result, transcriptHash },
          { retryFailed: true },
        );
      }
      await client.query('COMMIT');
      return { ...match, status: 'COMPLETED', result, termination_reason: terminationReason, transcript_hash: transcriptHash };
    } catch (error) { await client.query('ROLLBACK'); throw error; } finally { client.release(); }
  }

  /** Abandon a match. If it has an on-chain market the worker cancels it. */
  async cancelMatch(matchId, reason = 'Cancelled by operator') {
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      const { rows } = await client.query('SELECT * FROM matches WHERE id = $1 FOR UPDATE', [matchId]);
      const match = rows[0];
      if (!match) throw Object.assign(new Error('Match not found'), { status: 404 });
      if (match.status === 'COMPLETED') {
        throw Object.assign(new Error('This match is already completed and settled; it cannot be cancelled'), { status: 409 });
      }
      await client.query(
        "UPDATE matches SET status='ABORTED', termination_reason=$2, runner_lease_expires_at=NULL, updated_at=NOW() WHERE id=$1",
        [matchId, reason],
      );
      if (match.market_address) {
        await this.enqueueMarketCommand(
          client,
          matchId,
          'CANCEL',
          `market:cancel:${matchId}`,
          { matchId, reason },
          { retryFailed: true },
        );
      }
      await client.query('COMMIT');
      return { ...match, status: 'ABORTED', termination_reason: reason };
    } catch (error) { await client.query('ROLLBACK'); throw error; } finally { client.release(); }
  }

  /** Move a market's lock time into the past and queue the lock transaction. */
  async forceLock(matchId) {
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      const { rows } = await client.query('SELECT * FROM matches WHERE id = $1 FOR UPDATE', [matchId]);
      const match = rows[0];
      if (!match) throw Object.assign(new Error('Match not found'), { status: 404 });
      if (!match.market_address) {
        throw Object.assign(new Error('This match has no on-chain market to lock'), { status: 409 });
      }
      await client.query(
        "UPDATE matches SET market_lock_time=NOW() - INTERVAL '1 second', updated_at=NOW() WHERE id=$1",
        [matchId],
      );
      await this.enqueueMarketCommand(
        client,
        matchId,
        'LOCK',
        `market:lock:${matchId}`,
        { matchId },
        { retryFailed: true },
      );
      await client.query('COMMIT');
      return { ...match, market_lock_time: new Date(Date.now() - 1000) };
    } catch (error) { await client.query('ROLLBACK'); throw error; } finally { client.release(); }
  }

  /** Hard delete. Cascades moves, events, and queued commands. */
  async deleteMatch(matchId) {
    const { rowCount } = await this.pool.query('DELETE FROM matches WHERE id = $1', [matchId]);
    if (rowCount !== 1) throw Object.assign(new Error('Match not found'), { status: 404 });
    return { id: matchId, deleted: true };
  }

  /**
   * Compute live AI Agent / Model Elo leaderboard chronologically from completed
   * matches, combined with learned skill counts and illegal-move retry stats.
   */
  async getLeaderboard() {
    const [matchesRes, profilesRes, memoryRes, illegalRes] = await Promise.all([
      this.pool.query(
        `SELECT id, white_profile, black_profile, result, current_ply, completed_at, created_at
           FROM matches
          WHERE status = 'COMPLETED' AND result IN ('1-0', '0-1', '1/2-1/2')
            AND COALESCE(arena_mode, 'AI') = 'AI'
          ORDER BY COALESCE(completed_at, created_at) ASC`,
      ),
      this.pool.query(
        'SELECT id, name, handle, engine, opening, active FROM agent_profiles',
      ).catch(() => ({ rows: [] })),
      this.pool.query(
        'SELECT profile_id, COUNT(*)::int AS count FROM agent_memory GROUP BY profile_id',
      ).catch(() => ({ rows: [] })),
      this.pool.query(
        `SELECT m.id AS match_id,
                SUM(CASE WHEN mv.color = 'WHITE' THEN COALESCE(mv.illegal_attempts, 0) ELSE 0 END)::int AS white_illegal,
                SUM(CASE WHEN mv.color = 'BLACK' THEN COALESCE(mv.illegal_attempts, 0) ELSE 0 END)::int AS black_illegal
           FROM matches m
           JOIN match_moves mv ON mv.match_id = m.id
          WHERE m.status = 'COMPLETED'
          GROUP BY m.id`,
      ).catch(() => ({ rows: [] })),
    ]);

    const memoryById = new Map(memoryRes.rows.map((r) => [r.profile_id, Number(r.count || 0)]));
    const illegalByMatch = new Map(
      illegalRes.rows.map((r) => [
        r.match_id,
        { white: Number(r.white_illegal || 0), black: Number(r.black_illegal || 0) },
      ]),
    );

    const agents = new Map();
    const ensureAgent = (profile) => {
      if (!profile?.id) return null;
      if (!agents.has(profile.id)) {
        const provider = profile.engine?.provider || 'stockfish';
        const model = profile.engine?.model || profile.engine?.name || 'Stockfish';
        agents.set(profile.id, {
          id: profile.id,
          name: profile.name || profile.id,
          handle: profile.handle || profile.id,
          provider,
          model,
          opening: profile.opening?.name || 'Playbook',
          active: profile.active !== false,
          elo: 1500,
          peakElo: 1500,
          matches: 0,
          wins: 0,
          draws: 0,
          losses: 0,
          totalPlies: 0,
          illegalMoveAttempts: 0,
          lessonsLearned: memoryById.get(profile.id) || 0,
          lastPlayedAt: null,
        });
      }
      return agents.get(profile.id);
    };

    for (const p of profilesRes.rows) ensureAgent(p);

    const K = 24;
    for (const row of matchesRes.rows) {
      const white = ensureAgent(row.white_profile);
      const black = ensureAgent(row.black_profile);
      if (!white || !black) continue;

      const expectedWhite = 1 / (1 + Math.pow(10, (black.elo - white.elo) / 400));
      const expectedBlack = 1 - expectedWhite;
      const scoreWhite = row.result === '1-0' ? 1 : row.result === '1/2-1/2' ? 0.5 : 0;
      const scoreBlack = 1 - scoreWhite;

      white.elo = Math.round(white.elo + K * (scoreWhite - expectedWhite));
      black.elo = Math.round(black.elo + K * (scoreBlack - expectedBlack));
      white.peakElo = Math.max(white.peakElo, white.elo);
      black.peakElo = Math.max(black.peakElo, black.elo);

      white.matches += 1;
      black.matches += 1;
      white.totalPlies += Math.ceil(Number(row.current_ply || 0) / 2);
      black.totalPlies += Math.floor(Number(row.current_ply || 0) / 2);

      if (scoreWhite === 1) {
        white.wins += 1;
        black.losses += 1;
      } else if (scoreBlack === 1) {
        black.wins += 1;
        white.losses += 1;
      } else {
        white.draws += 1;
        black.draws += 1;
      }

      const illegals = illegalByMatch.get(row.id);
      if (illegals) {
        white.illegalMoveAttempts += illegals.white;
        black.illegalMoveAttempts += illegals.black;
      }

      const ts = new Date(row.completed_at || row.created_at).toISOString();
      white.lastPlayedAt = ts;
      black.lastPlayedAt = ts;
    }

    const standings = [...agents.values()]
      .map((item) => ({
        ...item,
        winRate: item.matches > 0 ? Number(((item.wins / item.matches) * 100).toFixed(1)) : 0,
      }))
      .sort((a, b) => {
        if (b.elo !== a.elo) return b.elo - a.elo;
        if (b.wins !== a.wins) return b.wins - a.wins;
        return b.matches - a.matches;
      });

    return {
      updatedAt: new Date().toISOString(),
      totalMatches: matchesRes.rows.length,
      models: standings,
    };
  }
}

module.exports = { MatchRepository };
