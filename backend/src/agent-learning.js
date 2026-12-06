'use strict';

const { decryptSecret } = require('./crypto-secrets');
const { isLlmProvider, callLlmText } = require('./llm-engine');

const MAX_LESSONS_PER_AGENT = 20;

async function listAgentMemory(pool, profileId, limit = 25) {
  const { rows } = await pool.query(
    `SELECT id, profile_id, match_id, category, lesson, eval_swing_cp, created_at
       FROM agent_memory
      WHERE profile_id = $1
      ORDER BY created_at DESC, id DESC
      LIMIT $2`,
    [profileId, Math.max(1, Math.min(100, Number(limit) || 25))],
  );
  return rows.map((row) => ({
    id: Number(row.id),
    profileId: row.profile_id,
    matchId: row.match_id,
    category: row.category,
    lesson: row.lesson,
    evalSwingCp: row.eval_swing_cp === null ? null : Number(row.eval_swing_cp),
    createdAt: new Date(row.created_at).toISOString(),
  }));
}

async function addAgentMemory(pool, { profileId, matchId = null, category = 'OPERATOR', lesson, evalSwingCp = null }) {
  const cleaned = String(lesson || '').trim().slice(0, 240);
  if (!cleaned) {
    throw Object.assign(new Error('Lesson text is required'), { status: 400 });
  }
  const normalizedCategory = ['POST_GAME', 'BLUNDER', 'OPENING', 'OPERATOR'].includes(category)
    ? category
    : 'OPERATOR';

  const { rows } = await pool.query(
    `INSERT INTO agent_memory (profile_id, match_id, category, lesson, eval_swing_cp)
     VALUES ($1, $2, $3, $4, $5)
     RETURNING id, profile_id, match_id, category, lesson, eval_swing_cp, created_at`,
    [profileId, matchId, normalizedCategory, cleaned, evalSwingCp],
  );

  // Compact older auto-learned rules so prompts stay crisp and focused.
  await pool.query(
    `DELETE FROM agent_memory
      WHERE profile_id = $1
        AND category <> 'OPERATOR'
        AND id NOT IN (
          SELECT id FROM agent_memory
           WHERE profile_id = $1
           ORDER BY created_at DESC, id DESC
           LIMIT $2
        )`,
    [profileId, MAX_LESSONS_PER_AGENT],
  );

  const row = rows[0];
  return {
    id: Number(row.id),
    profileId: row.profile_id,
    matchId: row.match_id,
    category: row.category,
    lesson: row.lesson,
    evalSwingCp: row.eval_swing_cp === null ? null : Number(row.eval_swing_cp),
    createdAt: new Date(row.created_at).toISOString(),
  };
}

async function deleteAgentMemory(pool, profileId, memoryId) {
  const { rowCount } = await pool.query(
    'DELETE FROM agent_memory WHERE id = $1 AND profile_id = $2',
    [Number(memoryId), profileId],
  );
  if (rowCount !== 1) throw Object.assign(new Error('Memory entry not found'), { status: 404 });
  return { id: Number(memoryId), deleted: true };
}

/**
 * Inspect Stockfish evals across moves in a completed game and identify the
 * biggest centipawn drops (blunders) for a given color ('WHITE' | 'BLACK').
 */
function findCriticalBlunders(moves, color) {
  const blunders = [];
  for (let i = 1; i < moves.length; i += 1) {
    const prev = moves[i - 1];
    const curr = moves[i];
    if (curr.color !== color) continue;
    if (prev.eval_centipawns === null || prev.eval_centipawns === undefined) continue;
    if (curr.eval_centipawns === null || curr.eval_centipawns === undefined) continue;
    // Stockfish UCI eval is from the side-to-move's perspective at that ply, or
    // we compare absolute swing magnitude on the player's move.
    const swing = Number(curr.eval_centipawns) - Number(prev.eval_centipawns);
    const loss = color === 'WHITE' ? -swing : swing;
    if (loss >= 150) {
      blunders.push({
        ply: curr.ply,
        san: curr.san,
        uci: curr.uci,
        lossCp: Math.round(loss),
        reasoning: curr.reasoning || null,
      });
    }
  }
  return blunders.sort((a, b) => b.lossCp - a.lossCp).slice(0, 3);
}

