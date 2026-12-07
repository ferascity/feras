'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { Chess } = require('chess.js');

const { encryptSecret, decryptSecret } = require('../backend/src/crypto-secrets');
const {
  LlmChessEngine,
  parseMoveFromResponse,
  isLlmProvider,
  defaultModelForProvider,
} = require('../backend/src/llm-engine');
const { findCriticalBlunders } = require('../backend/src/agent-learning');
const { parseProfile } = require('../backend/src/profiles');

const START_FEN = 'rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1';

test('crypto-secrets encrypts and decrypts API keys with AES-256-GCM and rejects tampering', () => {
  const key = 'test-master-secret-key';
  const plaintext = 'AIzaSy-test-key-1234567890';
  const encrypted = encryptSecret(plaintext, key);

  assert.ok(encrypted.startsWith('enc:v1:'));
  assert.notEqual(encrypted, plaintext);
  assert.equal(decryptSecret(encrypted, key), plaintext);
  assert.equal(encryptSecret('', key), null);
  assert.equal(decryptSecret(null, key), null);

  // Tamper with ciphertext
  const tampered = encrypted.slice(0, -2) + (encrypted.endsWith('aa') ? 'bb' : 'aa');
  assert.throws(() => decryptSecret(tampered, key));
});

test('parseMoveFromResponse extracts legal UCI, SAN, and rejects illegal moves', () => {
  const chess = new Chess(START_FEN);
  const legal = chess.moves({ verbose: true }).map((m) => ({
    uci: `${m.from}${m.to}${m.promotion || ''}`,
    san: m.san,
  }));

  const uciRes = parseMoveFromResponse(
    JSON.stringify({ move: 'e2e4', reasoning: 'Control the center.' }),
    legal,
  );
  assert.equal(uciRes.uci, 'e2e4');
  assert.equal(uciRes.reasoning, 'Control the center.');

  const sanRes = parseMoveFromResponse(
    '```json\n{"move": "Nf3", "reasoning": "Develop knight."}\n```',
    legal,
  );
  assert.equal(sanRes.uci, 'g1f3');
  assert.equal(sanRes.reasoning, 'Develop knight.');

  const illegalRes = parseMoveFromResponse(
    JSON.stringify({ move: 'e2e5', reasoning: 'Illegal 3-square pawn jump' }),
    legal,
  );
  assert.equal(illegalRes.uci, null);
  assert.equal(illegalRes.attempted, 'e2e5');
});

test('LlmChessEngine injects playbook + learned skills and enforces legal moves on Gemini', async () => {
  let capturedBody = null;
  const mockFetch = async (_url, options) => {
    capturedBody = JSON.parse(options.body);
    return {
      ok: true,
      status: 200,
      json: async () => ({
        candidates: [
          {
            content: {
              parts: [
                {
                  text: JSON.stringify({
                    move: 'e2e4',
                    reasoning: 'Claim central space and open diagonals.',
                  }),
                },
              ],
            },
          },
        ],
      }),
    };
  };

  const engine = new LlmChessEngine({
    provider: 'gemini',
    model: 'gemini-3.8-flash',
    apiKey: 'fake-gemini-key',
    playbook: 'Play sharp tactical gambits.',
    lessons: ['Never leave your back rank undefended.'],
    fetchImpl: mockFetch,
  });

  const result = await engine.bestMoveWithAnalysis({ fen: START_FEN, pgn: '' });
  assert.equal(result.uci, 'e2e4');
  assert.equal(result.reasoning, 'Claim central space and open diagonals.');
  assert.equal(result.illegalAttempts, 0);

  // Verify playbook & learned skill reached systemInstruction and legal enum + Gemini 3 thinkingConfig were enforced
  const sysText = capturedBody.systemInstruction.parts[0].text;
  assert.match(sysText, /Play sharp tactical gambits/);
  assert.match(sysText, /Never leave your back rank undefended/);
  assert.ok(capturedBody.generationConfig.responseSchema.properties.move.enum.includes('e2e4'));
  assert.deepEqual(capturedBody.generationConfig.thinkingConfig, { thinkingLevel: 'low' });
  assert.equal(capturedBody.generationConfig.maxOutputTokens, 1024);
});

