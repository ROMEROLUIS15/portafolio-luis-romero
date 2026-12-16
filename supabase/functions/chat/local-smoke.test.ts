import assert from 'node:assert/strict';
import { FALLBACK, GROQ_URL } from './lib.ts';

const PORTFOLIO_ORIGIN = 'https://portfolio.fixture.invalid';
const SUPABASE_ORIGIN = 'https://supabase.fixture.invalid';
const ENV_FIXTURE: Record<string, string> = {
  SUPABASE_URL: SUPABASE_ORIGIN,
  SUPABASE_ANON_KEY: 'synthetic-anon-key',
  SUPABASE_SERVICE_ROLE_KEY: 'synthetic-service-key',
  GROQ_API_KEY: 'synthetic-groq-key',
  ALLOWED_ORIGINS: PORTFOLIO_ORIGIN,
};

const FIXTURES = [
  { message: 'How many tests does Cronix have?', lang: 'en', source: 'cronix-stats.json',
    answer: 'Cronix has 42 tests in this fixture.' },
  { message: 'What is the professional profile?', lang: 'en', source: 'profile-overview',
    answer: 'The fixture describes a software engineer.' },
  { message: '¿Cuál es el perfil profesional?', lang: 'es', source: 'profile-overview',
    answer: 'El perfil de prueba describe a un ingeniero de software.' },
  { message: '¿Cuál es la receta de pasta carbonara?', lang: 'es', source: null,
    answer: FALLBACK.es },
] as const;

type Fixture = typeof FIXTURES[number];
type Answer = { answer: string; sources: string[] };
type Telemetry = { event: string; outcome: string; cache?: 'hit' | 'miss'; elapsedMs?: number;
  provider?: string; model?: string };
type Handler = (request: Request) => Response | Promise<Response>;
type Sample = { status: number; clientMs: number; serverMs: number; cache: 'hit' | 'miss'; answer: Answer;
  provider: string | null; model: string | null };

function percentile(values: number[], p: number): number {
  const sorted = [...values].sort((a, b) => a - b);
  return Number(sorted[Math.ceil(p * sorted.length) - 1].toFixed(3));
}

function summary(samples: Sample[]) {
  return {
    samples: samples.length,
    clientMs: { p50: percentile(samples.map(s => s.clientMs), 0.5),
      p95: percentile(samples.map(s => s.clientMs), 0.95) },
    serverMs: { p50: percentile(samples.map(s => s.serverMs), 0.5),
      p95: percentile(samples.map(s => s.serverMs), 0.95) },
    providers: [...new Set(samples.map(s => s.provider).filter(Boolean))],
    models: [...new Set(samples.map(s => s.model).filter(Boolean))],
    sources: [...new Set(samples.flatMap(s => s.answer.sources))],
  };
}

Deno.test('local smoke: bilingual entry points mount the widget script (static HTML only)', async () => {
  for (const [path, lang] of [['index.html', 'en'], ['spanish/index.html', 'es']]) {
    const html = await Deno.readTextFile(new URL(`../../../${path}`, import.meta.url));
    assert.match(html, new RegExp(`<html\\s+lang="${lang}"`));
    assert.match(html, /<script src="(?:\.\.\/)?assets\/js\/chat-widget\.js" defer><\/script>/);
  }
});

