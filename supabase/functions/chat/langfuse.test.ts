/**
 * Langfuse export — unit tests (chat-observability S5, S8).
 */
import assert from 'node:assert/strict';
import { buildTracePayload, exportTrace, langfuseConfig, type TraceInput } from './langfuse.ts';

const CONFIG = { url: 'https://langfuse.fixture.invalid/api/public/otel/v1/traces', authorization: 'Basic cGs6c2s=' };
const INPUT: TraceInput = {
  traffic: 'visitor', lang: 'en', outcome: 'cache_hit', diagnosticId: null, chunksRetrieved: 0, citedCount: null,
  attempts: null, endMs: 1_700_000_000_012,
  timing: { startMs: 1_700_000_000_000, cacheLookup: { startMs: 1_700_000_000_005, durationMs: 7 } },
};
const spansOf = (input: TraceInput) => buildTracePayload(input).resourceSpans[0].scopeSpans[0].spans;

Deno.test('langfuse config: off unless the three values are set', () => {
  const lines: string[] = [];
  const full = { publicKey: 'pk', secretKey: 'sk', baseUrl: 'https://langfuse.fixture.invalid' };
  for (const missing of ['publicKey', 'secretKey', 'baseUrl']) {
    assert.equal(langfuseConfig({ ...full, [missing]: undefined }, line => lines.push(line)), null);
    assert.equal(langfuseConfig({ ...full, [missing]: '' }, line => lines.push(line)), null);
  }
  assert.deepEqual(lines, []);
});

Deno.test('langfuse config: the base URL is normalised', () => {
  for (const baseUrl of ['https://langfuse.fixture.invalid', 'https://langfuse.fixture.invalid//',
    ' https://langfuse.fixture.invalid/\n']) {
    assert.deepEqual(langfuseConfig({ publicKey: 'pk', secretKey: 'sk', baseUrl }), CONFIG, baseUrl);
  }
});

Deno.test('langfuse config: an invalid value turns the export off with one warning and no value', () => {
  for (const values of [
    { baseUrl: 'http://langfuse.fixture.invalid' }, { baseUrl: 'synthetic-private-not-a-url' },
    { baseUrl: 'https://user:synthetic-private@langfuse.fixture.invalid' },
    { baseUrl: 'https://langfuse.fixture.invalid?key=synthetic-private' },
    { secretKey: 'synthetic-private-ñ€' },
  ]) {
    const lines: string[] = [];
    const config = langfuseConfig(
      { publicKey: 'pk', secretKey: 'sk', baseUrl: 'https://langfuse.fixture.invalid', ...values },
      line => lines.push(line),
    );
    assert.equal(config, null, JSON.stringify(values));
    assert.equal(lines.length, 1);
    assert.equal(lines[0].includes('synthetic-private'), false);
  }
});

Deno.test('langfuse payload: OTLP ids, nanosecond strings, and a span only per phase that ran', () => {
  const spans = spansOf(INPUT);
  assert.deepEqual(spans.map(span => span.name), ['chat', 'cache_lookup']);
  assert.match(spans[0].traceId, /^[0-9a-f]{32}$/);
  for (const span of spans) assert.match(span.spanId, /^[0-9a-f]{16}$/);
  assert.equal(spans[1].traceId, spans[0].traceId);
  assert.equal(spans[1].parentSpanId, spans[0].spanId);
  assert.equal('parentSpanId' in spans[0], false);
  assert.deepEqual([spans[1].startTimeUnixNano, spans[1].endTimeUnixNano],
    ['1700000000005000000', '1700000000012000000']);
});

Deno.test('langfuse payload: only the named fields are read, so extra text never travels', () => {
  const extra = 'synthetic-private-extra';
  const input = { ...INPUT, question: extra, answer: extra, sessionToken: extra, messageHash: extra,
    attempts: [{ provider: 'groq', model: 'm', outcome: 'answered', prompt: extra }] } as unknown as TraceInput;
  assert.equal(JSON.stringify(buildTracePayload(input)).includes(extra), false);
});

Deno.test('langfuse export: one POST with Basic auth; a failure leaves one line and never throws', async () => {
  const lines: string[] = [];
  const warn = console.warn;
  console.warn = (line: string) => { lines.push(line); };
  try {
    const sent: Request[] = [];
    await exportTrace(CONFIG, INPUT, { fetchImpl: (input, init) => {
      sent.push(new Request(input, init));
      return Promise.resolve(new Response('{}'));
    } });
    assert.equal(sent.length, 1);
    assert.deepEqual([sent[0].method, sent[0].url], ['POST', CONFIG.url]);
    assert.equal(sent[0].headers.get('authorization'), CONFIG.authorization);
    assert.equal(sent[0].headers.get('content-type'), 'application/json');
    assert.equal(sent[0].headers.get('x-langfuse-ingestion-version'), '4');
    assert.deepEqual(lines, []);

    let calls = 0;
    for (const [fetchImpl, reason] of [
      [() => Promise.resolve(new Response('synthetic-private-body', { status: 401 })), '401'],
      [() => Promise.reject(new Error('synthetic-private-network')), 'network'],
      [(_input: unknown, init?: RequestInit) => new Promise<Response>((_resolve, reject) => {
        init!.signal!.addEventListener('abort', () => reject(init!.signal!.reason));
      }), 'timeout'],
    ] as const) {
      lines.length = 0;
      await exportTrace(CONFIG, INPUT, { timeoutMs: 20, fetchImpl: ((input: unknown, init?: RequestInit) => {
        calls++;
        return fetchImpl(input, init);
      }) as typeof fetch });
      assert.deepEqual(lines, [`[chat] langfuse export failed: ${reason}`]);
    }
    assert.equal(calls, 3, 'no retries');
  } finally {
    console.warn = warn;
  }
});

