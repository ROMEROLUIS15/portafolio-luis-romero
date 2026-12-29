import assert from 'node:assert/strict';
import {
  cacheKey, GROQ_MODELS, GROQ_URL, OPENROUTER_MODELS, OPENROUTER_URL, RERANK_POOL, RERANK_URL,
} from './lib.ts';

const ORIGIN = 'https://portfolio.fixture.invalid';
const DATABASE = 'https://supabase.fixture.invalid';
const SOURCE = 'cronix-stats.json';
const GENERATION = '3468ac41-0e47-43f6-a842-d62b56440367';
const ENV: Record<string, string> = {
  SUPABASE_URL: DATABASE,
  SUPABASE_ANON_KEY: 'fixture-anon',
  SUPABASE_SERVICE_ROLE_KEY: 'fixture-service',
  GROQ_API_KEY: 'fixture-groq',
  OPENROUTER_API_KEY: 'fixture-openrouter',
  ALLOWED_ORIGINS: ORIGIN,
};

type Mode = 'warm' | 'cold' | 'mixed';
type Outcome = 'hit' | 'miss' | 'timeout-fallback' | 'rejected';
type Answer = { answer: string; sources: string[] };
type Audit = { session_token: string; outcome: string; response_time_ms: number; provider: string | null;
  model: string | null; cited_count: number | null };
type Handler = (request: Request) => Response | Promise<Response>;
type Telemetry = { event: string; outcome: string; cache?: string; provider?: string };
type Sample = { status: number; clientMs: number; serverMs?: number; outcome: Outcome };

function latencies(values: number[]) {
  if (!values.length) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const at = (p: number) => Number(sorted[Math.ceil(sorted.length * p) - 1].toFixed(3));
  return { p50: at(0.5), p95: at(0.95) };
}

function round(value: number) {
  return Number(value.toFixed(3));
}

async function settle<T>(promise: Promise<T>, label: string): Promise<T> {
  const deadline = Promise.withResolvers<T>();
  const timer = setTimeout(() => deadline.reject(new Error(`Missing fixture write: ${label}`)), 1000);
  try {
    return await Promise.race([promise, deadline.promise]);
  } finally {
    clearTimeout(timer);
  }
}

