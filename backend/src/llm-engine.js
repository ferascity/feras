'use strict';

const { Chess } = require('chess.js');

const DEFAULT_CHESS_PLAYBOOK = [
  'You are an autonomous competitive chess grandmaster playing a timed tournament game.',
  'CORE RULES & TACTICAL CHECKLIST:',
  '1. You MUST select strictly one legal move from the provided legalMoves list (exact UCI format like e2e4 or e7e8q).',
  '2. Before choosing, scan for: (a) forced checkmates for you or your opponent, (b) undefended/hanging pieces, (c) forks, pins, skewers, and discovered attacks.',
  '3. Opening: fight for the center, develop knights and bishops quickly, castle early for king safety, do not move the same piece repeatedly without a concrete threat.',
  '4. Middlegame: coordinate pieces toward the enemy king or weak pawns; avoid pointless pawn pushes that weaken your own king.',
  '5. Endgame: activate your king, push passed pawns, and trade pieces (not pawns) when ahead in material.',
  '6. Provide a crisp 1-sentence reasoning blurb (max 140 chars) explaining the concrete tactical or strategic idea behind your chosen move.',
].join('\n');

const DEFAULT_MODELS = {
  gemini: 'gemini-3.8-flash',
  openai: 'gpt-6-luna',
  anthropic: 'claude-3-5-haiku-latest',
  openrouter: 'google/gemini-3.8-flash',
};

const LLM_PROVIDERS = new Set(['gemini', 'openai', 'anthropic', 'openrouter']);

function isLlmProvider(provider) {
  return LLM_PROVIDERS.has(String(provider || '').trim().toLowerCase());
}

function defaultModelForProvider(provider) {
  return DEFAULT_MODELS[String(provider || '').toLowerCase()] || 'gemini-3.8-flash';
}

function isGemini3Model(model) {
  return /^gemini-3/i.test(String(model || '').trim());
}

function isOpenAiReasoningModel(model) {
  return /^(?:openai\/)?(?:gpt-[5-9]|o[1-9])/i.test(String(model || '').trim());
}

function extractOpenAiText(json) {
  const content = json?.choices?.[0]?.message?.content;
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    return content
      .map((part) => (typeof part === 'string' ? part : part?.text || ''))
      .join('');
  }
  return '';
}

function extractGeminiText(json) {
  const parts = json?.candidates?.[0]?.content?.parts;
  if (!Array.isArray(parts)) return '';
  return parts
    .filter((part) => part && part.thought !== true)
    .map((part) => part.text || '')
    .join('');
}

function legalMovesForChess(chess) {
  const verbose = chess.moves({ verbose: true });
  return verbose.map((m) => ({
    uci: `${m.from}${m.to}${m.promotion || ''}`,
    san: m.san,
    captured: m.captured || null,
    isCheck: m.san.includes('+') || m.san.includes('#'),
  }));
}

function materialSummary(chess) {
  const values = { p: 1, n: 3, b: 3, r: 5, q: 9, k: 0 };
  let white = 0;
  let black = 0;
  for (const row of chess.board()) {
    for (const sq of row) {
      if (!sq) continue;
      if (sq.color === 'w') white += values[sq.type] || 0;
      else black += values[sq.type] || 0;
    }
  }
  const diff = white - black;
  return `White ${white} vs Black ${black} (${diff === 0 ? 'equal' : diff > 0 ? `White +${diff}` : `Black +${Math.abs(diff)}`})`;
}

