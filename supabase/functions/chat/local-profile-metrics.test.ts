import assert from 'node:assert/strict';
import { PROFILE_METRIC_LABELS } from '../../../assets/js/profile-metrics-data.mjs';
import fixture from '../../../tests/fixtures/profile-metrics-consumers.json' with { type: 'json' };
import { profileMetricsDocuments } from '../../../scripts/profile-metrics-content.mjs';
import { GROQ_URL } from './lib.ts';

const PORTFOLIO_ORIGIN = 'https://portfolio.fixture.invalid';
const SUPABASE_ORIGIN = 'https://supabase.fixture.invalid';
const SOURCE = 'profile-metrics.json';
const PROFILE_GENERATION = 'fc0885d9-00ce-4f89-8fec-6e2f01c8fa96';
const LANGUAGES = ['en', 'es'] as const;
const QUESTIONS = {
  en: 'What were the measured Cronix and local portfolio test results?',
  es: '¿Cuáles fueron los resultados medidos de Cronix y del portafolio local?',
};
const ENV: Record<string, string> = {
  SUPABASE_URL: SUPABASE_ORIGIN,
  SUPABASE_ANON_KEY: 'fixture-anon-key',
  SUPABASE_SERVICE_ROLE_KEY: 'fixture-service-key',
  GROQ_API_KEY: 'fixture-provider-key',
  ALLOWED_ORIGINS: PORTFOLIO_ORIGIN,
};

Deno.test('profile metrics documents preserve scoped and dated evidence in both languages', () => {
  const input = { ...fixture, metrics: fixture.metrics.map(metric => ({ ...metric, raw: 'discard-this-field' })) };
  for (const lang of LANGUAGES) {
    const docs = profileMetricsDocuments(input, lang);
    assert.equal(docs.length, fixture.metrics.length);
    for (const metric of fixture.metrics) {
      const doc = docs.find(candidate => candidate.content.includes(metric.evidenceId));
      assert.ok(doc, metric.key);
      assert.equal(doc.source, SOURCE);
      assert.equal(doc.lang, lang);
      const label = Object.entries(PROFILE_METRIC_LABELS[lang]).find(([key]) => key === metric.key)?.[1];
      assert.ok(label);
      assert.ok(doc.content.startsWith(`${label}: ${metric.value}.`));
      assert.ok(doc.content.includes(metric.environment));
      assert.ok(doc.content.includes(metric.measuredAt));
      assert.ok(doc.content.includes(metric.revision));
      assert.equal(doc.content.includes('discard-this-field'), false);
      if (metric.status === 'stale') {
        assert.match(doc.content, lang === 'en' ? /stale/i : /desactualizad[ao]/i);
      }
    }
  }
});

Deno.test('profile metrics documents reject invalid input and emit nothing for the empty artifact', () => {
  assert.deepEqual(profileMetricsDocuments({ version: 'v1', publishedAt: null, metrics: [] }, 'en'), []);
  assert.throws(() => profileMetricsDocuments({ ...fixture, version: 'v0' }, 'en'));
  assert.throws(() => profileMetricsDocuments(fixture, 'fr'));
});