Deno.test('langfuse payload: one rerank span per attempt, sequential, with outcome, status, model and cost', () => {
  const rerank = { startMs: 1_700_000_000_010, attempts: [
    { provider: 'voyage', model: 'rerank-3', outcome: 'http_error', httpStatus: 429, latencyMs: 100 },
    { provider: 'openrouter', model: 'mongodb/rerank-3', outcome: 'reranked', httpStatus: 200, latencyMs: 300,
      costUsd: 0.0002, totalTokens: 4200, text: 'synthetic-private-chunk' },
  ] } as unknown as TraceInput['timing']['rerank'];
  const payload = buildTracePayload({ ...INPUT, timing: { startMs: INPUT.timing.startMs, rerank } });
  const spans = payload.resourceSpans[0].scopeSpans[0].spans;
  assert.deepEqual(spans.map(span => span.name), ['chat', 'rerank', 'rerank']);
  const read = (span: typeof spans[number]) => Object.fromEntries(
    span.attributes.map(({ key, value }) => [key.replace('langfuse.observation.', ''), value.stringValue]));
  const [voyage, openrouter] = spans.slice(1).map(read);
  assert.deepEqual([voyage.level, voyage.status_message, voyage['model.name'], voyage['metadata.outcome'],
    voyage['metadata.http_status'], voyage['metadata.provider']],
    [undefined, undefined, 'rerank-3', 'http_error', '429', 'voyage']);
  assert.deepEqual([openrouter.level, openrouter['model.name'], openrouter['metadata.outcome'],
    openrouter.cost_details], [undefined, 'mongodb/rerank-3', 'reranked', '{"total":0.0002}']);
  assert.deepEqual([spans[1].endTimeUnixNano, spans[2].startTimeUnixNano, spans[2].endTimeUnixNano],
    ['1700000000110000000', '1700000000110000000', '1700000000410000000']);
  assert.equal(JSON.stringify(payload).includes('synthetic-private'), false);
});

Deno.test('langfuse payload: a failed rerank is a WARNING with its outcome; no span without one', () => {
  const rerank = { startMs: INPUT.timing.startMs, attempts: [
    { provider: 'voyage', model: 'rerank-3', outcome: 'http_error' as const, httpStatus: 429, latencyMs: 5 },
    { provider: 'openrouter', model: 'mongodb/rerank-3', outcome: 'timeout' as const, latencyMs: 9 },
  ] };
  const spans = spansOf({ ...INPUT, timing: { startMs: INPUT.timing.startMs, rerank } });
  const warnings = spans.slice(1).map(span => Object.fromEntries(
    span.attributes.map(({ key, value }) => [key, value.stringValue])));
  assert.deepEqual(warnings.map(a => [a['langfuse.observation.level'], a['langfuse.observation.status_message']]),
    [['WARNING', 'http_error'], ['WARNING', 'timeout']]);
  assert.equal(spansOf(INPUT).some(span => span.name === 'rerank'), false);
});

Deno.test('langfuse payload: one rewrite generation per attempt, without text', () => {
  const model = 'openai/gpt-oss-120b';
  const limited = { provider: 'groq', model, outcome: 'http_error' as const, httpStatus: 429, latencyMs: 5 };
  const answered = { provider: 'openrouter', model, outcome: 'rewritten' as const, httpStatus: 200, latencyMs: 9,
    costUsd: 0.00002, promptTokens: 300, completionTokens: 20 };
  const start = INPUT.timing.startMs;
  const spansFor = (attempts: Array<typeof limited | typeof answered>) =>
    spansOf({ ...INPUT, timing: { ...INPUT.timing, rewrite: { startMs: start + 1, attempts } } })
      .filter(span => span.name === 'rewrite')
      .map(span => ({
        at: [span.startTimeUnixNano, span.endTimeUnixNano].map(nano => Number(BigInt(nano) / 1_000_000n) - start),
        own: Object.fromEntries(span.attributes.filter(a => a.key.startsWith('langfuse.observation.'))
          .map(a => [a.key.replace('langfuse.observation.', ''), a.value.stringValue])),
      }));

  assert.deepEqual(spansFor([limited, answered]), [
    { at: [1, 6], own: { type: 'generation', 'model.name': model, 'metadata.provider': 'groq',
      'metadata.outcome': 'http_error', 'metadata.http_status': '429' } },
    { at: [6, 15], own: { type: 'generation', 'model.name': model, usage_details: '{"input":300,"output":20}',
      cost_details: '{"total":0.00002}', 'metadata.provider': 'openrouter', 'metadata.outcome': 'rewritten',
      'metadata.http_status': '200' } },
  ]);
  const [unresolved] = spansFor([limited]);
  assert.deepEqual([unresolved.own.level, unresolved.own.status_message], ['WARNING', 'http_error']);
});

Deno.test('langfuse payload: stage, versions and best score are trace metadata', () => {
  const [root] = spansOf({ ...INPUT, stage: 'check', codeVersion: 'deploy_7', corpusVersion: '1f9b3995087b',
    topScore: 0.912 });
  const read = Object.fromEntries(root.attributes.map(({ key, value }) =>
    [key.replace('langfuse.trace.metadata.', ''), value.stringValue]));
  assert.deepEqual([read.stage, read.code_version, read.corpus_version, read.top_score],
    ['check', 'deploy_7', '1f9b3995087b', '0.912']);
});
