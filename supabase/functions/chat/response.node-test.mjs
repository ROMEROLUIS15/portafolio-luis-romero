import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  buildProviders, buildSystemPrompt, cacheKey, CEREBRAS_MODELS, CEREBRAS_URL,
  FALLBACK, GROQ_MODELS, GROQ_URL, normalizeMessage, sha256hex,
} from './lib.ts';
import { emitChatModelAttempt, emitChatTelemetry, generateStructuredChatAnswer } from './structured-answer.ts';

const chunks = [
  { id: 91n, content: 'Cronix reports more than 250 appointments.', source: 'cronix-stats.json', lang: 'en', similarity: 0.92 },
  { id: 92n, content: 'Cronix processes appointment requests.', source: 'profile.json', lang: 'es', similarity: 0.84 },
  { id: 93n, content: 'Cronix has real appointments.', source: 'cronix-stats.json', lang: 'en', similarity: 0.8 },
];
const providers = buildProviders({ groq: 'secret-groq', cerebras: 'secret-cerebras' });
const answered = { status: 'answered', answer: 'According to the context, **Cronix** has handled more than 250 appointments.', sourceIds: ['chunk-3', 'chunk-1', 'chunk-3'] };
const modelResponse = value => Response.json({ choices: [{ message: { content: typeof value === 'string' ? value : JSON.stringify(value) } }] });

function run(fetchImpl, observeAttempt, lang = 'en') {
  return generateStructuredChatAnswer('private question', chunks, lang, { providers, fetchImpl, observeAttempt });
}

test('Groq uses the request ID allowlist and returns only selected real source labels', async () => {
  const result = await run(async (url, init) => {
    assert.equal(url, GROQ_URL);
    const body = JSON.parse(init.body);
    assert.equal(body.model, GROQ_MODELS[0]);
    assert.equal(body.response_format.type, 'json_schema');
    assert.equal(body.response_format.json_schema.strict, true);
    const schema = body.response_format.json_schema.schema;
    assert.deepEqual(schema.required, ['status', 'answer', 'sourceIds']);
    assert.equal(schema.additionalProperties, false);
    assert.deepEqual(schema.properties.sourceIds.items.enum, ['chunk-1', 'chunk-2', 'chunk-3']);
    const prompt = body.messages[0].content;
    assert.match(prompt, /chunk-1/);
    assert.match(prompt, /never add counts unless the evidence establishes that they do not overlap/i);
    assert.match(prompt, /supported approximations are valid unless the visitor asks for an exact figure/i);
    assert.doesNotMatch(buildSystemPrompt(chunks, 'en'), /sourceIds/);
    return modelResponse(answered);
  });
  assert.deepEqual(result, {
    outcome: 'answered',
    answer: 'Cronix has handled more than 250 appointments.',
    sources: ['cronix-stats.json'],
    citedCount: 2,
  });
});

test('valid bilingual abstention discards any echoed evidence and exits the chain', async () => {
  for (const lang of ['en', 'es']) {
    let calls = 0;
    const observed = [];
    const result = await run(async (_url, init) => {
      calls++;
      if (lang === 'es') {
        const prompt = JSON.parse(init.body).messages[0].content;
        assert.match(prompt, /no sumes cifras salvo que la evidencia establezca que no se superponen/i);
      }
      return modelResponse({ status: 'abstained', answer: 'not for display', sourceIds: ['chunk-1'] });
    }, event => observed.push(event), lang);
    assert.equal(calls, 1);
    assert.equal(observed[0].outcome, 'abstained');
    assert.deepEqual(result, { outcome: 'abstained', answer: FALLBACK[lang], sources: [], citedCount: 0 });
  }
});

test('malformed and invalid evidence fail through models and providers in the existing order', async () => {
  const requests = [];
  const attempts = [];
  const results = [
    '[[ANSWER]] Inline markers should never authorize sources.',
    { ...answered, sourceIds: ['chunk-1', 'unknown'] },
    { status: 'answered', answer: 'The stats are available.' },
    answered,
  ];
  const result = await run(async (url, init) => {
    requests.push([url, JSON.parse(init.body)]);
    return modelResponse(results.shift());
  }, event => attempts.push(event));
  assert.deepEqual(requests.map(([url, b]) => [url, b.model, Boolean(b.response_format)]), [
    [GROQ_URL, GROQ_MODELS[0], true],
    [GROQ_URL, GROQ_MODELS[1], true],
    [CEREBRAS_URL, CEREBRAS_MODELS[0], true],
    [CEREBRAS_URL, CEREBRAS_MODELS[1], false],
  ]);
  assert.deepEqual(attempts.map(event => event.outcome), ['invalid_output', 'invalid_evidence', 'invalid_evidence', 'answered']);
  assert.deepEqual(result.sources, ['cronix-stats.json']);
});