/**
 * After a match completes, run a lightweight self-learning reflection call for
 * any participating LLM agent so it distills 1-2 tactical lessons into
 * `agent_memory` for future matches.
 */
async function reflectAfterMatch(repository, matchId, { fetchImpl = globalThis.fetch } = {}) {
  const match = await repository.getMatch(matchId);
  if (!match || match.status !== 'COMPLETED') return [];
  const moves = await repository.getMoves(matchId);
  if (!moves.length) return [];

  const pool = repository.pool;
  const participants = [
    { color: 'WHITE', profile: match.white_profile },
    { color: 'BLACK', profile: match.black_profile },
  ];

  const createdLessons = [];

  for (const { color, profile } of participants) {
    if (!profile?.id || !isLlmProvider(profile?.engine?.provider)) continue;

    // Load live encrypted API key from agent_profiles
    const dbProfile = (
      await pool.query(
        'SELECT id, name, engine, playbook, api_key_encrypted FROM agent_profiles WHERE id = $1',
        [profile.id],
      )
    ).rows[0];
    if (!dbProfile?.api_key_encrypted) continue;

    let apiKey;
    try {
      apiKey = decryptSecret(dbProfile.api_key_encrypted);
    } catch {
      continue;
    }
    if (!apiKey) continue;

    const blunders = findCriticalBlunders(moves, color);
    const outcomeText =
      (color === 'WHITE' && match.result === '1-0') ||
      (color === 'BLACK' && match.result === '0-1')
        ? 'WON'
        : match.result === '1/2-1/2'
          ? 'DREW'
          : 'LOST';

    const existing = await listAgentMemory(pool, profile.id, 10);
    const existingText = existing.length
      ? existing.map((m, idx) => `${idx + 1}. ${m.lesson}`).join('\n')
      : '(none yet)';

    const blunderText = blunders.length
      ? blunders.map((b) => `- Ply ${b.ply}: played ${b.san} (${b.uci}), lost ~${(b.lossCp / 100).toFixed(1)} pawns`).join('\n')
      : '- No major tactical blunders flagged; focus on strategic improvement.';

    const userPrompt = [
      `Match: ${match.title} (${match.id})`,
      `You played as ${color} and ${outcomeText} (${match.result} — ${match.termination_reason || 'completed'}).`,
      `Final PGN:\n${match.pgn || '(no pgn)'}`,
      `Critical mistakes flagged by Stockfish:\n${blunderText}`,
      `Your existing learned rules:\n${existingText}`,
      'Distill 1 or 2 concrete, generalizable chess rules (each under 130 characters, no duplicates of existing rules) that will make you play stronger next match.',
      'Return strictly JSON: {"lessons": ["rule 1", "rule 2"]}',
    ].join('\n\n');

    try {
      const raw = await callLlmText({
        provider: dbProfile.engine?.provider || profile.engine.provider,
        model: dbProfile.engine?.model || profile.engine.model,
        apiKey,
        systemPrompt: 'You are a chess coach distilling sharp, concrete tactical and strategic rules from a finished tournament game. Respond strictly with valid JSON {"lessons": [...]}',
        userPrompt,
        fetchImpl,
      });
      const jsonMatch = String(raw || '').match(/\{[\s\S]*\}/);
      if (!jsonMatch) continue;
      const parsed = JSON.parse(jsonMatch[0]);
      const lessons = Array.isArray(parsed.lessons) ? parsed.lessons.slice(0, 2) : [];
      for (const lesson of lessons) {
        if (typeof lesson !== 'string' || lesson.trim().length < 8) continue;
        const saved = await addAgentMemory(pool, {
          profileId: profile.id,
          matchId: match.id,
          category: blunders.length > 0 ? 'BLUNDER' : 'POST_GAME',
          lesson: lesson.trim(),
          evalSwingCp: blunders[0]?.lossCp ?? null,
        });
        createdLessons.push(saved);
      }
    } catch (error) {
      process.stderr.write(`[AgentLearning] Reflection failed for ${profile.id}: ${error instanceof Error ? error.message : error}\n`);
    }
  }

  return createdLessons;
}

module.exports = {
  listAgentMemory,
  addAgentMemory,
  deleteAgentMemory,
  findCriticalBlunders,
  reflectAfterMatch,
};