Deno.test('local load: staged Chat requests, spike, timeout fallback and recovery', async () => {
  const original = { serve: Deno.serve, env: Deno.env.get, fetch: globalThis.fetch, info: console.info };
  const cache = new Map<string, Answer>();
  const audits = new Map<string, PromiseWithResolvers<Audit>>();
  const writes = new Map<string, PromiseWithResolvers<void>>();
  const responses: Telemetry[] = [];
  const unexpected: string[] = [];
  const counts = { rateLimit: 0, cacheRead: 0, generationRead: 0, embedding: 0, retrieval: 0, closest: 0, rerank: 0, groq: 0, openrouter: 0, timeout: 0 };
  const warmMessage = 'What is the Cronix test count in the warm fixture?';
  const timeoutMessage = 'What is the Cronix test count in the timeout fixture?';
  const allowedIp = '192.0.2.10';
  const rejectedIp = '192.0.2.11';
  const answer = { answer: 'The fixture lists 42 Cronix tests.', sources: [SOURCE] };
  const warmKey = await cacheKey(warmMessage, 'en');
  const summaries: Record<string, unknown>[] = [];
  let handler: Handler | undefined;
  let nextQuestion = 0;

  Deno.serve = ((callback: Handler) => { handler = callback; }) as typeof Deno.serve;
  Deno.env.get = (name: string) => Object.hasOwn(ENV, name) ? ENV[name] : undefined;
  console.info = (line?: unknown, ...rest: unknown[]) => {
    if (typeof line === 'string' && line.startsWith('{"event":"chat_')) {
      responses.push(JSON.parse(line));
    } else original.info(line, ...rest);
  };

  globalThis.fetch = (async (input, init) => {
    const request = new Request(input, init);
    const url = new URL(request.url);
    const route = `${request.method} ${url.origin}${url.pathname}`;
    switch (route) {
      case `POST ${DATABASE}/rest/v1/rpc/check_rate_limit`: {
        counts.rateLimit++;
        const { p_ip } = await request.json();
        assert.ok(p_ip === allowedIp || p_ip === rejectedIp);
        return Response.json(p_ip === allowedIp ? { allowed: true } : { allowed: false, retry_after: 20 });
      }
      case `GET ${DATABASE}/rest/v1/chat_cache`: {
        counts.cacheRead++;
        const key = url.searchParams.get('cache_key')?.replace(/^eq\./, '') ?? '';
        const cached = cache.get(key);
        return Response.json(cached ? [cached] : []);
      }
      case `POST ${DATABASE}/rest/v1/chat_cache`: {
        const { cache_key: key, answer, sources, cronix_generation } = await request.json();
        assert.equal(cronix_generation, GENERATION);
        cache.set(key, { answer, sources });
        writes.get(key)?.resolve();
        return new Response(null, { status: 201 });
      }
      case `POST ${DATABASE}/rest/v1/rpc/get_cronix_cache_generation`:
        counts.generationRead++;
        return Response.json(GENERATION);
      case `POST ${DATABASE}/rest/v1/rpc/get_profile_metrics_cache_generation`:
        return Response.json(null);
      case `POST ${DATABASE}/rest/v1/rpc/current_corpus_version`:
        return Response.json('1f9b3995087b');
      case `POST ${DATABASE}/rest/v1/chat_logs`: {
        const row: Audit = await request.json();
        audits.get(row.session_token)?.resolve(row);
        return new Response(null, { status: 201 });
      }
      case `POST ${DATABASE}/functions/v1/embed`:
        counts.embedding++;
        return Response.json({ embedding: [1, ...Array<number>(383).fill(0)] });
      case `POST ${DATABASE}/rest/v1/rpc/match_documents_hybrid`:
        counts.retrieval++;
        assert.equal((await request.json()).match_count, RERANK_POOL);
        return Response.json([1, 2].map(id => ({ id, content: answer.answer, source: SOURCE, lang: 'en', similarity: 0.99 })));
      case `POST ${DATABASE}/rest/v1/rpc/match_documents`:
        counts.closest++;
        return Response.json([]);
      case `POST ${RERANK_URL}`:
        counts.rerank++;
        return Response.json({ results: [{ index: 0, relevance_score: 0.9 }, { index: 1, relevance_score: 0.8 }] });
      case `POST ${GROQ_URL}`:
      case `POST ${OPENROUTER_URL}`: {
        const { messages, model } = await request.json();
        const message = messages.at(-1)?.content;
        if (route === `POST ${GROQ_URL}`) {
          counts.groq++;
          assert.equal(model, GROQ_MODELS[0]);
          if (message === timeoutMessage) {
            counts.timeout++;
            throw new DOMException('Synthetic provider timeout', 'TimeoutError');
          }
        } else {
          counts.openrouter++;
          assert.equal(message, timeoutMessage);
          assert.equal(model, OPENROUTER_MODELS[0]);
        }
        return Response.json({ choices: [{ message: { content: JSON.stringify({
          status: 'answered', answer: answer.answer, sourceIds: ['chunk-1'],
        }) } }] });
      }
      default:
        unexpected.push(route);
        throw new Error(`Unexpected fixture request: ${route}`);
    }
  }) as typeof fetch;

  try {
    await import('./index.ts');
    assert.ok(handler, 'The actual Chat handler did not register');
    const runHandler = handler;
    function freshQuestion() {
      return `What is the Cronix test count in fixture ${++nextQuestion}?`;
    }

    async function ask(outcome: Outcome, question = freshQuestion()): Promise<Sample> {
      const token = crypto.randomUUID();
      const audited = Promise.withResolvers<Audit>();
      const willWrite = outcome === 'miss' || outcome === 'timeout-fallback';
      const key = willWrite ? await cacheKey(question, 'en') : null;
      const written = Promise.withResolvers<void>();
      if (outcome !== 'rejected') audits.set(token, audited);
      if (key) writes.set(key, written);
      try {
        const request = new Request(`${ORIGIN}/functions/v1/chat`, {
          method: 'POST',
          headers: { origin: ORIGIN, 'content-type': 'application/json', 'x-session-token': token,
            'x-real-ip': outcome === 'rejected' ? rejectedIp : allowedIp },
          body: JSON.stringify({ message: question, lang: 'en' }),
        });
        const start = performance.now();
        const response = await runHandler(request);
        const body: unknown = await response.json();
        const clientMs = performance.now() - start;
        if (outcome === 'rejected') {
          assert.equal(response.status, 429, JSON.stringify(body));
          assert.deepEqual(body, { error: 'rate_limit_exceeded', retry_after: 20 });
          return { status: response.status, clientMs, outcome };
        }
        assert.equal(response.status, 200, JSON.stringify(body));
        assert.deepEqual(body, answer, question);
        const audit = await settle(audited.promise, 'chat audit');
        const hit = outcome === 'hit';
        const fallback = outcome === 'timeout-fallback';
        assert.equal(audit.outcome, hit ? 'cache_hit' : 'answered', question);
        assert.equal(audit.cited_count, hit ? null : 1);
        assert.equal(audit.provider, hit ? null : fallback ? 'openrouter' : 'groq');
        assert.equal(audit.model, hit ? null : fallback ? OPENROUTER_MODELS[0] : GROQ_MODELS[0]);
        assert.ok(Number.isFinite(audit.response_time_ms) && audit.response_time_ms >= 0);
        if (key) await settle(written.promise, 'cache');
        return { status: response.status, clientMs, serverMs: audit.response_time_ms, outcome };
      } finally {
        audits.delete(token);
        if (key) writes.delete(key);
      }
    }

    async function stage(name: string, concurrency: number, batches: Array<Array<() => Promise<Sample>>>) {
      const before = { ...counts };
      const eventStart = responses.length;
      let active = 0;
      let peak = 0;
      const samples: Sample[] = [];
      const start = performance.now();
      for (const batch of batches) {
        assert.equal(batch.length, concurrency);
        const settled = await Promise.allSettled(batch.map(async request => {
          peak = Math.max(peak, ++active);
          try { return await request(); } finally { active--; }
        }));
        // Drain the whole batch before surfacing an error and restoring globals.
        samples.push(...settled.map(result => {
          if (result.status === 'rejected') throw result.reason;
          return result.value;
        }));
      }
      const elapsed = performance.now() - start;
      const hits = samples.filter(sample => sample.outcome === 'hit').length;
      const misses = samples.filter(sample => sample.outcome === 'miss' || sample.outcome === 'timeout-fallback').length;
      const fallback = samples.filter(sample => sample.outcome === 'timeout-fallback').length;
      const measured = Object.fromEntries(Object.entries(counts).map(([key, value]) =>
        [key, value - before[key as keyof typeof counts]]));
      assert.equal(peak, concurrency, name);
      assert.deepEqual(measured, { rateLimit: samples.length, cacheRead: hits + misses, generationRead: misses, embedding: misses,
        retrieval: misses, closest: 0, rerank: misses, groq: misses, openrouter: fallback, timeout: fallback }, name);
      const events = responses.slice(eventStart);
      const eventsFor = (event: string, outcome: string, cache?: string) =>
        events.filter(row => row.event === event && row.outcome === outcome && row.cache === cache).length;
      assert.equal(eventsFor('chat_response', 'cache_hit', 'hit'), hits, name);
      assert.equal(eventsFor('chat_response', 'answered', 'miss'), misses, name);
      assert.equal(events.filter(event => event.event === 'chat_response').length, hits + misses);
      assert.equal(eventsFor('chat_model_attempt', 'provider_error'), fallback, name);
      assert.equal(eventsFor('chat_model_attempt', 'answered'), misses, name);
      summaries.push({
        name, concurrency, batches: batches.length, requests: samples.length, measuredPeak: peak,
        elapsedMs: round(elapsed), requestsPerSecond: round(samples.length * 1000 / elapsed),
        clientMs: latencies(samples.map(sample => sample.clientMs)),
        serverMs: latencies(samples.flatMap(sample => sample.serverMs ?? [])),
        hits, misses, hitRate: hits + misses > 0 ? round(hits / (hits + misses)) : null,
        http429: samples.filter(sample => sample.status === 429).length,
        http5xx: samples.filter(sample => sample.status >= 500).length,
        injectedTimeouts: measured.timeout, dependencies: measured,
      });
    }

    await ask('miss', warmMessage);
    assert.deepEqual(cache.get(warmKey), answer);
    function ramp(mode: Mode, width: number, rounds: number) {
      return Array.from({ length: rounds }, (_, roundIndex) => Array.from({ length: width }, (_, slot) => {
        const warm = mode === 'warm' || (mode === 'mixed' && (roundIndex * width + slot) % 2 === 0);
        return warm ? () => ask('hit', warmMessage) : () => ask('miss');
      }));
    }

    for (const width of [1, 5, 10]) {
      for (const mode of ['warm', 'cold', 'mixed'] as const) {
        await stage(`${mode}-${width}`, width, ramp(mode, width, 3));
      }
    }
    await stage('mixed-spike-20', 20, ramp('mixed', 20, 1));
    await stage('post-spike-baseline-1', 1, ramp('mixed', 1, 3));
    await stage('injected-timeout-with-fallback', 1, [[() => ask('timeout-fallback', timeoutMessage)]]);
    await stage('post-timeout-primary-recovery', 1, [[() => ask('miss')]]);
    await stage('stubbed-rate-limit-denial', 1, [[() => ask('rejected')]]);
    assert.deepEqual(unexpected, []);
    original.info(JSON.stringify({
      scope: 'local in-process handler; synthetic dependencies, not hosting capacity',
      externalProviderCostUsd: 0,
      reingestOverlap: 'not tested; requires an isolated database and end-to-end synchronization',
      stages: summaries,
    }));
  } finally {
    Deno.serve = original.serve;
    Deno.env.get = original.env;
    globalThis.fetch = original.fetch;
    console.info = original.info;
  }
});