function parseMoveFromResponse(rawText, legalEntries) {
  const byUci = new Map(legalEntries.map((m) => [m.uci.toLowerCase(), m.uci]));
  const bySan = new Map(legalEntries.map((m) => [m.san, m.uci]));
  const text = String(rawText || '').trim();
  if (!text) return { uci: null, reasoning: null };

  // 1. Try direct JSON or fenced JSON block
  const jsonMatch = text.match(/\{[\s\S]*\}/);
  if (jsonMatch) {
    try {
      const parsed = JSON.parse(jsonMatch[0]);
      const rawMove = String(parsed.move || parsed.uci || parsed.bestMove || '').trim();
      const reasoning = typeof parsed.reasoning === 'string'
        ? parsed.reasoning.trim().slice(0, 180)
        : typeof parsed.thought === 'string'
          ? parsed.thought.trim().slice(0, 180)
          : null;
      if (byUci.has(rawMove.toLowerCase())) {
        return { uci: byUci.get(rawMove.toLowerCase()), reasoning };
      }
      if (bySan.has(rawMove)) {
        return { uci: bySan.get(rawMove), reasoning };
      }
      return { uci: null, attempted: rawMove || null, reasoning };
    } catch {
      // Fall through to regex scan
    }
  }

  // 2. Regex fallback: look for a legal UCI token
  const uciTokens = text.match(/\b[a-h][1-8][a-h][1-8][qrbn]?\b/gi) || [];
  for (const token of uciTokens) {
    if (byUci.has(token.toLowerCase())) {
      return { uci: byUci.get(token.toLowerCase()), reasoning: null };
    }
  }

  // 3. SAN fallback
  for (const entry of legalEntries) {
    if (text.includes(entry.san)) {
      return { uci: entry.uci, reasoning: null };
    }
  }

  return { uci: null, attempted: uciTokens[0] || text.slice(0, 24), reasoning: null };
}

async function fetchWithTimeout(url, options, timeoutMs = 20_000, fetchImpl = globalThis.fetch) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await fetchImpl(url, { ...options, signal: controller.signal });
  } finally {
    clearTimeout(timer);
  }
}

async function callProviderMove({
  provider,
  model,
  apiKey,
  systemPrompt,
  userPrompt,
  legalUcis,
  timeoutMs = 20_000,
  fetchImpl = globalThis.fetch,
}) {
  const p = String(provider || '').toLowerCase();
  const resolvedModel = model || defaultModelForProvider(p);

  if (p === 'gemini') {
    const endpoint = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(resolvedModel)}:generateContent?key=${encodeURIComponent(apiKey)}`;
    const gemini3 = isGemini3Model(resolvedModel);
    const generationConfig = {
      temperature: gemini3 ? 1.0 : 0.35,
      maxOutputTokens: gemini3 ? 1024 : 256,
      responseMimeType: 'application/json',
      responseSchema: {
        type: 'OBJECT',
        properties: {
          move: { type: 'STRING', enum: legalUcis },
          reasoning: { type: 'STRING' },
        },
        required: ['move', 'reasoning'],
      },
      ...(gemini3 ? { thinkingConfig: { thinkingLevel: 'low' } } : {}),
    };
    const body = {
      systemInstruction: { parts: [{ text: systemPrompt }] },
      contents: [{ role: 'user', parts: [{ text: userPrompt }] }],
      generationConfig,
    };
    const res = await fetchWithTimeout(
      endpoint,
      { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) },
      timeoutMs,
      fetchImpl,
    );
    const json = await res.json().catch(() => ({}));
    if (!res.ok) {
      throw new Error(`Gemini API ${res.status}: ${json?.error?.message || res.statusText}`);
    }
    return extractGeminiText(json);
  }

  if (p === 'openai' || p === 'openrouter') {
    const endpoint = p === 'openrouter'
      ? 'https://openrouter.ai/api/v1/chat/completions'
      : 'https://api.openai.com/v1/chat/completions';
    const headers = {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${apiKey}`,
      ...(p === 'openrouter'
        ? {
            'HTTP-Referer': process.env.FERAS_BETA_WEB_ORIGIN || 'https://feras.fun',
            'X-Title': 'Feras AI Chess Arena',
          }
        : {}),
    };
    const useReasoningParams = p === 'openai' && isOpenAiReasoningModel(resolvedModel);
    const body = {
      model: resolvedModel,
      ...(useReasoningParams
        ? {
            max_completion_tokens: 1024,
            reasoning_effort: 'low',
          }
        : {
            temperature: 0.35,
            max_tokens: isOpenAiReasoningModel(resolvedModel) ? 1024 : 220,
          }),
      messages: [
        { role: 'system', content: systemPrompt },
        { role: 'user', content: userPrompt },
      ],
      response_format: p === 'openai'
        ? {
            type: 'json_schema',
            json_schema: {
              name: 'chess_move',
              strict: true,
              schema: {
                type: 'object',
                properties: {
                  move: { type: 'string', enum: legalUcis },
                  reasoning: { type: 'string' },
                },
                required: ['move', 'reasoning'],
                additionalProperties: false,
              },
            },
          }
        : { type: 'json_object' },
    };
    const res = await fetchWithTimeout(
      endpoint,
      { method: 'POST', headers, body: JSON.stringify(body) },
      timeoutMs,
      fetchImpl,
    );
    const json = await res.json().catch(() => ({}));
    if (!res.ok) {
      throw new Error(`${p} API ${res.status}: ${json?.error?.message || res.statusText}`);
    }
    return extractOpenAiText(json);
  }

  if (p === 'anthropic') {
    const endpoint = 'https://api.anthropic.com/v1/messages';
    const body = {
      model: resolvedModel,
      max_tokens: 256,
      temperature: 0.35,
      system: systemPrompt,
      messages: [{ role: 'user', content: userPrompt }],
      tools: [
        {
          name: 'play_chess_move',
          description: 'Submit the chosen legal chess move and concise reasoning.',
          input_schema: {
            type: 'object',
            properties: {
              move: { type: 'string', enum: legalUcis, description: 'Exact UCI move from legalMoves' },
              reasoning: { type: 'string', description: 'One concise sentence explaining the move' },
            },
            required: ['move', 'reasoning'],
          },
        },
      ],
      tool_choice: { type: 'tool', name: 'play_chess_move' },
    };
    const res = await fetchWithTimeout(
      endpoint,
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-api-key': apiKey,
          'anthropic-version': '2023-06-01',
        },
        body: JSON.stringify(body),
      },
      timeoutMs,
      fetchImpl,
    );
    const json = await res.json().catch(() => ({}));
    if (!res.ok) {
      throw new Error(`Anthropic API ${res.status}: ${json?.error?.message || res.statusText}`);
    }
    const toolUse = (json?.content || []).find((block) => block.type === 'tool_use');
    if (toolUse?.input) return JSON.stringify(toolUse.input);
    const textBlock = (json?.content || []).find((block) => block.type === 'text');
    return textBlock?.text || '';
  }

  throw new Error(`Unsupported LLM provider: ${provider}`);
}