Deno.test('local smoke and serial baseline through the actual Chat Edge handler', async () => {
  const cache = new Map<string, Answer>();
  const events: Telemetry[] = [];
  const rejectedRequests: string[] = [];
  const calls = { cachedReads: 0, embeddings: 0, retrieval: 0, models: 0 };
  const rateLimits: string[] = [];
  const logged = new Map<string, PromiseWithResolvers<void>>();
  let fixture: Fixture = FIXTURES[0];
  let activeMessage: string = fixture.message;
  let handler: Handler | undefined;

  const restore = { serve: Deno.serve, getEnv: Deno.env.get, fetch: globalThis.fetch, info: console.info };
  Deno.serve = ((callback: Handler) => { handler = callback; }) as typeof Deno.serve;
  Deno.env.get = (name: string) => ENV_FIXTURE[name];
  console.info = (line?: unknown, ...rest: unknown[]) => {
    if (typeof line === 'string' && line.startsWith('{"event":"chat_')) {
      events.push(JSON.parse(line));
    } else restore.info(line, ...rest);
  };

  globalThis.fetch = (async (input, init) => {
    const request = new Request(input, init);
    const url = new URL(request.url);
    const route = `${request.method} ${url.origin}${url.pathname}`;
    switch (route) {
      case `POST ${SUPABASE_ORIGIN}/rest/v1/rpc/check_rate_limit`:
        rateLimits.push(route);
        return Response.json({ allowed: true });
      case `GET ${SUPABASE_ORIGIN}/rest/v1/chat_cache`: {
        calls.cachedReads++;
        const key = url.searchParams.get('cache_key')?.replace(/^eq\./, '');
        const answer = key && cache.get(key);
        return Response.json(answer ? [answer] : []);
      }
      case `POST ${SUPABASE_ORIGIN}/rest/v1/chat_cache`: {
        const { cache_key, answer, sources } = await request.json();
        cache.set(cache_key, { answer, sources });
        return new Response(null, { status: 201 });
      }
      case `POST ${SUPABASE_ORIGIN}/rest/v1/chat_logs`: {
        const { session_token } = await request.json();
        logged.get(session_token)?.resolve();
        return new Response(null, { status: 201 });
      }
      case `POST ${SUPABASE_ORIGIN}/functions/v1/embed`:
        calls.embeddings++;
        return Response.json({ embedding: [1, ...Array<number>(383).fill(0)] });
      case `POST ${SUPABASE_ORIGIN}/rest/v1/rpc/match_documents_hybrid`: {
        calls.retrieval++;
        const { query_text, query_lang } = await request.json();
        assert.equal(query_text, activeMessage);
        assert.equal(query_lang, fixture.lang);
        return Response.json(fixture.source ? [{
          id: 1, content: fixture.answer, source: fixture.source, lang: fixture.lang, similarity: 0.99,
        }] : []);
      }
      case `POST ${GROQ_URL}`: {
        calls.models++;
        const { messages } = await request.json();
        assert.equal(messages.at(-1)?.content, activeMessage);
        assert.ok(fixture.source);
        return Response.json({ choices: [{ message: { content: JSON.stringify({
          status: 'answered', answer: fixture.answer, sourceIds: ['chunk-1'],
        }) } }] });
      }
      default:
        rejectedRequests.push(route);
        throw new Error(`Unexpected fixture request: ${route}`);
    }
  }) as typeof fetch;

  try {
    await import('./index.ts');
    assert.ok(handler, 'The real Chat Edge handler must register with Deno.serve');
    async function ask(caseFixture: Fixture, expectedCache: 'hit' | 'miss', message: string = caseFixture.message): Promise<Sample> {
      fixture = caseFixture;
      activeMessage = message;
      const startEvent = events.length;
      const before = { ...calls };
      const token = crypto.randomUUID();
      const completed = Promise.withResolvers<void>();
      logged.set(token, completed);
      const req = new Request(`${PORTFOLIO_ORIGIN}/functions/v1/chat`, {
        method: 'POST',
        headers: { origin: PORTFOLIO_ORIGIN, 'content-type': 'application/json', 'x-session-token': token },
        body: JSON.stringify({ message, lang: caseFixture.lang }),
      });
      const start = performance.now();
      const response = await handler!(req);
      const answer: Answer = await response.json();
      const clientMs = performance.now() - start;
      assert.equal(response.status, 200, JSON.stringify(answer));
      assert.equal(response.headers.get('access-control-allow-origin'), PORTFOLIO_ORIGIN);
      assert.deepEqual(answer, { answer: caseFixture.answer, sources: caseFixture.source ? [caseFixture.source] : [] });

      const responseEvent = events.slice(startEvent).find(e => e.event === 'chat_response');
      assert.ok(responseEvent && typeof responseEvent.elapsedMs === 'number');
      assert.equal(responseEvent.cache, expectedCache);
      assert.equal(responseEvent.outcome, expectedCache === 'hit' ? 'cache_hit' : caseFixture.source ? 'answered' : 'no_evidence');
      const modelEvent = events.slice(startEvent).find(e => e.event === 'chat_model_attempt');
      const expectedCold = expectedCache === 'miss' ? 1 : 0;
      const expectedModel = caseFixture.source ? expectedCold : 0;
      assert.equal(calls.cachedReads - before.cachedReads, 1);
      assert.equal(calls.embeddings - before.embeddings, expectedCold);
      assert.equal(calls.retrieval - before.retrieval, expectedCold);
      assert.equal(calls.models - before.models, expectedModel);
      if (expectedModel) {
        assert.equal(modelEvent?.provider, 'groq');
        assert.ok(modelEvent.model);
      } else assert.equal(modelEvent, undefined);

      // Wait for the real handler's fire-and-forget audit log before restoring globals.
      const timer = setTimeout(() => completed.reject(new Error('Missing chat audit write')), 1000);
      try { await completed.promise; } finally { clearTimeout(timer); logged.delete(token); }
      return { status: response.status, clientMs, serverMs: responseEvent.elapsedMs, cache: expectedCache, answer,
        provider: modelEvent?.provider ?? null, model: modelEvent?.model ?? null };
    }

    const cronix = FIXTURES[0];
    const smoke = [
      { scenario: 'cronix', ...await ask(cronix, 'miss') },
      { scenario: 'profile-en', ...await ask(FIXTURES[1], 'miss') },
      { scenario: 'profile-es', ...await ask(FIXTURES[2], 'miss') },
      { scenario: 'repeat-cronix', ...await ask(cronix, 'hit') },
      { scenario: 'off-topic', ...await ask(FIXTURES[3], 'miss') },
    ];
    const uncached: Sample[] = [];
    const warm: Sample[] = [];
    for (let i = 1; i <= 20; i++) {
      const message = `${cronix.message} Sample ${i}`;
      uncached.push(await ask(cronix, 'miss', message));
      warm.push(await ask(cronix, 'hit', message));
    }
    assert.deepEqual(rejectedRequests, []);
    assert.equal(rateLimits.length, 45);
    assert.equal(cache.size, 23, 'Off-topic abstention must not enter the cache');
    restore.info(JSON.stringify({
      scope: 'local in-process handler with synthetic dependencies; not production latency',
      externalProviderCostUsd: 0,
      smoke,
      uncached: summary(uncached),
      warm: summary(warm),
    }));
  } finally {
    Deno.serve = restore.serve;
    Deno.env.get = restore.getEnv;
    globalThis.fetch = restore.fetch;
    console.info = restore.info;
  }
});