// A second module instance (the query string) boots index.ts with its own provider chain.
Deno.test('local load: a saturated Groq 120b is answered by OpenRouter', async () => {
  const original = { serve: Deno.serve, env: Deno.env.get, fetch: globalThis.fetch, info: console.info };
  const answer = { answer: 'The fixture lists 42 Cronix tests.', sources: [SOURCE] };
  const audit = Promise.withResolvers<Audit>();
  const written = Promise.withResolvers<void>();
  const attempts: Telemetry[] = [];
  const models: string[] = [];
  let reranked = 0;
  let handler: Handler | undefined;

  Deno.serve = ((callback: Handler) => { handler = callback; }) as typeof Deno.serve;
  Deno.env.get = (name: string) => ENV[name];
  console.info = (line?: unknown) => {
    const event: Telemetry = JSON.parse(String(line));
    if (event.event === 'chat_model_attempt') attempts.push(event);
  };
  globalThis.fetch = (async (input, init) => {
    const request = new Request(input, init);
    const path = new URL(request.url).pathname;
    if (request.url === GROQ_URL || request.url === 'https://openrouter.ai/api/v1/chat/completions') {
      models.push((await request.json()).model);
      if (request.url === GROQ_URL) return new Response(null, { status: 429 });
      return Response.json({ choices: [{ message: { content: JSON.stringify({
        status: 'answered', answer: answer.answer, sourceIds: ['chunk-1'],
      }) } }] });
    }
    if (path.endsWith('/check_rate_limit')) return Response.json({ allowed: true });
    if (path.endsWith('/get_cronix_cache_generation')) return Response.json(GENERATION);
    if (path.endsWith('/get_profile_metrics_cache_generation')) return Response.json(null);
    if (path.endsWith('/embed')) return Response.json({ embedding: [1, ...Array<number>(383).fill(0)] });
    if (path.endsWith('/match_documents_hybrid')) {
      assert.equal((await request.json()).match_count, RERANK_POOL);
      return Response.json([1, 2].map(id => ({ id, content: answer.answer, source: SOURCE, lang: 'en', similarity: 0.99 })));
    }
    if (request.url === RERANK_URL) {
      reranked++;
      return Response.json({ results: [{ index: 0, relevance_score: 0.9 }, { index: 1, relevance_score: 0.8 }] });
    }
    if (path.endsWith('/chat_cache')) {
      if (request.method === 'GET') return Response.json([]);
      written.resolve();
      return new Response(null, { status: 201 });
    }
    if (path.endsWith('/chat_logs')) {
      audit.resolve(await request.json());
      return new Response(null, { status: 201 });
    }
    throw new Error(`Unexpected fixture request: ${request.method} ${path}`);
  }) as typeof fetch;

  try {
    await import('./index.ts?openrouter');
    assert.ok(handler, 'The actual Chat handler did not register');
    const response = await handler(new Request(`${ORIGIN}/functions/v1/chat`, {
      method: 'POST',
      headers: { origin: ORIGIN, 'content-type': 'application/json', 'x-session-token': crypto.randomUUID() },
      body: JSON.stringify({ message: 'How many Cronix tests are there while saturated?', lang: 'en' }),
    }));
    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), answer);
    const row = await settle(audit.promise, 'chat audit');
    await settle(written.promise, 'cache');
    assert.deepEqual([row.outcome, row.provider, row.model, row.cited_count],
      ['answered', 'openrouter', 'openai/gpt-oss-120b', 1]);
    assert.deepEqual(models, [GROQ_MODELS[0], 'openai/gpt-oss-120b']);
    assert.equal(reranked, 1);
    assert.deepEqual(attempts.map(event => [event.provider, event.outcome]),
      [['groq', 'rate_limited'], ['openrouter', 'answered']]);
  } finally {
    Deno.serve = original.serve;
    Deno.env.get = original.env;
    globalThis.fetch = original.fetch;
    console.info = original.info;
  }
});