Deno.test('offline Chat handler passes profile metrics evidence to the provider and cites the snapshot', async () => {
  type Handler = (request: Request) => Response | Promise<Response>;
  let handler: Handler | undefined;
  let lang: typeof LANGUAGES[number] = 'en';
  let requestLogged = Promise.withResolvers<void>();
  let providerCalls = 0;
  let generationResult: 'current' | 'missing' | 'unavailable' | 'stalled' = 'current';
  let stalledLookupAborted = false;
  const nativeTimeout = AbortSignal.timeout;
  const configuredTimeouts = new WeakMap<AbortSignal, number>();
  const profileLookupTimeouts: (number | undefined)[] = [];
  const readsBeforeRetrieval: boolean[] = [];
  let generationRead = false;
  const cacheWrites: Record<string, unknown>[] = [];
  const unexpectedRoutes: string[] = [];
  const restore = { serve: Deno.serve, getEnv: Deno.env.get, fetch: globalThis.fetch };
  Deno.serve = ((callback: Handler) => { handler = callback; }) as typeof Deno.serve;
  Deno.env.get = (name: string) => ENV[name];

  globalThis.fetch = (async (input, init) => {
    const request = new Request(input, init);
    const url = new URL(request.url);
    const route = `${request.method} ${url.origin}${url.pathname}`;
    switch (route) {
      case `POST ${SUPABASE_ORIGIN}/rest/v1/rpc/check_rate_limit`:
        return Response.json({ allowed: true });
      case `GET ${SUPABASE_ORIGIN}/rest/v1/chat_cache`:
        return Response.json([]);
      case `POST ${SUPABASE_ORIGIN}/rest/v1/chat_cache`:
        cacheWrites.push(await request.json());
        return new Response(null, { status: 201 });
      case `POST ${SUPABASE_ORIGIN}/rest/v1/chat_logs`:
        requestLogged.resolve();
        return new Response(null, { status: 201 });
      case `POST ${SUPABASE_ORIGIN}/rest/v1/rpc/get_cronix_cache_generation`:
        return Response.json('3468ac41-0e47-43f6-a842-d62b56440367');
      case `POST ${SUPABASE_ORIGIN}/rest/v1/rpc/get_profile_metrics_cache_generation`:
        generationRead = true;
        profileLookupTimeouts.push(init?.signal ? configuredTimeouts.get(init.signal) : undefined);
        if (generationResult === 'stalled') {
          // A missing signal must fail the assertion below without hanging the test.
          if (!init?.signal) return Response.json(null);
          return await new Promise<Response>((_, reject) => {
            const watchdog = setTimeout(() => reject(new Error('Missing profile RPC abort')), 1500);
            const abort = () => {
              clearTimeout(watchdog);
              stalledLookupAborted = true;
              reject(request.signal.reason);
            };
            if (request.signal.aborted) abort();
            else request.signal.addEventListener('abort', abort, { once: true });
          });
        }
        return generationResult === 'unavailable'
          ? Response.json({ code: 'PGRST202' }, { status: 404 })
          : Response.json(generationResult === 'current' ? PROFILE_GENERATION : null);
      case `POST ${SUPABASE_ORIGIN}/functions/v1/embed`:
        return Response.json({ embedding: [1, ...Array<number>(383).fill(0)] });
      case `POST ${SUPABASE_ORIGIN}/rest/v1/rpc/match_documents_hybrid`: {
        readsBeforeRetrieval.push(generationRead);
        const { query_text, query_lang, match_count } = await request.json();
        assert.equal(match_count, 6);
        assert.equal(query_lang, lang);
        assert.equal(query_text, QUESTIONS[lang]);
        const docs = profileMetricsDocuments(fixture, query_lang);
        return Response.json(docs.map((doc, index) => ({ ...doc, id: index + 1, similarity: 0.99 })));
      }
      case `POST ${GROQ_URL}`: {
        providerCalls++;
        const { messages } = await request.json();
        assert.equal(messages.at(-1)?.content, QUESTIONS[lang]);
        const system = messages.find((message: { role: string }) => message.role === 'system').content;
        const rows = profileMetricsDocuments(fixture, lang);
        for (const [index, row] of rows.entries()) {
          assert.ok(system.includes(`(chunk-${index + 1} | ${SOURCE})\n${row.content}`));
        }
        // Echo the exact context actually delivered; this is not a real model evaluation.
        const excerpts = rows.map((_, index) => {
          const marker = `(chunk-${index + 1} | ${SOURCE})\n`;
          return system.slice(system.indexOf(marker) + marker.length).split('\n\n', 1)[0];
        });
        return Response.json({ choices: [{ message: { content: JSON.stringify({
          status: 'answered',
          answer: excerpts.join(' / '),
          sourceIds: rows.map((_, index) => `chunk-${index + 1}`),
        }) } }] });
      }
      default:
        unexpectedRoutes.push(route);
        throw new Error('Unexpected request in network-disabled fixture');
    }
  }) as typeof fetch;

  try {
    AbortSignal.timeout = (ms) => {
      const signal = nativeTimeout.call(AbortSignal, ms);
      configuredTimeouts.set(signal, ms);
      return signal;
    };
    await import('./index.ts');
    assert.ok(handler);
    const cases = [
      { language: 'en', generation: 'current' },
      { language: 'es', generation: 'current' },
      { language: 'en', generation: 'missing' },
      { language: 'es', generation: 'unavailable' },
      { language: 'en', generation: 'stalled' },
    ] as const;
    for (const { language, generation } of cases) {
      lang = language;
      generationResult = generation;
      generationRead = false;
      requestLogged = Promise.withResolvers<void>();
      const response: Response = await handler(new Request(`${PORTFOLIO_ORIGIN}/functions/v1/chat`, {
        method: 'POST',
        headers: {
          origin: PORTFOLIO_ORIGIN, 'content-type': 'application/json', 'x-session-token': crypto.randomUUID(),
        },
        body: JSON.stringify({ message: QUESTIONS[lang], lang }),
      }));
      assert.equal(response.status, 200);
      const { answer, sources } = await response.json();
      assert.deepEqual(sources, [SOURCE]);
      for (const metric of fixture.metrics) {
        assert.match(answer, new RegExp(`:\\s*${metric.value}\\b`));
        assert.ok(answer.includes(metric.measuredAt));
        assert.ok(answer.includes(metric.evidenceId));
      }
      await requestLogged.promise;
    }
    assert.equal(providerCalls, cases.length);
    assert.deepEqual(profileLookupTimeouts, cases.map(() => 300), 'Every profile generation request uses a 300 ms timeout');
    assert.equal(stalledLookupAborted, true, 'A stalled profile generation lookup is aborted');
    assert.deepEqual(readsBeforeRetrieval, cases.map(() => true), 'Read the profile generation before retrieval');
    assert.deepEqual(cacheWrites.map(row => ({
      lang: row.lang, sources: row.sources, profile: row.profile_metrics_generation, cronix: row.cronix_generation,
    })), LANGUAGES.map(lang => ({
      lang, sources: [SOURCE], profile: PROFILE_GENERATION, cronix: undefined,
    })), 'Only current-generation profile answers are cached');
    assert.deepEqual(unexpectedRoutes, []);
  } finally {
    AbortSignal.timeout = nativeTimeout;
    Deno.serve = restore.serve;
    Deno.env.get = restore.getEnv;
    globalThis.fetch = restore.fetch;
  }
});