test('LlmChessEngine retries on illegal move and tracks illegalAttempts', async () => {
  let calls = 0;
  const mockFetch = async () => {
    calls += 1;
    const reply =
      calls === 1
        ? { move: 'e2e5', reasoning: 'Hallucinated pawn jump.' }
        : { move: 'd2d4', reasoning: 'Corrected central pawn push.' };
    return {
      ok: true,
      status: 200,
      json: async () => ({
        choices: [{ message: { content: JSON.stringify(reply) } }],
      }),
    };
  };

  const engine = new LlmChessEngine({
    provider: 'openai',
    model: 'gpt-4o-mini',
    apiKey: 'fake-openai-key',
    fetchImpl: mockFetch,
    maxRetries: 2,
  });

  const result = await engine.bestMoveWithAnalysis({ fen: START_FEN });
  assert.equal(calls, 2);
  assert.equal(result.uci, 'd2d4');
  assert.equal(result.illegalAttempts, 1);
  assert.equal(result.reasoning, 'Corrected central pawn push.');
});

test('LlmChessEngine falls back to a legal move instead of stalling when API errors out', async () => {
  const mockFetch = async () => {
    throw new Error('upstream 503');
  };

  const engine = new LlmChessEngine({
    provider: 'anthropic',
    model: 'claude-3-5-sonnet-latest',
    apiKey: 'fake-anthropic-key',
    fetchImpl: mockFetch,
    maxRetries: 1,
  });

  const result = await engine.bestMoveWithAnalysis({ fen: START_FEN });
  const chess = new Chess(START_FEN);
  const legalUcis = chess.moves({ verbose: true }).map((m) => `${m.from}${m.to}${m.promotion || ''}`);
  assert.ok(legalUcis.includes(result.uci), `fallback move ${result.uci} must be legal`);
});

test('findCriticalBlunders detects >=150cp drops for White and Black', () => {
  const moves = [
    { ply: 1, color: 'WHITE', san: 'e4', uci: 'e2e4', eval_centipawns: 20 },
    { ply: 2, color: 'BLACK', san: 'e5', uci: 'e7e5', eval_centipawns: 15 },
    { ply: 3, color: 'WHITE', san: 'Qh5', uci: 'd1h5', eval_centipawns: -240, reasoning: 'Early queen attack' },
    { ply: 4, color: 'BLACK', san: 'g6', uci: 'g7g6', eval_centipawns: 180, reasoning: 'Blundered rook fork' },
  ];

  const whiteBlunders = findCriticalBlunders(moves, 'WHITE');
  assert.equal(whiteBlunders.length, 1);
  assert.equal(whiteBlunders[0].ply, 3);
  assert.equal(whiteBlunders[0].san, 'Qh5');
  assert.equal(whiteBlunders[0].lossCp, 255);

  const blackBlunders = findCriticalBlunders(moves, 'BLACK');
  assert.equal(blackBlunders.length, 1);
  assert.equal(blackBlunders[0].ply, 4);
  assert.equal(blackBlunders[0].san, 'g6');
  assert.equal(blackBlunders[0].lossCp, 420);
});

test('parseProfile accepts LLM providers with playbook and API key', () => {
  assert.equal(isLlmProvider('gemini'), true);
  assert.equal(isLlmProvider('stockfish'), false);
  assert.ok(defaultModelForProvider('gemini'));

  const parsed = parseProfile({
    id: 'gemini-flash-blitz',
    name: 'Gemini 3.8 Flash',
    handle: 'gemini-flash',
    color: 'White',
    engine: {
      provider: 'gemini',
      model: 'gemini-3.8-flash',
    },
    opening: { name: 'Aggressive Gambit', moves: [] },
    playbook: 'Castle early and attack the kingside.',
    apiKey: 'AIza-secret-test-key',
  });

  assert.equal(parsed.id, 'gemini-flash-blitz');
  assert.equal(parsed.engine.provider, 'gemini');
  assert.equal(parsed.engine.model, 'gemini-3.8-flash');
  assert.equal(parsed.playbook, 'Castle early and attack the kingside.');
  assert.equal(parsed.apiKey, 'AIza-secret-test-key');
});