test('all unsuccessful structured attempts stay classified and bounded', async () => {
  const invalid = [
    [{ ...answered, sourceIds: [] }, 'invalid_evidence'],
    [{ ...answered, answer: ' ' }, 'invalid_output'],
    [{ ...answered, answer: 'I cannot answer that from available facts.' }, 'invalid_output'],
    [{ ...answered, answer: 'No dispongo de ese dato.' }, 'invalid_output'],
    [{ ...answered, answer: 'No tengo ese detalle a la mano.' }, 'invalid_output'],
    [{ ...answered, answer: 'No tengo suficiente contexto para responder eso.' }, 'invalid_output'],
    [{ ...answered, answer: 'Solo puedo ayudar con información sobre Luis Romero.' }, 'invalid_output'],
    [{ ...answered, answer: "I don't have enough context to answer that." }, 'invalid_output'],
    [{ ...answered, answer: 'I can only help with information about Luis Romero.' }, 'invalid_output'],
  ];
  for (const [response, outcome] of invalid) {
    let calls = 0;
    await assert.rejects(run(async () => {
      calls++;
      return modelResponse(response);
    }), err => err.outcome === outcome);
    assert.equal(calls, GROQ_MODELS.length + CEREBRAS_MODELS.length);
  }
});

test('a malformed or truncated HTTP success cannot bypass local generation validation', async () => {
  const attempts = [];
  const queue = [
    new Response('invalid HTTP JSON'),
    Response.json({ choices: [{ finish_reason: 'length', message: { content: JSON.stringify(answered) } }] }),
    modelResponse(answered),
  ];
  const result = await run(async () => queue.shift(), attempt => attempts.push(attempt));
  assert.equal(result.outcome, 'answered');
  assert.deepEqual(attempts.map(({ outcome }) => outcome), ['invalid_output', 'invalid_output', 'answered']);
});

test('structured attempts redact HTTP error bodies and observer exceptions never affect fallback', async () => {
  const observed = [];
  const result = await run(async url => url === GROQ_URL
    ? new Response('PRIVATE upstream body', { status: 401 })
    : modelResponse(answered),
  event => {
    observed.push(event);
    throw new Error('logger unavailable');
  });
  assert.equal(result.outcome, 'answered');
  assert.deepEqual(observed.map(({ provider, model, outcome }) => ({ provider, model, outcome })), [
    { provider: 'groq', model: GROQ_MODELS[0], outcome: 'provider_error' },
    { provider: 'cerebras', model: CEREBRAS_MODELS[0], outcome: 'answered' },
  ]);
  assert.ok(!JSON.stringify(observed).includes('PRIVATE'));
  await assert.rejects(run(async () => new Response('PRIVATE upstream body', { status: 401 })), err =>
    !err.message.includes('PRIVATE'));
});

test('production console telemetry selects bounded fields and ignores writer errors', () => {
  let event;
  emitChatTelemetry({
    route: 'generation', outcome: 'invalid_evidence', cache: 'miss',
    retrievedCount: 6, citedCount: 0, elapsedMs: 47,
    prompt: 'PRIVATE question', answer: 'PRIVATE answer', sessionId: 'PRIVATE',
  }, line => { event = JSON.parse(line); throw new Error('logger unavailable'); });
  assert.deepEqual(event, {
    event: 'chat_response', route: 'generation', outcome: 'invalid_evidence', cache: 'miss',
    retrievedCount: 6, citedCount: 0, elapsedMs: 47,
  });
  emitChatModelAttempt({ provider: 'groq', model: GROQ_MODELS[0], outcome: 'answered', body: 'PRIVATE' },
    line => { event = JSON.parse(line); throw new Error('logger unavailable'); });
  assert.deepEqual(event, { event: 'chat_model_attempt', provider: 'groq', model: GROQ_MODELS[0], outcome: 'answered' });
  let unknownLogged = false;
  emitChatModelAttempt({ provider: 'groq', model: 'PRIVATE', outcome: 'answered' }, () => { unknownLogged = true; });
  assert.equal(unknownLogged, false);
});

test('unwrapJsonFence parses markdown-fenced JSON from non-strict fallback models', async () => {
  const fenced = '```json\n' + JSON.stringify(answered) + '\n```';
  const result = await run(async () => modelResponse(fenced));
  assert.equal(result.outcome, 'answered');
  assert.equal(result.answer, 'Cronix has handled more than 250 appointments.');
  assert.deepEqual(result.sources, ['cronix-stats.json']);
});

test('chat cache bypasses v42 answers and still shares normalized equivalents', async () => {
  const question = '¿Cuántas citas tiene Cronix?';
  const oldKey = await sha256hex(`chat-answer-v2:es:${normalizeMessage(question)}`);
  const newKey = await cacheKey(question, 'es');
  assert.notEqual(newKey, oldKey);
  assert.equal(newKey, await cacheKey('cuantas citas tiene cronix', 'es'));
  assert.notEqual(newKey, await cacheKey(question, 'en'));
});