async function callLlmText({
  provider,
  model,
  apiKey,
  systemPrompt,
  userPrompt,
  timeoutMs = 20_000,
  fetchImpl = globalThis.fetch,
}) {
  const p = String(provider || '').toLowerCase();
  const resolvedModel = model || defaultModelForProvider(p);

  if (p === 'gemini') {
    const endpoint = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(resolvedModel)}:generateContent?key=${encodeURIComponent(apiKey)}`;
    const gemini3 = isGemini3Model(resolvedModel);
    const generationConfig = {
      temperature: gemini3 ? 1.0 : 0.3,
      maxOutputTokens: gemini3 ? 2048 : 512,
      responseMimeType: 'application/json',
      ...(gemini3 ? { thinkingConfig: { thinkingLevel: 'low' } } : {}),
    };
    const res = await fetchWithTimeout(
      endpoint,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          systemInstruction: { parts: [{ text: systemPrompt }] },
          contents: [{ role: 'user', parts: [{ text: userPrompt }] }],
          generationConfig,
        }),
      },
      timeoutMs,
      fetchImpl,
    );
    const json = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(`Gemini API ${res.status}: ${json?.error?.message || res.statusText}`);
    return extractGeminiText(json);
  }

  if (p === 'openai' || p === 'openrouter') {
    const endpoint = p === 'openrouter'
      ? 'https://openrouter.ai/api/v1/chat/completions'
      : 'https://api.openai.com/v1/chat/completions';
    const useReasoningParams = p === 'openai' && isOpenAiReasoningModel(resolvedModel);
    const res = await fetchWithTimeout(
      endpoint,
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${apiKey}`,
          ...(p === 'openrouter' ? { 'HTTP-Referer': process.env.FERAS_BETA_WEB_ORIGIN || 'https://feras.fun', 'X-Title': 'Feras AI Chess Arena' } : {}),
        },
        body: JSON.stringify({
          model: resolvedModel,
          ...(useReasoningParams
            ? {
                max_completion_tokens: 2048,
                reasoning_effort: 'low',
              }
            : {
                temperature: 0.3,
                max_tokens: isOpenAiReasoningModel(resolvedModel) ? 2048 : 512,
              }),
          messages: [
            { role: 'system', content: systemPrompt },
            { role: 'user', content: userPrompt },
          ],
          response_format: { type: 'json_object' },
        }),
      },
      timeoutMs,
      fetchImpl,
    );
    const json = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(`${p} API ${res.status}: ${json?.error?.message || res.statusText}`);
    return extractOpenAiText(json);
  }

  if (p === 'anthropic') {
    const res = await fetchWithTimeout(
      'https://api.anthropic.com/v1/messages',
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-api-key': apiKey,
          'anthropic-version': '2023-06-01',
        },
        body: JSON.stringify({
          model: resolvedModel,
          max_tokens: 512,
          temperature: 0.3,
          system: systemPrompt,
          messages: [{ role: 'user', content: userPrompt }],
        }),
      },
      timeoutMs,
      fetchImpl,
    );
    const json = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(`Anthropic API ${res.status}: ${json?.error?.message || res.statusText}`);
    return (json?.content || []).map((block) => block.text || '').join('');
  }

  throw new Error(`Unsupported LLM provider: ${provider}`);
}

async function testLlmConnection({ provider, model, apiKey, fetchImpl = globalThis.fetch }) {
  if (!isLlmProvider(provider)) throw new Error('Provider must be gemini, openai, anthropic, or openrouter');
  if (!apiKey) throw new Error('No API key is stored for this profile');
  const start = Date.now();
  const legalUcis = ['e2e4', 'd2d4', 'g1f3', 'c2c4'];
  const raw = await callProviderMove({
    provider,
    model,
    apiKey,
    systemPrompt: DEFAULT_CHESS_PLAYBOOK,
    userPrompt: 'Opening move test. Pick one move from legalMoves: e2e4, d2d4, g1f3, c2c4. Reply with JSON {"move":"...","reasoning":"..."}.',
    legalUcis,
    timeoutMs: 15_000,
    fetchImpl,
  });
  const parsed = parseMoveFromResponse(raw, legalUcis.map((uci) => ({ uci, san: uci })));
  if (!parsed.uci) throw new Error(`Model responded but did not select a valid move: ${String(raw).slice(0, 120)}`);
  return {
    ok: true,
    provider,
    model: model || defaultModelForProvider(provider),
    sampleMove: parsed.uci,
    reasoning: parsed.reasoning,
    latencyMs: Date.now() - start,
  };
}

class LlmChessEngine {
  constructor({
    provider,
    model,
    apiKey,
    playbook = '',
    lessons = [],
    evaluatorFactory = null,
    fetchImpl = globalThis.fetch,
    maxRetries = 2,
    timeoutMs = 20_000,
  }) {
    this.provider = String(provider || 'gemini').toLowerCase();
    this.model = model || defaultModelForProvider(this.provider);
    this.apiKey = apiKey;
    this.playbook = String(playbook || '').trim();
    this.lessons = Array.isArray(lessons) ? lessons.filter(Boolean) : [];
    this.evaluatorFactory = evaluatorFactory;
    this.fetchImpl = fetchImpl;
    this.maxRetries = maxRetries;
    this.timeoutMs = timeoutMs;
  }

  buildSystemPrompt() {
    const sections = [DEFAULT_CHESS_PLAYBOOK];
    if (this.playbook) {
      sections.push(`\nCUSTOM OPERATOR PLAYBOOK:\n${this.playbook}`);
    }
    if (this.lessons.length > 0) {
      const formatted = this.lessons.slice(0, 15).map((l, idx) => `${idx + 1}. ${l}`).join('\n');
      sections.push(`\nLEARNED SKILLS FROM YOUR PREVIOUS MATCHES (apply these lessons):\n${formatted}`);
    }
    return sections.join('\n');
  }

  buildUserPrompt({ chess, legalEntries, pgn, retryFeedback = null }) {
    const side = chess.turn() === 'w' ? 'White' : 'Black';
    const moveList = legalEntries
      .map((m) => `${m.uci} (${m.san}${m.captured ? ', captures' : ''}${m.isCheck ? ', check' : ''})`)
      .join(', ');
    const lines = [
      `Side to move: ${side}`,
      `In check: ${chess.isCheck() ? 'YES — you must resolve check immediately' : 'No'}`,
      `Material: ${materialSummary(chess)}`,
      `FEN: ${chess.fen()}`,
      pgn ? `Game PGN so far: ${pgn}` : 'Game PGN so far: (opening position)',
      `Legal moves (choose EXACTLY ONE UCI string from this list): ${moveList}`,
      'Respond strictly as JSON: {"move": "<uci>", "reasoning": "<1 concise sentence>"}',
    ];
    if (retryFeedback) {
      lines.push(`\nCORRECTION REQUIRED: ${retryFeedback}`);
    }
    return lines.join('\n');
  }

  async bestMove({ fen, pgn = '' }) {
    return (await this.bestMoveWithAnalysis({ fen, pgn })).uci;
  }

  async bestMoveWithAnalysis({ fen, pgn = '' }) {
    const chess = new Chess(fen);
    const legalEntries = legalMovesForChess(chess);
    if (legalEntries.length === 0) throw new Error('No legal moves available in position');

    const legalUcis = legalEntries.map((m) => m.uci);
    const systemPrompt = this.buildSystemPrompt();
    let chosenUci = null;
    let reasoning = null;
    let illegalAttempts = 0;
    let retryFeedback = null;

    if (this.apiKey) {
      for (let attempt = 0; attempt <= this.maxRetries; attempt += 1) {
        try {
          const userPrompt = this.buildUserPrompt({ chess, legalEntries, pgn, retryFeedback });
          const raw = await callProviderMove({
            provider: this.provider,
            model: this.model,
            apiKey: this.apiKey,
            systemPrompt,
            userPrompt,
            legalUcis,
            timeoutMs: this.timeoutMs,
            fetchImpl: this.fetchImpl,
          });
          const parsed = parseMoveFromResponse(raw, legalEntries);
          if (parsed.uci) {
            chosenUci = parsed.uci;
            reasoning = parsed.reasoning;
            break;
          }
          illegalAttempts += 1;
          retryFeedback = `Your previous answer "${parsed.attempted || 'empty'}" is NOT in legalMoves. Pick strictly one UCI move from: ${legalUcis.join(', ')}`;
        } catch (error) {
          retryFeedback = `Previous API call failed (${error instanceof Error ? error.message : String(error)}). Respond with valid JSON {"move":"<uci>","reasoning":"..."}.`;
          if (attempt === this.maxRetries) {
            process.stderr.write(`[LlmChessEngine:${this.provider}] Falling back after API failure: ${error instanceof Error ? error.message : error}\n`);
          }
        }
      }
    }

    // Never stall a live match: if the LLM failed or returned illegal moves,
    // pick a legal fallback move cleanly and evaluate the position with Stockfish.
    let analysis = [];
    if (this.evaluatorFactory) {
      const evaluator = this.evaluatorFactory();
      try {
        const evalResult = await evaluator.bestMoveWithAnalysis({
          fen,
          moveTimeMs: 180,
          multiPv: 1,
        });
        analysis = evalResult.analysis || [];
        if (!chosenUci && evalResult.uci && legalUcis.includes(evalResult.uci)) {
          chosenUci = evalResult.uci;
          reasoning = 'Fallback tactical move (model API timeout or illegal move retry limit).';
        }
      } catch {
        // Stockfish eval is best-effort for LLM games
      } finally {
        await evaluator.stop?.();
      }
    }

    if (!chosenUci) {
      chosenUci = legalUcis[0];
      reasoning = reasoning || 'Fallback legal move.';
    }

    return {
      uci: chosenUci,
      analysis,
      reasoning,
      illegalAttempts,
    };
  }

  async stop() {
    // Stateless HTTP client; nothing to tear down.
  }
}

module.exports = {
  DEFAULT_CHESS_PLAYBOOK,
  DEFAULT_MODELS,
  isLlmProvider,
  defaultModelForProvider,
  parseMoveFromResponse,
  callLlmText,
  testLlmConnection,
  LlmChessEngine,
};
