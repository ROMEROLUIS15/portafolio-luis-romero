import assert from 'node:assert/strict';
import { BUSY_MESSAGE, cacheKey, FALLBACK, GROQ_URL, OPENROUTER_URL, RERANK_URL, sha256hex,
  VOYAGE_RERANK_URL } from './lib.ts';
import { documentFingerprint } from './retrieval-trace.ts';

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

type Fixture = { message: string; lang: 'en' | 'es'; source: string | null; answer: string };
const GEN_BEFORE = '3468ac41-0e47-43f6-a842-d62b56440367';
const GEN_AFTER = '6ba46004-9a50-424f-bac7-3ece94be5aff';
type Answer = { answer: string; sources: string[]; created_at?: string };
type Telemetry = { event: string; outcome: string; step?: string; cache?: 'hit' | 'miss'; elapsedMs?: number;
  provider?: string; model?: string; diagnosticId?: string; httpStatus?: number;
  retryAfterClass?: string; retryAfterRange?: string; retryDecision?: string; retryAfterSeconds?: number };
type Handler = (request: Request) => Response | Promise<Response>;
type Sample = { status: number; clientMs: number; serverMs: number; cache: 'hit' | 'miss'; answer: Answer;
  provider: string | null; model: string | null };

const completion = (value: unknown) => Response.json({ choices: [{ message: { content: JSON.stringify(value) } }] });
type ModelBody = { messages: Array<{ content: string }>; response_format?: { json_schema?: { name?: string } } };
const isCheck = (body: ModelBody) => body.response_format?.json_schema?.name === 'claim_check';
const isGrade = (body: ModelBody) => body.response_format?.json_schema?.name === 'source_grades';
/** A grade that cites every sentence of every source (or none). */
const graded = ({ messages: [system] }: ModelBody, answers = true) => completion({ asks: 'Fixture', asksJudgement: false, aboutThisChat: false,
  ...Object.fromEntries(system.content.split('\nSOURCES\n')[1].split(/\n\n(?=SOURCE s\d+\n)/)
    .map((block, i) => [`s${i + 1}`, { closest: '',
      evidence: answers ? [...block.matchAll(/^\[(\d+)\] /gm)].map(([, number]) => Number(number)) : [] }])) });
/** A check that finds nothing to correct: every statement, supported by the whole first source. */
const checked = ({ messages: [system, user] }: ModelBody) => {
  const quote = system.content.split('\nSOURCES\n[1]\n')[1].split('\n\n---\n\n')[0];
  return completion({ results: [...user.content.matchAll(/^STATEMENT /gm)].map((_, statement) => ({
    statement, quotes: [{ source: 1, quote, owner: 'Luis' }], about: 'Luis', kind: 'claim', helps: true,
    added: '', text: '', comparedWith: '',
  })) });
};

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

Deno.test('local smoke and serial baseline through the actual Chat Edge handler', async (t) => {
  const cache = new Map<string, Answer>();
  const events: Telemetry[] = [];
  const rejectedRequests: string[] = [];
  const calls = { cachedReads: 0, embeddings: 0, retrieval: 0, grades: 0, models: 0, checks: 0, generationReads: 0,
    cronixWrites: 0 };
  let checkFails = false;
  let cronixGeneration = GEN_BEFORE;
  let getterUnavailable = false;
  let pausedModel: { started: PromiseWithResolvers<void>; resume: PromiseWithResolvers<void>;
    attemptedGeneration: PromiseWithResolvers<string | undefined> } | undefined;
  const rateLimits: string[] = [];
  const logged = new Map<string, PromiseWithResolvers<void>>();
  let fixture: Fixture = FIXTURES[0];
  let activeMessage: string = fixture.message;
  let retrievalLanguage: unknown;
  let systemPrompt: string | undefined;
  let handler: Handler | undefined;
  let providerErrors: Array<{ status?: number; wait?: string }> = [];
  let noSourceAnswers = false;
  let gradeFails = false;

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
        const { cache_key, answer, sources, cronix_generation, created_at } = await request.json();
        if (sources.includes('cronix-stats.json')) {
          calls.cronixWrites++;
          pausedModel?.attemptedGeneration.resolve(cronix_generation);
          if (cronix_generation !== cronixGeneration) return new Response(null, { status: 201 });
        } else assert.equal(cronix_generation, undefined);
        cache.set(cache_key, { answer, sources, created_at });
        return new Response(null, { status: 201 });
      }
      case `POST ${SUPABASE_ORIGIN}/rest/v1/rpc/get_cronix_cache_generation`:
        calls.generationReads++;
        return getterUnavailable ? Response.json({ code: 'PGRST202' }, { status: 404 }) : Response.json(cronixGeneration);
      case `POST ${SUPABASE_ORIGIN}/rest/v1/rpc/get_profile_metrics_cache_generation`:
        return Response.json(null);
      case `POST ${SUPABASE_ORIGIN}/rest/v1/rpc/current_corpus_version`:
        return Response.json('1f9b3995087b');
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
        const { query_text, query_lang, match_count } = await request.json();
        assert.equal(query_text, activeMessage);
        assert.equal(match_count, 6, 'No re-ranker key: the pool is not widened');
        retrievalLanguage = query_lang;
        return Response.json(fixture.source ? [{
          id: 1, content: fixture.answer, source: fixture.source, lang: fixture.lang, similarity: 0.99,
        }] : []);
      }
      case `POST ${GROQ_URL}`: {
        const body = await request.json();
        if (isGrade(body)) {
          calls.grades++;
          return gradeFails ? new Response('synthetic-private-provider-body', { status: 500 })
            : graded(body, !noSourceAnswers);
        }
        if (isCheck(body)) {
          calls.checks++;
          return checkFails ? new Response('synthetic-private-provider-body', { status: 500 }) : checked(body);
        }
        calls.models++;
        const error = providerErrors.shift();
        if (error) {
          if (error.status === undefined) throw new Error('synthetic-private-transport-detail');
          return new Response('synthetic-private-provider-body', {
            status: error.status, headers: error.wait === undefined ? {} : { 'Retry-After': error.wait },
          });
        }
        const { messages } = body;
        assert.equal(messages.at(-1)?.content, activeMessage);
        systemPrompt = messages.find((message: { role: string }) => message.role === 'system')?.content;
        assert.ok(fixture.source);
        if (pausedModel) {
          pausedModel.started.resolve();
          await pausedModel.resume.promise;
        }
        return completion({ status: 'answered', answer: fixture.answer, sourceIds: ['chunk-1'] });
      }
      default:
        rejectedRequests.push(route);
        throw new Error(`Unexpected fixture request: ${route}`);
    }
  }) as typeof fetch;

  try {
    await import('./index.ts');
    assert.ok(handler, 'The real Chat Edge handler must register with Deno.serve');
    async function ask(caseFixture: Fixture, expectedCache: 'hit' | 'miss', message: string = caseFixture.message,
      pageLang = caseFixture.lang, token = crypto.randomUUID()): Promise<Sample> {
      fixture = caseFixture;
      activeMessage = message;
      retrievalLanguage = undefined;
      systemPrompt = undefined;
      const startEvent = events.length;
      const before = { ...calls };
      const completed = Promise.withResolvers<void>();
      logged.set(token, completed);
      const req = new Request(`${PORTFOLIO_ORIGIN}/functions/v1/chat`, {
        method: 'POST',
        headers: { origin: PORTFOLIO_ORIGIN, 'content-type': 'application/json', 'x-session-token': token },
        body: JSON.stringify({ message, lang: pageLang }),
      });
      const start = performance.now();
      const response = await handler!(req);
      const answer: Answer = await response.json();
      const clientMs = performance.now() - start;
      if (expectedCache === 'miss') {
        assert.equal(retrievalLanguage, caseFixture.lang, 'Retrieval language');
        if (caseFixture.source) {
          assert.match(systemPrompt ?? '', caseFixture.lang === 'es'
            ? /Responde siempre en español/
            : /Always respond in English/, 'Model instruction language');
        }
      }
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
      assert.equal(calls.generationReads - before.generationReads, expectedCold);
      assert.equal(calls.embeddings - before.embeddings, expectedCold);
      assert.equal(calls.retrieval - before.retrieval, expectedCold);
      assert.equal(calls.grades - before.grades, expectedModel);
      assert.equal(calls.models - before.models, expectedModel);
      assert.equal(calls.checks - before.checks, expectedModel);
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
    assert.equal(cache.size, 24, 'The fixed "no" is cached too');

    // Hold a real in-flight request after its generation lookup and retrieval.
    // Simulate the committed DB fence; pgTAP independently checks the SQL trigger.
    const question = 'What are the new Cronix stats after refresh?';
    const key = await cacheKey(question, 'en');
    const pause = { started: Promise.withResolvers<void>(), resume: Promise.withResolvers<void>(),
      attemptedGeneration: Promise.withResolvers<string | undefined>() };
    pausedModel = pause;
    const older = ask(cronix, 'miss', question);
    // If the handler fails before the provider is called, surface it instead of hanging.
    await Promise.race([pause.started.promise, older]);
    cronixGeneration = GEN_AFTER;
    for (const [entryKey, entry] of cache) {
      if (entry.sources.includes('cronix-stats.json')) cache.delete(entryKey);
    }
    pause.resume.resolve();
    await older;
    const missingWrite = Promise.withResolvers<never>();
    const writeTimeout = setTimeout(() => missingWrite.reject(new Error('Missing Cronix cache write attempt')), 1000);
    try {
      assert.equal(await Promise.race([pause.attemptedGeneration.promise, missingWrite.promise]), GEN_BEFORE);
    } finally {
      clearTimeout(writeTimeout);
    }
    assert.equal(cache.has(key), false);
    pausedModel = undefined;

    const refreshed = { ...cronix, answer: 'Cronix has 43 tests in the refreshed fixture.' };
    await ask(refreshed, 'miss', question);
    await ask(refreshed, 'hit', question);

    getterUnavailable = true;
    const cronixWritesBefore = calls.cronixWrites;
    const failOpenQuestion = 'What is the Cronix count while the generation lookup is unavailable?';
    await ask(refreshed, 'miss', failOpenQuestion);
    await ask(refreshed, 'miss', failOpenQuestion);
    assert.equal(calls.cronixWrites, cronixWritesBefore, 'No Cronix cache upsert without a generation');
    const unrelatedQuestion = 'What is the profile while the generation lookup is unavailable?';
    await ask(FIXTURES[1], 'miss', unrelatedQuestion);
    await ask(FIXTURES[1], 'hit', unrelatedQuestion);
    assert.deepEqual(rejectedRequests, []);
    restore.info(JSON.stringify({
      scope: 'local in-process handler with synthetic dependencies; not production latency',
      externalProviderCostUsd: 0,
      smoke,
      uncached: summary(uncached),
      warm: summary(warm),
    }));

    const cronixEs = { ...cronix, message: '¿Cuántas pruebas tiene Cronix?', lang: 'es',
      answer: 'Cronix tiene 42 pruebas en este ejemplo.' } as const;
    const session = crypto.randomUUID();
    const languageCases = [
      ['English on English page', cronix, 'en'],
      ['Spanish on Spanish page', cronixEs, 'es'],
      ['English again after switching back', cronix, 'en'],
      ['Spanish on English page', cronixEs, 'en'],
      ['Ambiguous query retains Spanish page language', { ...cronixEs, message: 'Cronix?' }, 'es'],
      ['English on Spanish page', cronix, 'es'],
      ['Uppercase unaccented Spanish with a technical term on English page',
        { ...cronixEs, message: 'CUANTAS PRUEBAS TIENE LA API DE CRONIX?' }, 'en'],
      ['Short unaccented Spanish question on English page',
        { ...cronixEs, message: 'Que es Cronix?' }, 'en'],
      ['English with the ES module abbreviation on Spanish page',
        { ...cronix, message: 'What is an ES module in Cronix?' }, 'es'],
      ['Mixed query retains English page language',
        { ...cronix, message: '¿Cuántas pruebas tiene Cronix and how many are passing?' }, 'en'],
      ['Mixed query retains Spanish page language',
        { ...cronixEs, message: '¿Cuántas pruebas tiene Cronix and how many are passing?' }, 'es'],
    ] as const;
    await t.step('provider retry diagnostics explain each decision without leaking request data', async () => {
      const hugeWait = '9'.repeat(310);
      const scenarios = [
        { errors: [{ status: 429, wait: '2' }, { status: 429, wait: '5' }], expected: 5,
          decision: 'offered', classes: ['valid', 'valid'], statuses: [429, 429] },
        { errors: [{ status: 429, wait: '1' }, { status: 429, wait: '8' }], expected: 8,
          decision: 'offered', classes: ['valid', 'valid'], statuses: [429, 429] },
        { errors: [{ status: 429, wait: '0' }, { status: 429, wait: '9' }],
          decision: 'suppressed_unusable_hint', classes: ['out_of_range', 'out_of_range'], statuses: [429, 429],
          ranges: ['zero', 'above_limit'] },
        { errors: [{ status: 429, wait: '000' }, { status: 429, wait: hugeWait }],
          decision: 'suppressed_unusable_hint', classes: ['out_of_range', 'out_of_range'], statuses: [429, 429],
          ranges: ['zero', 'above_limit'] },
        { errors: [{ status: 429, wait: '2' }, { status: 429 }],
          decision: 'suppressed_unusable_hint', classes: ['valid', 'missing'], statuses: [429, 429] },
        { errors: [{ status: 429, wait: '-1' }, { status: 429, wait: 'Wed, 21 Oct 2015 07:28:00 GMT' }],
          decision: 'suppressed_unusable_hint', classes: ['unsupported_format', 'unsupported_format'],
          statuses: [429, 429] },
        { errors: [{ status: 429, wait: 'synthetic-private-header-fragment' }, { status: 429, wait: '2' }],
          decision: 'suppressed_unusable_hint', classes: ['unsupported_format', 'valid'], statuses: [429, 429] },
        { errors: [{ status: 429, wait: '601234567890123' }, { status: 429, wait: '2' }],
          decision: 'suppressed_unusable_hint', classes: ['out_of_range', 'valid'], statuses: [429, 429],
          ranges: ['above_limit', undefined] },
        { errors: [{ status: 429, wait: '5' }, { status: 200 }],
          decision: 'suppressed_incomplete_chain', classes: ['valid', undefined], statuses: [429, 200] },
        { errors: [{ status: 429, wait: '5' }, { status: 503 }],
          decision: 'not_eligible', classes: ['valid', undefined], statuses: [429, 503] },
        { errors: [{ status: 429, wait: '5' }, {}],
          decision: 'not_eligible', classes: ['valid', undefined], statuses: [429, undefined] },
        { errors: [{ status: 429, wait: '5' }], answered: true,
          decision: 'not_needed', classes: ['valid', undefined], statuses: [429, 200] },
      ];
      fixture = { ...FIXTURES[1], message: 'What is the professional profile? synthetic-private-question' };
      activeMessage = fixture.message;
      const diagnosticIds = new Set<string>();
      for (const { errors, expected, answered, decision, classes, statuses, ranges } of scenarios) {
        cache.clear();
        providerErrors = [...errors];
        const token = crypto.randomUUID();
        const completed = Promise.withResolvers<void>();
        logged.set(token, completed);
        const beforeModels = calls.models;
        const before = events.length;
        const response = await handler!(new Request(`${PORTFOLIO_ORIGIN}/functions/v1/chat`, {
          method: 'POST',
          headers: { origin: PORTFOLIO_ORIGIN, 'content-type': 'application/json', 'x-session-token': token },
          body: JSON.stringify({ message: fixture.message, lang: fixture.lang }),
        }));
        const hardFailure = decision === 'not_eligible';
        assert.equal(response.status, hardFailure ? 500 : 200);
        assert.deepEqual(await response.json(), hardFailure ? { error: 'internal_error' }
          : { answer: answered ? fixture.answer : BUSY_MESSAGE.en, sources: answered ? [fixture.source] : [],
            ...(expected === undefined ? {} : { providerRetryAfterSeconds: expected }) });
        if (!hardFailure) await completed.promise;
        assert.equal(cache.size, answered ? 1 : 0);
        assert.equal(calls.models - beforeModels, 2);
        const generationEvents = events.slice(before);
        const recorded = generationEvents.filter(event => event.event === 'chat_model_attempt');
        const attempts = recorded.filter(event => event.step === 'answer');
        assert.deepEqual(recorded.filter(event => event.step !== 'answer').map(event => event.step),
          answered ? ['grade', 'check'] : ['grade']);
        const terminal = generationEvents.at(-1);
        assert.equal(attempts.length, 2);
        assert.deepEqual(attempts.map(event => event.httpStatus), statuses);
        assert.deepEqual(attempts.map(event => event.retryAfterClass), classes);
        assert.deepEqual(attempts.map(event => event.retryAfterRange), ranges ?? [undefined, undefined]);
        assert.deepEqual(attempts.map(event => event.retryAfterSeconds), [undefined, undefined]);
        assert.equal(terminal?.outcome, hardFailure ? 'provider_error' : answered ? 'answered' : 'rate_limited');
        assert.equal(terminal?.retryDecision, decision);
        assert.equal(terminal?.retryAfterSeconds, expected);
        const diagnosticId = terminal?.diagnosticId;
        assert.ok(diagnosticId);
        assert.match(diagnosticId, /^[0-9a-f-]{36}$/i);
        assert.equal(diagnosticIds.has(diagnosticId), false);
        diagnosticIds.add(diagnosticId);
        assert.deepEqual(attempts.map(event => event.diagnosticId), [diagnosticId, diagnosticId]);
        const serialized = JSON.stringify(generationEvents);
        for (const forbidden of [token, 'synthetic-private-', 'synthetic-groq-key', '601234567890123', hugeWait,
          'Wed, 21 Oct 2015 07:28:00 GMT']) {
          assert.equal(serialized.includes(forbidden), false);
        }
        logged.delete(token);
      }
    });

    await t.step('the fixed "no" is cached and the second ask calls no model', async () => {
      cache.clear();
      const question = 'What is a carbonara recipe?';
      fixture = FIXTURES[1];
      activeMessage = question;
      noSourceAnswers = true;
      async function send() {
        const token = crypto.randomUUID();
        const completed = Promise.withResolvers<void>();
        logged.set(token, completed);
        const before = { ...calls };
        const response = await handler!(new Request(`${PORTFOLIO_ORIGIN}/functions/v1/chat`, {
          method: 'POST',
          headers: { origin: PORTFOLIO_ORIGIN, 'content-type': 'application/json', 'x-session-token': token },
          body: JSON.stringify({ message: question, lang: 'en' }),
        }));
        assert.equal(response.status, 200);
        assert.deepEqual(await response.json(), { answer: FALLBACK.en, sources: [] });
        await completed.promise;
        logged.delete(token);
        return { models: [calls.grades - before.grades, calls.models - before.models, calls.checks - before.checks],
          outcome: events.filter(event => event.event === 'chat_response').at(-1)?.outcome };
      }
      assert.deepEqual(await send(), { models: [1, 0, 0], outcome: 'abstained' });
      assert.equal(cache.size, 1);
      assert.deepEqual(await send(), { models: [0, 0, 0], outcome: 'cache_hit' });
      // A "no" older than a day is asked again; a text loaded since may answer it.
      for (const entry of cache.values()) entry.created_at = new Date(Date.now() - 2 * 86_400_000).toISOString();
      assert.deepEqual(await send(), { models: [1, 0, 0], outcome: 'abstained' });
      noSourceAnswers = false;
    });

    await t.step('an answer whose check failed is not sent nor cached', async () => {
      cache.clear();
      checkFails = true;
      fixture = FIXTURES[1];
      activeMessage = 'Question whose check fails';
      const token = crypto.randomUUID();
      const completed = Promise.withResolvers<void>();
      logged.set(token, completed);
      const response = await handler!(new Request(`${PORTFOLIO_ORIGIN}/functions/v1/chat`, {
        method: 'POST',
        headers: { origin: PORTFOLIO_ORIGIN, 'content-type': 'application/json', 'x-session-token': token },
        body: JSON.stringify({ message: activeMessage, lang: 'en' }),
      }));
      assert.deepEqual(await response.json(), { answer: BUSY_MESSAGE.en, sources: [] });
      await completed.promise;
      logged.delete(token);
      assert.equal(cache.size, 0);
      checkFails = false;
    });

    await t.step('a question whose grade failed gets the busy reply, not cached', async () => {
      cache.clear();
      gradeFails = true;
      fixture = FIXTURES[1];
      activeMessage = 'Question whose grade fails';
      const token = crypto.randomUUID();
      const completed = Promise.withResolvers<void>();
      logged.set(token, completed);
      const before = { ...calls };
      const response = await handler!(new Request(`${PORTFOLIO_ORIGIN}/functions/v1/chat`, {
        method: 'POST',
        headers: { origin: PORTFOLIO_ORIGIN, 'content-type': 'application/json', 'x-session-token': token },
        body: JSON.stringify({ message: activeMessage, lang: 'en' }),
      }));
      assert.deepEqual(await response.json(), { answer: BUSY_MESSAGE.en, sources: [] });
      await completed.promise;
      logged.delete(token);
      assert.deepEqual([calls.grades - before.grades, calls.models - before.models, cache.size], [2, 0, 0]);
      gradeFails = false;
    });

    await t.step('the cache-skip header neither reads nor writes the cache', async () => {
      cache.clear();
      const question = 'Question asked by the repeated evaluation';
      fixture = FIXTURES[1];
      activeMessage = question;
      async function send(headers: Record<string, string>) {
        const token = crypto.randomUUID();
        const completed = Promise.withResolvers<void>();
        logged.set(token, completed);
        const before = { ...calls };
        const response = await handler!(new Request(`${PORTFOLIO_ORIGIN}/functions/v1/chat`, {
          method: 'POST',
          headers: { origin: PORTFOLIO_ORIGIN, 'content-type': 'application/json', 'x-session-token': token,
            ...headers },
          body: JSON.stringify({ message: question, lang: 'en' }),
        }));
        assert.equal(response.status, 200);
        const { answer } = await response.json();
        await completed.promise;
        logged.delete(token);
        return { answer, reads: calls.cachedReads - before.cachedReads, models: calls.models - before.models };
      }
      const skip = { 'x-chat-cache': 'skip' };
      assert.deepEqual(await send(skip), { answer: fixture.answer, reads: 0, models: 1 });
      assert.equal(cache.size, 0, 'A skipped request must not write the cache');
      assert.deepEqual(await send({}), { answer: fixture.answer, reads: 1, models: 1 });
      assert.equal(cache.size, 1);
      const stored = [...cache.entries()];
      fixture = { ...FIXTURES[1], answer: 'A newer answer that only the live pipeline knows.' };
      assert.deepEqual(await send(skip), { answer: fixture.answer, reads: 0, models: 1 });
      assert.deepEqual([...cache.entries()], stored, 'The cached entry stays as it was');
      assert.deepEqual(await send({}), { answer: FIXTURES[1].answer, reads: 1, models: 0 });
    });

    for (const [scenario, languageFixture, pageLang] of languageCases) {
      await t.step(scenario, async () => {
        // Force retrieval and generation even when a prior turn asked the same question.
        cache.clear();
        await ask(languageFixture, 'miss', languageFixture.message, pageLang, session);
      });
    }
  } finally {
    Deno.serve = restore.serve;
    Deno.env.get = restore.getEnv;
    globalThis.fetch = restore.fetch;
    console.info = restore.info;
  }
});

// chat-observability spec S3, S4, S5: the row the real handler sends to chat_logs.
Deno.test('local observability: chat_logs rows carry attempts and phase times, and no content', async () => {
  const QUESTION = 'What is the profile? synthetic-private-question';
  const ANSWER = 'synthetic-private-answer about a software engineer.';
  const CONTENT = 'synthetic-private-retrieved content';
  const IP = '192.0.2.55';
  const env: Record<string, string> = { ...ENV_FIXTURE, OPENROUTER_API_KEY: 'synthetic-openrouter-key',
    DENO_DEPLOYMENT_ID: 'fixture_deploy_1' };
  const VERSION = '1f9b3995087b';
  let version = () => Response.json(VERSION);
  const restore = { serve: Deno.serve, getEnv: Deno.env.get, fetch: globalThis.fetch, info: console.info,
    warn: console.warn, now: Date.now };
  const lines: string[] = [];
  const rows: Array<Record<string, unknown>> = [];
  let handler: Handler | undefined;
  let time = restore.now();
  let cached: Answer | undefined;
  let evidence = true;
  let groq: () => Response = () => new Response('synthetic-private-body', { status: 429 });
  let openrouter: () => Response = () => Response.json({
    provider: 'DeepInfra', usage: { prompt_tokens: 900, completion_tokens: 40, cost: 0.0002 },
    choices: [{ message: { content: JSON.stringify({ status: 'answered', answer: ANSWER, sourceIds: ['chunk-1'] }) } }],
  });
  let logWrite: () => Promise<Response> = () => Promise.resolve(new Response(null, { status: 201 }));
  let logged = Promise.withResolvers<void>();

  Deno.serve = ((callback: Handler) => { handler = callback; }) as typeof Deno.serve;
  Deno.env.get = (name: string) => env[name];
  Date.now = () => time;
  console.info = (...args: unknown[]) => { lines.push(args.join(' ')); };
  console.warn = (...args: unknown[]) => { lines.push(args.join(' ')); };
  globalThis.fetch = (async (input, init) => {
    const request = new Request(input, init);
    const path = new URL(request.url).pathname;
    if (request.url === GROQ_URL) {
      time += 30;
      const body = await request.json();
      return isGrade(body) ? graded(body) : isCheck(body) ? checked(body) : groq();
    }
    if (request.url === OPENROUTER_URL) { time += 40; return openrouter(); }
    if (path.endsWith('/check_rate_limit')) return Response.json({ allowed: true });
    if (path.endsWith('_cache_generation')) return Response.json(null);
    if (path.endsWith('/current_corpus_version')) return version();
    if (path.endsWith('/embed')) { time += 10; return Response.json({ embedding: [1, ...Array<number>(383).fill(0)] }); }
    if (path.endsWith('/match_documents_hybrid')) {
      time += 20;
      return Response.json(evidence
        ? [{ id: 1, content: CONTENT, source: 'profile-overview', lang: 'en', similarity: 0.99 }] : []);
    }
    if (path.endsWith('/chat_cache')) {
      return request.method === 'GET' ? Response.json(cached ? [cached] : []) : new Response(null, { status: 201 });
    }
    if (path.endsWith('/chat_logs')) {
      rows.push(await request.json());
      logged.resolve();
      return await logWrite();
    }
    throw new Error(`Unexpected fixture request: ${request.method} ${path}`);
  }) as typeof fetch;

  async function ask() {
    logged = Promise.withResolvers<void>();
    const response = await handler!(new Request(`${PORTFOLIO_ORIGIN}/functions/v1/chat`, {
      method: 'POST',
      headers: { origin: PORTFOLIO_ORIGIN, 'content-type': 'application/json', 'x-real-ip': IP,
        'x-session-token': crypto.randomUUID() },
      body: JSON.stringify({ message: QUESTION, lang: 'en' }),
    }));
    const body = await response.json();
    const timer = setTimeout(() => logged.reject(new Error('Missing chat audit write')), 1000);
    try { await logged.promise; } finally { clearTimeout(timer); }
    return { status: response.status, body, row: rows.at(-1)! };
  }
  const observed = (row: Record<string, unknown>) => ({
    outcome: row.outcome, provider: row.provider, embedding_ms: row.embedding_ms, retrieval_ms: row.retrieval_ms,
    generation_ms: row.generation_ms,
    attempts: (row.attempts as Array<Record<string, unknown>> | null)?.map(({ latencyMs, ...attempt }) => {
      assert.ok(Number.isInteger(latencyMs) && (latencyMs as number) >= 0);
      return attempt;
    }) ?? row.attempts,
  });

  try {
    await import('./index.ts?observability');
    const limited = { provider: 'groq', model: 'openai/gpt-oss-120b', outcome: 'rate_limited', httpStatus: 429 };

    const answered = await ask();
    assert.deepEqual(answered.body, { answer: ANSWER, sources: ['profile-overview'] });
    assert.deepEqual(Object.keys(answered.row).sort(), ['attempts', 'chunks_retrieved', 'cited_count',
      'code_version', 'corpus_version', 'decision', 'diagnostic_id', 'embedding_ms', 'generation_ms', 'lang', 'message_hash',
      'model', 'outcome', 'provider', 'question', 'response_time_ms', 'retrieval', 'retrieval_ms',
      'session_token', 'stage', 'traffic']);
    // S16: what the search did, who decided, and with which code and texts.
    const candidate = { source: 'profile-overview', hash: await documentFingerprint(CONTENT), search: 1 };
    const trace = (row: Record<string, unknown>) =>
      [row.stage, row.retrieval, row.code_version, row.corpus_version];
    const stamped = (stage: string, approved: boolean, cited: boolean) =>
      [stage, { candidates: [{ ...candidate, approved, cited }] }, 'fixture_deploy_1', VERSION];
    assert.deepEqual(trace(answered.row), stamped('check', true, true));
    assert.deepEqual(observed(answered.row), { outcome: 'answered', provider: 'openrouter', embedding_ms: 10,
      retrieval_ms: 20, generation_ms: 130, attempts: [
        { provider: 'groq', model: 'openai/gpt-oss-120b', outcome: 'answered', httpStatus: 200, step: 'grade' },
        { ...limited, step: 'answer' }, { provider: 'openrouter',
        upstream: 'DeepInfra', model: 'openai/gpt-oss-120b', outcome: 'answered', httpStatus: 200, promptTokens: 900,
        completionTokens: 40, costUsd: 0.0002, step: 'answer' },
        { provider: 'groq', model: 'openai/gpt-oss-120b', outcome: 'answered', httpStatus: 200, step: 'check' }] });
    const attemptLines = lines.filter(line => line.includes('chat_model_attempt')).map(line => JSON.parse(line));
    assert.deepEqual(attemptLines.map(event => event.diagnosticId),
      Array(4).fill(answered.row.diagnostic_id));

    // S22: the whole decision, with the reply and what every step said.
    type Stored = { reply: string; draft?: string; failed?: string;
      grade?: { asks: string; sources: Array<{ source: string; hash: string; evidence: number[] }> };
      checks?: Array<{ sources: unknown[]; statements: Array<{ statement: string; kept: boolean; rule?: string }> }> };
    const decided = (row: Record<string, unknown>) => row.decision as Stored;
    const hash = await documentFingerprint(CONTENT);
    const full = decided(answered.row);
    assert.deepEqual([full.reply, full.draft, full.grade?.asks], [ANSWER, ANSWER, 'Fixture']);
    assert.deepEqual(full.grade?.sources.map(s => [s.source, s.hash, s.evidence]), [['profile-overview', hash, [1]]]);
    assert.deepEqual(full.checks?.map(c => [c.sources, c.statements.map(s => [s.statement, s.kept])]),
      [[[{ source: 'profile-overview', hash }], [[ANSWER, true]]]]);

    openrouter = () => new Response('synthetic-private-body', { status: 429 });
    const busy = await ask();
    assert.equal(decided(busy.row).reply, BUSY_MESSAGE.en);
    assert.equal(decided(busy.row).grade?.asks, 'Fixture');
    assert.equal(busy.body.answer, BUSY_MESSAGE.en);
    assert.equal(busy.row.outcome, 'rate_limited');
    assert.equal((busy.row.attempts as unknown[]).length, 4);
    assert.equal(busy.row.generation_ms, 130);
    assert.deepEqual(trace(busy.row), stamped('writer', true, false));

    groq = () => Response.json({ choices: [{ message: { content: 'synthetic-private-prose' } }] });
    openrouter = groq;
    const invalid = await ask();
    assert.equal(invalid.body.answer, FALLBACK.en);
    assert.equal(invalid.row.outcome, 'invalid_output');
    assert.deepEqual((invalid.row.attempts as Array<{ reason: string }>).slice(1).map(a => a.reason),
      ['invalid_json', 'invalid_json', 'invalid_json']);

    assert.deepEqual(trace(invalid.row), stamped('writer', true, false));
    assert.equal(decided(invalid.row).reply, FALLBACK.en);

    const empty = { provider: null, generation_ms: null, attempts: null };
    evidence = false;
    const noEvidence = await ask();
    assert.deepEqual(observed(noEvidence.row), { ...empty, outcome: 'no_evidence', embedding_ms: 10, retrieval_ms: 20 });
    assert.equal(noEvidence.row.diagnostic_id, null);
    assert.deepEqual(trace(noEvidence.row), ['similarity', { candidates: [] }, 'fixture_deploy_1', VERSION]);
    assert.deepEqual(noEvidence.row.decision, { reply: FALLBACK.en });

    cached = { answer: ANSWER, sources: ['profile-overview'], created_at: new Date(time).toISOString() };
    const hit = await ask();
    assert.deepEqual(observed(hit.row), { ...empty, outcome: 'cache_hit', embedding_ms: null, retrieval_ms: null });
    assert.equal(hit.row.diagnostic_id, null);
    assert.deepEqual(hit.row.decision, { reply: ANSWER });
    // Nothing was searched, so there is neither a trace nor a text version to store.
    assert.deepEqual([hit.row.stage, hit.row.code_version, 'retrieval' in hit.row, 'corpus_version' in hit.row],
      ['cache', 'fixture_deploy_1', false, false]);

    // A version that cannot be read is stored as unknown and changes no answer.
    cached = undefined;
    evidence = true;
    groq = () => Response.json({ choices: [{ message: { content: JSON.stringify({ status: 'answered',
      answer: ANSWER, sourceIds: ['chunk-1'] }) } }] });
    for (const unreadable of [
      () => new Response('synthetic-private-body', { status: 404 }),
      () => Response.json('synthetic-private-not-a-version'),
    ]) {
      version = unreadable;
      const unversioned = await ask();
      assert.deepEqual(unversioned.body, answered.body);
      assert.equal(unversioned.row.corpus_version, null);
    }
    version = () => Response.json(VERSION);
    cached = { answer: ANSWER, sources: ['profile-overview'], created_at: new Date(time).toISOString() };

    // S5: a rejected, broken or hung write changes neither the answer nor its timing.
    for (const write of [
      () => Promise.resolve(Response.json({ message: 'synthetic-private-db-error' }, { status: 400 })),
      () => Promise.reject(new Error('synthetic-private-network-error')),
      () => new Promise<Response>(() => {}),
    ]) {
      logWrite = write;
      const result = await ask();
      assert.equal(result.status, 200);
      assert.deepEqual(result.body, { answer: ANSWER, sources: ['profile-overview'] });
    }

    // S23: a project without one of the optional columns still gets its row.
    logWrite = () => Promise.resolve(rows.at(-1)!.decision === undefined
      ? new Response(null, { status: 201 })
      : Response.json({ code: 'PGRST204', message: 'synthetic-private-db-error' }, { status: 400 }));
    // Let the writes of the cases above finish first.
    await new Promise(resolve => setTimeout(resolve, 20));
    const written = rows.length;
    lines.length = 0;
    await ask();
    await new Promise(resolve => setTimeout(resolve, 20));
    const optional = ['retrieval', 'stage', 'code_version', 'corpus_version', 'decision'];
    const [refused, retried] = rows.slice(written);
    assert.equal(rows.length, written + 2, 'one retry');
    assert.deepEqual(retried,
      Object.fromEntries(Object.entries(refused).filter(([column]) => !optional.includes(column))));
    assert.deepEqual(lines.filter(line => line.includes('chat_logs')),
      ['[chat] chat_logs insert failed; retrying without the optional columns']);
    assert.equal(lines.join('\n').includes('synthetic-private'), false);

    // Without a reply from the database the row may be there already: no second one.
    logWrite = () => Promise.reject(new Error('synthetic-private-network-error'));
    await ask();
    await new Promise(resolve => setTimeout(resolve, 20));
    assert.equal(rows.length, written + 3, 'no retry');

    // S4, S13: the question is kept in its own column, on every row, and nowhere else.
    assert.deepEqual(rows.map(row => row.question), rows.map(() => QUESTION));
    // The decision holds texts (S22), so only keys and identifiers are looked for in it.
    const stored = JSON.stringify(rows.map(
      ({ session_token: _token, question: _question, decision: _decision, ...row }) => row));
    const decisions = JSON.stringify(rows.map(row => row.decision));
    for (const forbidden of ['synthetic-private-body', 'synthetic-private-db', 'synthetic-groq-key',
      'synthetic-openrouter-key', 'synthetic-service-key', IP]) {
      assert.equal(decisions.includes(forbidden), false, forbidden);
    }
    for (const forbidden of ['synthetic-private', 'synthetic-groq-key', 'synthetic-openrouter-key',
      'synthetic-service-key', IP, 'chunk-1', 'ABOUT LUIS']) {
      assert.equal(stored.includes(forbidden), false, forbidden);
      assert.equal(lines.join('\n').includes(forbidden), false, forbidden);
    }
  } finally {
    Deno.serve = restore.serve;
    Deno.env.get = restore.getEnv;
    Date.now = restore.now;
    globalThis.fetch = restore.fetch;
    console.info = restore.info;
    console.warn = restore.warn;
  }
});

// chat-observability spec S9, S10, S11: failures, widget reports and traffic, through the real handler.
Deno.test('local failure capture: errors, widget reports and traffic leave chat_logs rows', async (t) => {
  const QUESTION = 'What is the profile? synthetic-private-question';
  const IP = '192.0.2.77';
  const env: Record<string, string> = { ...ENV_FIXTURE };
  const restore = { serve: Deno.serve, getEnv: Deno.env.get, fetch: globalThis.fetch, info: console.info,
    warn: console.warn, error: console.error, now: Date.now, digest: crypto.subtle.digest };
  const runtimeHost = globalThis as { EdgeRuntime?: unknown };
  const lines: string[] = [];
  const rows: Array<Record<string, unknown>> = [];
  const background: Array<Promise<unknown>> = [];
  const limits = new Map<string, number>();
  const calls: string[] = [];
  let handler: Handler | undefined;
  let time = restore.now();
  let retrieval: () => Response;
  let groq: () => Response;
  let logWrite: () => Response;

  const healthy = () => {
    retrieval = () => Response.json([{ id: 1, content: 'synthetic-private-retrieved', source: 'profile-overview',
      lang: 'en', similarity: 0.99 }]);
    groq = () => Response.json({ choices: [{ message: { content: JSON.stringify({ status: 'answered',
      answer: 'synthetic-private-answer.', sourceIds: ['chunk-1'] }) } }] });
    logWrite = () => new Response(null, { status: 201 });
    limits.clear();
    calls.length = 0;
    rows.length = 0;
    background.length = 0;
  };

  Deno.serve = ((callback: Handler) => { handler = callback; }) as typeof Deno.serve;
  Deno.env.get = (name: string) => env[name];
  Date.now = () => time;
  runtimeHost.EdgeRuntime = { waitUntil: (task: Promise<unknown>) => { background.push(task); } };
  console.info = console.warn = console.error = (...args: unknown[]) => { lines.push(args.join(' ')); };
  globalThis.fetch = (async (input, init) => {
    const request = new Request(input, init);
    const path = new URL(request.url).pathname;
    calls.push(path.split('/').at(-1)!);
    if (request.url === GROQ_URL) {
      time += 30;
      const body = await request.json();
      return isGrade(body) ? graded(body) : groq();
    }
    if (path.endsWith('/check_rate_limit')) {
      const { p_ip, p_max } = await request.json();
      const count = (limits.get(p_ip) ?? 0) + 1;
      limits.set(p_ip, count);
      return Response.json([{ allowed: count <= p_max, retry_after: count <= p_max ? 0 : 60 }]);
    }
    if (path.endsWith('_cache_generation')) return Response.json(null);
    if (path.endsWith('/embed')) { time += 10; return Response.json({ embedding: [1, ...Array<number>(383).fill(0)] }); }
    if (path.endsWith('/match_documents_hybrid')) { time += 20; return retrieval(); }
    if (path.endsWith('/chat_cache')) {
      return request.method === 'GET' ? Response.json([]) : new Response(null, { status: 201 });
    }
    if (path.endsWith('/chat_logs')) { rows.push(await request.json()); return logWrite(); }
    throw new Error(`Unexpected fixture request: ${request.method} ${path}`);
  }) as typeof fetch;

  async function send(body: unknown, headers: Record<string, string> = {}) {
    const token = crypto.randomUUID();
    const response = await handler!(new Request(`${PORTFOLIO_ORIGIN}/functions/v1/chat`, {
      method: 'POST',
      headers: { origin: PORTFOLIO_ORIGIN, 'content-type': 'application/json', 'x-real-ip': IP,
        'x-session-token': token, ...headers },
      body: JSON.stringify(body),
    }));
    const text = await response.text();
    await Promise.all(background);
    return { status: response.status, body: text ? JSON.parse(text) : null, token,
      origin: response.headers.get('access-control-allow-origin') };
  }
  const ask = (headers?: Record<string, string>) => send({ message: QUESTION, lang: 'en' }, headers);
  const onlyRow = () => { assert.equal(rows.length, 1); return rows[0]; };
  const assertNoContent = () => {
    const stored = JSON.stringify(rows.map(({ session_token: _token, question, ...row }) => {
      assert.ok(question === null || question === QUESTION, String(question));
      return row;
    })) + lines.join('\n');
    for (const forbidden of ['synthetic-private', 'synthetic-groq-key', 'synthetic-service-key', IP]) {
      assert.equal(stored.includes(forbidden), false, forbidden);
    }
  };

  try {
    await import('./index.ts?failures');

    await t.step('S9: a retrieval error stores a row and keeps the same 500', async () => {
      healthy();
      retrieval = () => Response.json({ code: 'XX000', message: 'synthetic-private-db-error' }, { status: 500 });
      const result = await ask();
      assert.deepEqual([result.status, result.body], [500, { error: 'internal_error' }]);
      const row = onlyRow();
      assert.deepEqual([row.outcome, row.session_token, row.lang, row.chunks_retrieved, row.embedding_ms,
        row.retrieval_ms, row.generation_ms, row.attempts, row.response_time_ms, row.traffic],
        ['retrieval_error', result.token, 'en', 0, 10, 20, null, null, 30, 'visitor']);
      assert.match(row.message_hash as string, /^[0-9a-f]{64}$/);
      assert.equal(row.question, QUESTION);
      assert.deepEqual([row.stage, 'retrieval' in row], ['error', false]);
      assert.deepEqual(row.decision, { reply: 'internal_error' });
      assert.equal(background.length, 1, 'the insert outlives the response');
      assertNoContent();
    });

    await t.step('S9: a provider error stores its attempts', async () => {
      healthy();
      groq = () => new Response('synthetic-private-body', { status: 503 });
      const result = await ask();
      assert.deepEqual([result.status, result.body], [500, { error: 'internal_error' }]);
      const row = onlyRow();
      assert.deepEqual([row.outcome, row.chunks_retrieved, row.generation_ms, row.provider],
        ['provider_error', 1, 60, 'groq']);
      assert.equal(row.question, QUESTION);
      assert.deepEqual((row.attempts as Array<{ httpStatus: number }>).map(a => a.httpStatus), [200, 503]);
      assert.match(row.diagnostic_id as string, /^[0-9a-f-]{36}$/);
      assert.equal(row.stage, 'error');
      assert.equal((row.retrieval as { candidates: unknown[] }).candidates.length, 1);
      assertNoContent();
    });

    await t.step('S9: an unhandled error stores a row', async () => {
      healthy();
      // The first digest builds the cache key; the log row's own digest must still work.
      crypto.subtle.digest = (() => {
        crypto.subtle.digest = restore.digest;
        return Promise.reject(new Error('synthetic-private-crash'));
      }) as typeof crypto.subtle.digest;
      const result = await ask();
      assert.deepEqual([result.status, result.body], [500, { error: 'internal_error' }]);
      assert.deepEqual([onlyRow().outcome, onlyRow().question], ['unhandled_error', QUESTION]);
      assertNoContent();
    });

    await t.step('S5/S9: a failed insert changes nothing for the visitor', async () => {
      for (const write of [
        () => Response.json({ message: 'synthetic-private-db-error' }, { status: 400 }),
        () => { throw new Error('synthetic-private-network-error'); },
      ]) {
        healthy();
        retrieval = () => Response.json({ code: 'XX000' }, { status: 500 });
        logWrite = write;
        const result = await ask();
        assert.deepEqual([result.status, result.body], [500, { error: 'internal_error' }]);
      }
      assertNoContent();
    });

    await t.step('S10: a widget report stores a row without touching the pipeline', async () => {
      for (const kind of ['timeout', 'network', 'http_error', 'bad_response']) {
        healthy();
        const result = await send({ report: kind });
        assert.deepEqual([result.status, result.body, result.origin], [204, null, PORTFOLIO_ORIGIN]);
        assert.deepEqual(onlyRow(), { session_token: result.token, lang: null, message_hash: null,
          chunks_retrieved: null, response_time_ms: null, outcome: `client_${kind}`, provider: null, model: null,
          cited_count: null, diagnostic_id: null, attempts: null, embedding_ms: null, retrieval_ms: null,
          generation_ms: null, traffic: 'visitor', question: null });
        assert.deepEqual(calls.sort(), ['chat_logs', 'check_rate_limit']);
      }
    });

    await t.step('S13: a report may carry the question, stored as typed and only in its column', async () => {
      healthy();
      assert.equal((await send({ report: 'timeout', message: QUESTION })).status, 204);
      const row = onlyRow();
      assert.deepEqual([row.question, row.outcome, row.lang], [QUESTION, 'client_timeout', null]);
      assert.match(row.message_hash as string, /^[0-9a-f]{64}$/);
      assertNoContent();

      rows.length = 0;
      for (const message of ['', 'a'.repeat(1001), 1, null, ['x']]) {
        assert.equal((await send({ report: 'timeout', message })).status, 422);
      }
      assert.equal(rows.length, 0);

      const typed = '  ¿Dónde vive?\n' + 'a'.repeat(900) + '  ';
      assert.equal((await send({ report: 'network', message: typed })).status, 204);
      assert.equal(onlyRow().question, typed);
      // Postgres text cannot hold NUL; keeping it would lose the whole row.
      rows.length = 0;
      await send({ report: 'network', message: 'a\u0000b' });
      assert.equal(onlyRow().question, 'ab');
      assert.equal(lines.join('\n').includes('Dónde'), false);
    });

    await t.step('S10: unknown kinds, forbidden origins and bad tokens store nothing', async () => {
      healthy();
      for (const report of ['synthetic-private-kind', 'client_timeout', '', null, 1, ['timeout']]) {
        assert.equal((await send({ report })).status, 422);
      }
      assert.equal((await send({ report: 'timeout' }, { origin: 'https://evil.invalid' })).status, 403);
      assert.equal((await send({ report: 'timeout' }, { 'x-session-token': 'nope' })).status, 400);
      assert.equal(rows.length, 0);
      assertNoContent();
    });

    await t.step('S10: reports have their own small limit and leave the question limit alone', async () => {
      healthy();
      const statuses = [];
      for (let i = 0; i < 7; i++) statuses.push((await send({ report: 'network' })).status);
      assert.deepEqual(statuses, [204, 204, 204, 204, 204, 429, 429]);
      assert.equal(rows.length, 5);
      assert.deepEqual([...limits.keys()], [`report:${IP}`]);
      for (let i = 0; i < 10; i++) assert.equal((await ask()).status, 200, `question ${i + 1}`);
      assert.equal((await ask()).status, 429);
    });

    await t.step('S11: the evaluation header marks the row and grants nothing', async () => {
      healthy();
      for (const [header, traffic] of [['eval', 'eval'], ['visitor', 'visitor'], ['EVAL', 'visitor'],
        ['synthetic-private-traffic', 'visitor']]) {
        rows.length = 0;
        assert.equal((await ask({ 'x-chat-traffic': header })).status, 200);
        assert.equal(onlyRow().traffic, traffic, header);
      }
      rows.length = 0;
      retrieval = () => Response.json({ code: 'XX000' }, { status: 500 });
      await ask({ 'x-chat-traffic': 'eval' });
      assert.equal(onlyRow().traffic, 'eval');
      const headers = { 'x-chat-traffic': 'eval' };
      assert.equal((await ask({ ...headers, origin: 'https://evil.invalid' })).status, 403);
      assert.equal((await ask({ ...headers, 'x-session-token': 'nope' })).status, 400);
      limits.set(IP, 10);
      assert.equal((await ask(headers)).status, 429);
      assertNoContent();
    });
  } finally {
    Deno.serve = restore.serve;
    Deno.env.get = restore.getEnv;
    Date.now = restore.now;
    crypto.subtle.digest = restore.digest;
    delete runtimeHost.EdgeRuntime;
    globalThis.fetch = restore.fetch;
    console.info = restore.info;
    console.warn = restore.warn;
    console.error = restore.error;
  }
});

// chat-observability spec S8, S5: what the real handler sends to Langfuse, and that it changes nothing else.
Deno.test('local langfuse: one trace per chat_logs row, without text, that changes nothing else', async (t) => {
  const QUESTION = 'What is the profile? synthetic-private-question';
  const ANSWER = 'synthetic-private-answer about a software engineer.';
  const IP = '192.0.2.88';
  const LANGFUSE_URL = 'https://langfuse.fixture.invalid/api/public/otel/v1/traces';
  const START = 1_700_000_000_000;
  const env: Record<string, string> = { ...ENV_FIXTURE, OPENROUTER_API_KEY: 'synthetic-openrouter-key' };
  const langfuseEnv = { LANGFUSE_PUBLIC_KEY: 'synthetic-langfuse-public', LANGFUSE_SECRET_KEY: 'synthetic-langfuse-secret',
    LANGFUSE_BASE_URL: 'https://langfuse.fixture.invalid/' };
  const restore = { serve: Deno.serve, getEnv: Deno.env.get, fetch: globalThis.fetch, info: console.info,
    warn: console.warn, error: console.error, now: Date.now, perf: performance.now };
  const runtimeHost = globalThis as { EdgeRuntime?: unknown };
  const lines: string[] = [];
  let time = START;
  let calls: string[] = [];
  let rows: Array<Record<string, unknown>> = [];
  let exports: Array<{ headers: Headers; body: string }> = [];
  let background: Array<Promise<unknown>> = [];
  let scenario = { cached: false, evidence: true, retrievalFails: false };
  let langfuse: (signal: AbortSignal) => Promise<Response> = () => Promise.resolve(new Response('{}'));

  Deno.env.get = (name: string) => env[name];
  Date.now = () => time;
  performance.now = () => time;
  runtimeHost.EdgeRuntime = { waitUntil: (task: Promise<unknown>) => { background.push(task); } };
  console.info = console.warn = console.error = (...args: unknown[]) => { lines.push(args.join(' ')); };
  globalThis.fetch = (async (input, init) => {
    const request = new Request(input, init);
    const path = new URL(request.url).pathname;
    if (request.url === LANGFUSE_URL) {
      exports.push({ headers: request.headers, body: await request.text() });
      return await langfuse(init!.signal!);
    }
    const body = request.method === 'GET' ? '' : await request.text();
    calls.push(`${request.method} ${request.url} ${body}`
      .replace(/[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[0-9a-f]{4}-[0-9a-f]{12}/g, 'uuid')
      .replace(/"created_at":"[^"]*"|created_at=gt\.[^& ]*/g, 'created_at'));
    if (request.url === GROQ_URL) {
      time += 30;
      const sent = JSON.parse(body);
      return isGrade(sent) ? graded(sent) : isCheck(sent) ? checked(sent)
        : new Response('synthetic-private-body', { status: 429 });
    }
    if (request.url === OPENROUTER_URL) {
      time += 40;
      return Response.json({ provider: 'DeepInfra', usage: { prompt_tokens: 900, completion_tokens: 40, cost: 0.0002 },
        choices: [{ message: { content: JSON.stringify({ status: 'answered', answer: ANSWER, sourceIds: ['chunk-1'] }) } }] });
    }
    if (path.endsWith('/check_rate_limit')) { time += 5; return Response.json({ allowed: true }); }
    if (path.endsWith('_cache_generation')) return Response.json(null);
    if (path.endsWith('/embed')) { time += 10; return Response.json({ embedding: [1, ...Array<number>(383).fill(0)] }); }
    if (path.endsWith('/match_documents_hybrid')) {
      time += 20;
      if (scenario.retrievalFails) return Response.json({ code: 'XX000', message: 'synthetic-private-db' }, { status: 500 });
      return Response.json(scenario.evidence ? [{ id: 1, content: 'synthetic-private-retrieved',
        source: 'profile-overview', lang: 'en', similarity: 0.99 }] : []);
    }
    if (path.endsWith('/chat_cache')) {
      if (request.method !== 'GET') return new Response(null, { status: 201 });
      time += 7;
      return Response.json(scenario.cached
        ? [{ answer: ANSWER, sources: ['profile-overview'], created_at: new Date(START).toISOString() }] : []);
    }
    if (path.endsWith('/chat_logs')) { rows.push(JSON.parse(body)); return new Response(null, { status: 201 }); }
    throw new Error(`Unexpected fixture request: ${request.method} ${path}`);
  }) as typeof fetch;

  async function boot(load: () => Promise<unknown>, extra: Record<string, string> = {}): Promise<Handler> {
    let handler: Handler | undefined;
    Deno.serve = ((callback: Handler) => { handler = callback; }) as typeof Deno.serve;
    Object.assign(env, { LANGFUSE_PUBLIC_KEY: '', LANGFUSE_SECRET_KEY: '', LANGFUSE_BASE_URL: '' }, extra);
    await load();
    return handler!;
  }

  // Answers as soon as the handler does; `settle` then drains the background work.
  async function send(handler: Handler, body: unknown, headers: Record<string, string> = {}) {
    time = START;
    calls = [];
    rows = [];
    exports = [];
    background = [];
    lines.length = 0;
    const token = crypto.randomUUID();
    const response = await handler(new Request(`${PORTFOLIO_ORIGIN}/functions/v1/chat`, {
      method: 'POST',
      headers: { origin: PORTFOLIO_ORIGIN, 'content-type': 'application/json', 'x-real-ip': IP,
        'x-session-token': token, ...headers },
      body: JSON.stringify(body),
    }));
    return { status: response.status, body: await response.text(), token, settle: () => Promise.all(background) };
  }

  type Attribute = { key: string; value: { stringValue: string } };
  type Span = { traceId: string; spanId: string; parentSpanId?: string; name: string; kind: number;
    startTimeUnixNano: string; endTimeUnixNano: string; attributes: Attribute[] };
  const offset = (nano: string) => Number(BigInt(nano) / 1_000_000n) - START;

  // Checks the envelope and ids, and returns the spans in a comparable shape.
  async function trace(token: string) {
    assert.equal(exports.length, 1, 'one export per row');
    assert.equal(rows.length, 1);
    const { headers, body } = exports[0];
    assert.equal(headers.get('authorization'),
      `Basic ${btoa('synthetic-langfuse-public:synthetic-langfuse-secret')}`);
    assert.equal(headers.get('x-langfuse-ingestion-version'), '4');
    const forbidden = ['synthetic-private', 'synthetic-groq-key', 'synthetic-openrouter-key', 'synthetic-service-key',
      'synthetic-anon-key', 'synthetic-langfuse', IP, token, 'chunk-1', 'ABOUT LUIS', await cacheKey(QUESTION, 'en')];
    if (rows[0].message_hash) forbidden.push(rows[0].message_hash as string);
    for (const text of forbidden) assert.equal(body.includes(text), false, text);

    const payload = JSON.parse(body);
    assert.deepEqual(Object.keys(payload), ['resourceSpans']);
    assert.equal(payload.resourceSpans.length, 1);
    const [{ resource, scopeSpans }] = payload.resourceSpans;
    assert.deepEqual(resource, { attributes: [{ key: 'service.name', value: { stringValue: 'portfolio-chat' } }] });
    assert.deepEqual(scopeSpans.map((scope: { scope: unknown }) => scope.scope), [{ name: 'portfolio-chat' }]);
    const spans: Span[] = scopeSpans[0].spans;
    const [root] = spans;
    assert.match(root.traceId, /^[0-9a-f]{32}$/);
    if (rows[0].diagnostic_id) assert.equal(root.traceId, (rows[0].diagnostic_id as string).replaceAll('-', ''));
    assert.equal(new Set(spans.map(span => span.spanId)).size, spans.length);
    return spans.map((span, index) => {
      assert.match(span.spanId, /^[0-9a-f]{16}$/);
      assert.equal(span.traceId, root.traceId);
      assert.equal(span.kind, 1);
      assert.equal(span.parentSpanId, index ? root.spanId : undefined);
      return { name: span.name, at: [offset(span.startTimeUnixNano), offset(span.endTimeUnixNano)],
        attributes: Object.fromEntries(span.attributes.map(({ key, value }) => [key, value.stringValue])) };
    });
  }
  const names = (spans: Array<{ name: string }>) => spans.map(span => span.name);
  const question = { message: QUESTION, lang: 'en' };

  try {
    const plain = await boot(() => import('./index.ts?langfuse-off'));
    const traced = await boot(() => import('./index.ts?langfuse-on'), langfuseEnv);

    await t.step('answered with a fallback attempt: the full payload', async () => {
      const result = await send(traced, question);
      await result.settle();
      assert.equal(result.status, 200);
      const spans = await trace(result.token);
      const common = {
        'langfuse.environment': 'production', 'langfuse.trace.name': 'chat',
        'langfuse.trace.metadata.traffic': 'visitor', 'langfuse.trace.metadata.outcome': 'answered',
        'langfuse.trace.metadata.lang': 'en',
        'langfuse.trace.metadata.diagnostic_id': rows[0].diagnostic_id as string,
        'langfuse.trace.metadata.chunks_retrieved': '1', 'langfuse.trace.metadata.cited_count': '1',
        'langfuse.trace.metadata.stage': 'check',
      };
      const step = (name: string, from: number, to: number) =>
        ({ name, at: [from, to], attributes: { ...common, 'langfuse.observation.type': 'span' } });
      const attempt = (from: number, to: number, attributes: Record<string, string>) => ({ name: 'model_attempt',
        at: [from, to], attributes: { ...common, 'langfuse.observation.type': 'generation',
          'langfuse.observation.model.name': 'openai/gpt-oss-120b', ...attributes } });
      assert.deepEqual(spans, [
        step('chat', 0, 172),
        step('rate_limit', 0, 5),
        step('cache_lookup', 5, 12),
        step('embedding', 12, 22),
        step('retrieval', 22, 42),
        attempt(42, 72, { 'langfuse.observation.metadata.provider': 'groq',
          'langfuse.observation.metadata.outcome': 'answered', 'langfuse.observation.metadata.http_status': '200',
          'langfuse.observation.metadata.step': 'grade' }),
        attempt(72, 102, { 'langfuse.observation.level': 'WARNING',
          'langfuse.observation.status_message': 'rate_limited', 'langfuse.observation.metadata.provider': 'groq',
          'langfuse.observation.metadata.outcome': 'rate_limited',
          'langfuse.observation.metadata.http_status': '429', 'langfuse.observation.metadata.step': 'answer' }),
        attempt(102, 142, { 'langfuse.observation.usage_details': '{"input":900,"output":40}',
          'langfuse.observation.cost_details': '{"total":0.0002}',
          'langfuse.observation.metadata.provider': 'openrouter',
          'langfuse.observation.metadata.upstream': 'DeepInfra', 'langfuse.observation.metadata.outcome': 'answered',
          'langfuse.observation.metadata.http_status': '200', 'langfuse.observation.metadata.step': 'answer' }),
        attempt(142, 172, { 'langfuse.observation.metadata.provider': 'groq',
          'langfuse.observation.metadata.outcome': 'answered', 'langfuse.observation.metadata.http_status': '200',
          'langfuse.observation.metadata.step': 'check' }),
      ]);
      // S22: the texts are in the row; trace() above found none of them in the export.
      assert.equal((rows[0].decision as { reply: string }).reply, ANSWER);
      assert.equal(lines.join('\n').includes('synthetic-private'), false);
    });

    await t.step('cache hit', async () => {
      scenario = { cached: true, evidence: true, retrievalFails: false };
      const result = await send(traced, question);
      await result.settle();
      const spans = await trace(result.token);
      assert.deepEqual(names(spans), ['chat', 'rate_limit', 'cache_lookup']);
      assert.equal(spans[0].attributes['langfuse.trace.metadata.outcome'], 'cache_hit');
      assert.equal(spans[0].attributes['langfuse.observation.level'], undefined);
    });

    await t.step('no evidence', async () => {
      scenario = { cached: false, evidence: false, retrievalFails: false };
      const result = await send(traced, question);
      await result.settle();
      const spans = await trace(result.token);
      assert.deepEqual(names(spans), ['chat', 'rate_limit', 'cache_lookup', 'embedding', 'retrieval']);
      assert.equal(spans[0].attributes['langfuse.trace.metadata.outcome'], 'no_evidence');
    });

    await t.step('HTTP 500 is an ERROR', async () => {
      scenario = { cached: false, evidence: true, retrievalFails: true };
      const result = await send(traced, question);
      await result.settle();
      assert.equal(result.status, 500);
      const [root, ...children] = await trace(result.token);
      assert.deepEqual(names(children), ['rate_limit', 'cache_lookup', 'embedding', 'retrieval']);
      assert.deepEqual([root.attributes['langfuse.observation.level'],
        root.attributes['langfuse.observation.status_message']], ['ERROR', 'retrieval_error']);
    });

    await t.step('widget report is an ERROR', async () => {
      const result = await send(traced, { report: 'timeout', message: QUESTION });
      await result.settle();
      assert.equal(result.status, 204);
      const spans = await trace(result.token);
      assert.deepEqual(names(spans), ['chat', 'rate_limit']);
      assert.equal(spans[0].attributes['langfuse.observation.level'], 'ERROR');
      assert.equal(spans[0].attributes['langfuse.trace.metadata.outcome'], 'client_timeout');
      assert.equal(spans[0].attributes['langfuse.trace.metadata.lang'], undefined);
    });

    await t.step('evaluation traffic goes to its own environment', async () => {
      scenario = { cached: true, evidence: true, retrievalFails: false };
      const result = await send(traced, question, { 'x-chat-traffic': 'eval' });
      await result.settle();
      for (const span of await trace(result.token)) {
        assert.equal(span.attributes['langfuse.environment'], 'evaluation');
      }
    });

    await t.step('keys absent send nothing; provider and Supabase calls are identical', async () => {
      for (const next of [
        { cached: false, evidence: true, retrievalFails: false },
        { cached: true, evidence: true, retrievalFails: false },
        { cached: false, evidence: true, retrievalFails: true },
      ]) {
        scenario = next;
        const off = await send(plain, question);
        await off.settle();
        const before = { status: off.status, body: off.body, calls: [...calls].sort() };
        assert.equal(exports.length, 0);
        const on = await send(traced, question);
        await on.settle();
        assert.equal(exports.length, 1);
        assert.deepEqual({ status: on.status, body: on.body, calls: [...calls].sort() }, before);
      }
    });

    await t.step('a failing, unauthorised or hung Langfuse changes neither the response nor the row', async () => {
      scenario = { cached: false, evidence: true, retrievalFails: false };
      const observe = async (handler: Handler) => {
        const result = await send(handler, question);
        const answeredAt = time - START;
        const response = [result.status, result.body, answeredAt];
        await result.settle();
        const { session_token: _token, diagnostic_id: _id, ...row } = rows[0];
        return { response, row };
      };
      const baseline = await observe(plain);
      for (const [fake, reason] of [
        [() => Promise.reject(new Error('synthetic-private-network')), 'network'],
        [() => Promise.resolve(new Response('synthetic-private-body', { status: 401 })), '401'],
        // Never answers: only the 3 s limit ends it, after the response.
        [(signal: AbortSignal) => new Promise<Response>((_resolve, reject) => {
          signal.addEventListener('abort', () => reject(signal.reason));
        }), 'timeout'],
      ] as const) {
        langfuse = fake;
        assert.deepEqual(await observe(traced), baseline, reason);
        assert.deepEqual(lines.filter(line => line.includes('langfuse')), [`[chat] langfuse export failed: ${reason}`]);
        assert.equal(lines.join('\n').includes('synthetic-private'), false);
      }
    });
  } finally {
    Deno.serve = restore.serve;
    Deno.env.get = restore.getEnv;
    Date.now = restore.now;
    performance.now = restore.perf;
    delete runtimeHost.EdgeRuntime;
    globalThis.fetch = restore.fetch;
    console.info = restore.info;
    console.warn = restore.warn;
    console.error = restore.error;
  }
});

Deno.test('local re-ranking: the model reads the re-ranked pool, and a failing chain changes no answer', async (t) => {
  const POOL = Array.from({ length: 8 }, (_, i) =>
    ({ id: i + 1, content: `pool-chunk-${i}`, source: 'profile-overview', lang: 'en', similarity: 0.99 }));
  const env: Record<string, string> = {
    ...ENV_FIXTURE, VOYAGE_API_KEY: 'synthetic-voyage-key', OPENROUTER_API_KEY: 'synthetic-openrouter-key',
  };
  const restore = { serve: Deno.serve, getEnv: Deno.env.get, fetch: globalThis.fetch, info: console.info,
    warn: console.warn };
  const warnings: string[] = [];
  const telemetry: Array<Record<string, unknown>> = [];
  const reranks: string[] = [];
  const unexpected: string[] = [];
  const matchCounts: number[] = [];
  let handler: Handler | undefined;
  let logged = Promise.withResolvers<Record<string, unknown>>();
  let pool = POOL;
  let cached: Answer | undefined;
  let prompt = '';
  let cacheWrites = 0;
  let grades = 0;
  let voyage: () => Response;
  let openrouter: () => Response;
  // Best first: 7, 6, ... 0.
  const reversed = POOL.map((_, index) => ({ index, relevance_score: index / 10 }));

  Deno.serve = ((callback: Handler) => { handler = callback; }) as typeof Deno.serve;
  Deno.env.get = (name: string) => env[name];
  console.info = (line?: unknown) => { telemetry.push(JSON.parse(String(line))); };
  console.warn = (...args: unknown[]) => { warnings.push(args.join(' ')); };
  globalThis.fetch = (async (input, init) => {
    const request = new Request(input, init);
    const path = new URL(request.url).pathname;
    if (request.url === VOYAGE_RERANK_URL) { reranks.push('voyage'); return voyage(); }
    if (request.url === RERANK_URL) { reranks.push('openrouter'); return openrouter(); }
    if (request.url === GROQ_URL) {
      const body = await request.json();
      if (isGrade(body)) { grades++; return graded(body); }
      if (isCheck(body)) return checked(body);
      prompt = body.messages[0].content;
      return Response.json({ choices: [{ message: { content: JSON.stringify({
        status: 'answered', answer: 'A fixture answer.', sourceIds: ['chunk-1'],
      }) } }] });
    }
    if (path.endsWith('/check_rate_limit')) return Response.json({ allowed: true });
    if (path.endsWith('_cache_generation')) return Response.json(null);
    if (path.endsWith('/current_corpus_version')) return Response.json('1f9b3995087b');
    if (path.endsWith('/embed')) return Response.json({ embedding: [1, ...Array<number>(383).fill(0)] });
    if (path.endsWith('/match_documents_hybrid')) {
      matchCounts.push((await request.json()).match_count);
      return Response.json(pool);
    }
    if (path.endsWith('/chat_cache')) {
      if (request.method === 'GET') return Response.json(cached ? [cached] : []);
      cacheWrites++;
      return new Response(null, { status: 201 });
    }
    if (path.endsWith('/chat_logs')) {
      logged.resolve(await request.json());
      return new Response(null, { status: 201 });
    }
    unexpected.push(path);
    throw new Error(`Unexpected fixture request: ${request.method} ${path}`);
  }) as typeof fetch;

  async function ask() {
    logged = Promise.withResolvers();
    reranks.length = warnings.length = telemetry.length = 0;
    prompt = '';
    cacheWrites = grades = 0;
    const response = await handler!(new Request(`${PORTFOLIO_ORIGIN}/functions/v1/chat`, {
      method: 'POST',
      headers: { origin: PORTFOLIO_ORIGIN, 'content-type': 'application/json', 'x-session-token': crypto.randomUUID() },
      body: JSON.stringify({ message: 'What is the profile?', lang: 'en' }),
    }));
    const body = await response.json();
    const timer = setTimeout(() => logged.reject(new Error('Missing chat audit write')), 1000);
    try {
      return { status: response.status, body, row: await logged.promise };
    } finally {
      clearTimeout(timer);
    }
  }
  // The facts only: the sentences that answer are listed again after them, as "- ...".
  const inPrompt = () => prompt.match(/^pool-chunk-\d/gm)?.map(found => Number(found.at(-1)));

  try {
    await import('./index.ts?rerank');

    await t.step('the re-ranked order reaches the model prompt', async () => {
      voyage = () => Response.json({ data: reversed, usage: { total_tokens: 10 } });
      const result = await ask();
      assert.equal(result.status, 200);
      assert.equal(matchCounts.at(-1), 40);
      assert.deepEqual(reranks, ['voyage']);
      assert.deepEqual(inPrompt(), [7, 6, 5, 4, 3, 2]);
      assert.equal(result.row.chunks_retrieved, 6);
      const trace = result.row.retrieval as { topScore: number; candidates: Array<Record<string, unknown>> };
      assert.equal(trace.topScore, 0.7);
      assert.deepEqual(trace.candidates.map(c => [c.search, c.rerank, c.score, c.approved, c.cited]),
        [[1, 8, 0, undefined, undefined], [2, 7, 0.1, undefined, undefined], [3, 6, 0.2, true, false],
          [4, 5, 0.3, true, false], [5, 4, 0.4, true, false], [6, 3, 0.5, true, false], [7, 2, 0.6, true, false],
          [8, 1, 0.7, true, true]]);
      assert.equal(cacheWrites, 1);
      assert.deepEqual(warnings, []);
    });

    await t.step('a Voyage 429 is answered by OpenRouter without a warning', async () => {
      voyage = () => new Response('synthetic-private-body', { status: 429 });
      openrouter = () => Response.json({ results: reversed, usage: { total_tokens: 10, cost: 0.0002 } });
      assert.equal((await ask()).status, 200);
      assert.deepEqual(reranks, ['voyage', 'openrouter']);
      assert.deepEqual(inPrompt(), [7, 6, 5, 4, 3, 2]);
      assert.deepEqual(warnings, []);
    });

    await t.step('when every re-ranker fails, the answer is 200 from the retrieval order', async () => {
      openrouter = () => new Response('synthetic-private-body', { status: 500 });
      const result = await ask();
      assert.deepEqual([result.status, result.body.answer], [200, 'A fixture answer.']);
      assert.deepEqual(inPrompt(), [0, 1, 2, 3, 4, 5]);
      assert.equal(result.row.chunks_retrieved, 6);
      assert.equal(cacheWrites, 0, 'A weaker answer must not be served for days');
      assert.deepEqual(warnings, ['[chat] rerank failed: http_error 429', '[chat] rerank failed: http_error 500']);
    });

    await t.step('below the threshold no re-ranker is called', async () => {
      pool = POOL.map(row => ({ ...row, similarity: 0.5 }));
      const result = await ask();
      assert.equal(result.body.answer, FALLBACK.en);
      assert.deepEqual([grades, cacheWrites], [0, 1]);
      assert.equal(result.row.chunks_retrieved, 0);
      assert.equal(telemetry.find(event => event.event === 'chat_response')?.retrievedCount, 6);
      assert.deepEqual(reranks, []);
      pool = POOL;
    });

    await t.step('a best re-rank score below the cut sends the fixed "no" without calling a model', async () => {
      const scored = (best: number) => () =>
        Response.json({ data: POOL.map((_, index) => ({ index, relevance_score: index ? 0.1 : best })) });
      voyage = scored(0.32);
      const cut = await ask();
      assert.deepEqual([cut.body, cut.row.outcome, grades, prompt, cacheWrites],
        [{ answer: FALLBACK.en, sources: [] }, 'no_evidence', 0, '', 1]);
      assert.equal(cut.row.stage, 'rerank_cut');
      voyage = scored(0.33);
      const kept = await ask();
      assert.deepEqual([kept.body.answer, grades], ['A fixture answer.', 1]);
    });

    await t.step('a cache hit calls no re-ranker', async () => {
      cached = { answer: 'Cached.', sources: ['profile-overview'], created_at: new Date().toISOString() };
      const result = await ask();
      assert.deepEqual(result.body, { answer: 'Cached.', sources: ['profile-overview'] });
      assert.equal(result.row.outcome, 'cache_hit');
      assert.deepEqual(reranks, []);
    });
    assert.deepEqual(unexpected, []);
  } finally {
    Deno.serve = restore.serve;
    Deno.env.get = restore.getEnv;
    globalThis.fetch = restore.fetch;
    console.info = restore.info;
    console.warn = restore.warn;
  }
});

Deno.test('local conversation memory: a follow-up runs the pipeline on the standalone question', async (t) => {
  const FOLLOW_UP = 'synthetic-private-follow-up and how long?';
  const STANDALONE = 'synthetic-private-standalone How long did Cronix take?';
  const HISTORY = [{ question: 'synthetic-private-earlier', answer: 'synthetic-private-earlier-answer' }];
  const LANGFUSE_URL = 'https://langfuse.fixture.invalid/api/public/otel/v1/traces';
  const env: Record<string, string> = {
    ...ENV_FIXTURE, OPENROUTER_API_KEY: 'synthetic-openrouter-key', VOYAGE_API_KEY: 'synthetic-voyage-key',
    LANGFUSE_PUBLIC_KEY: 'synthetic-public', LANGFUSE_SECRET_KEY: 'synthetic-secret',
    LANGFUSE_BASE_URL: 'https://langfuse.fixture.invalid',
  };
  const restore = { serve: Deno.serve, getEnv: Deno.env.get, fetch: globalThis.fetch, info: console.info,
    warn: console.warn };
  const runtimeHost = globalThis as { EdgeRuntime?: unknown };
  const lines: string[] = [];
  const background: Array<Promise<unknown>> = [];
  let handler: Handler | undefined;
  // What each step of the pipeline received.
  let seen: Record<string, string[]>;
  let rows: Array<Record<string, unknown>> = [];
  let exports: string[] = [];
  let groqRewrite: () => Response;
  let openrouterRewrite: () => Response;

  const rewrite = (question: string) =>
    Response.json({ choices: [{ message: { content: JSON.stringify({ question }) } }] });
  const note = (step: string, value: string) => (seen[step] ??= []).push(value);

  Deno.serve = ((callback: Handler) => { handler = callback; }) as typeof Deno.serve;
  Deno.env.get = (name: string) => env[name];
  runtimeHost.EdgeRuntime = { waitUntil: (task: Promise<unknown>) => { background.push(task); } };
  console.info = console.warn = (...args: unknown[]) => { lines.push(args.join(' ')); };
  globalThis.fetch = (async (input, init) => {
    const request = new Request(input, init);
    const url = new URL(request.url);
    const path = url.pathname;
    if (request.url === LANGFUSE_URL) { exports.push(await request.text()); return new Response('{}'); }
    if (request.url === GROQ_URL || request.url === OPENROUTER_URL) {
      const body = await request.json();
      if (body.response_format?.json_schema?.name === 'standalone_question') {
        note('rewrite', JSON.parse(body.messages[1].content).last_message);
        return request.url === GROQ_URL ? groqRewrite() : openrouterRewrite();
      }
      assert.equal(JSON.stringify(body).includes('synthetic-private-earlier'), false, 'the models see no history');
      if (isGrade(body)) {
        note('grade', body.messages.at(-1).content);
        return graded(body);
      }
      if (isCheck(body)) {
        note('check', body.messages.at(-1).content);
        return checked(body);
      }
      note('generation', body.messages.at(-1).content);
      return Response.json({ choices: [{ message: { content: JSON.stringify({
        status: 'answered', answer: 'A fixture answer.', sourceIds: ['chunk-1'],
      }) } }] });
    }
    if (request.url === VOYAGE_RERANK_URL) {
      note('rerank', (await request.json()).query);
      return Response.json({ data: [{ index: 0, relevance_score: 1 }, { index: 1, relevance_score: 0 }] });
    }
    if (path.endsWith('/check_rate_limit')) return Response.json({ allowed: true });
    if (path.endsWith('_cache_generation')) return Response.json(null);
    if (path.endsWith('/embed')) {
      note('embedding', (await request.json()).input);
      return Response.json({ embedding: [1, ...Array<number>(383).fill(0)] });
    }
    if (path.endsWith('/match_documents_hybrid')) {
      note('retrieval', (await request.json()).query_text);
      return Response.json([1, 2].map(id =>
        ({ id, content: 'A fixture fact to quote.', source: 'profile-overview', lang: 'en', similarity: 0.99 })));
    }
    if (path.endsWith('/chat_cache')) {
      if (request.method === 'GET') {
        note('cacheRead', url.searchParams.get('cache_key')!.replace(/^eq\./, ''));
        return Response.json([]);
      }
      note('cacheWrite', (await request.json()).cache_key);
      return new Response(null, { status: 201 });
    }
    if (path.endsWith('/chat_logs')) { rows.push(await request.json()); return new Response(null, { status: 201 }); }
    throw new Error(`Unexpected fixture request: ${request.method} ${path}`);
  }) as typeof fetch;

  async function ask(body: Record<string, unknown>) {
    seen = {};
    rows = [];
    exports = [];
    lines.length = 0;
    const response = await handler!(new Request(`${PORTFOLIO_ORIGIN}/functions/v1/chat`, {
      method: 'POST',
      headers: { origin: PORTFOLIO_ORIGIN, 'content-type': 'application/json', 'x-session-token': crypto.randomUUID() },
      body: JSON.stringify(body),
    }));
    const answer = await response.json();
    await Promise.all(background);
    assert.deepEqual([response.status, answer.answer], [200, 'A fixture answer.']);
    assert.equal(rows.length, 1);
    return rows[0];
  }
  const everyStep = async (question: string) => ({
    embedding: [question], retrieval: [question], rerank: [question], grade: [`QUESTION\n${question}`], generation: [question],
    check: [`QUESTION\n${question}\n\nSTATEMENT 0: A fixture answer.`],
    cacheRead: [await cacheKey(question, 'en')], cacheWrite: [await cacheKey(question, 'en')],
  });
  const assertNoText = () => {
    for (const out of [lines.join('\n'), exports.join('\n')]) assert.equal(out.includes('synthetic-private'), false);
  };
  const rewriteWarnings = () => lines.filter(line => line.includes('rewrite failed'));
  const followUp = { message: FOLLOW_UP, lang: 'en', history: HISTORY };

  try {
    await import('./index.ts?memory');

    await t.step('the standalone question reaches every step, and the row keeps both texts', async () => {
      groqRewrite = () => rewrite(STANDALONE);
      const row = await ask(followUp);
      assert.deepEqual(seen, { rewrite: [FOLLOW_UP], ...await everyStep(STANDALONE) });
      assert.deepEqual([row.question, row.standalone_question], [FOLLOW_UP, STANDALONE]);
      assert.equal(row.message_hash, await sha256hex(FOLLOW_UP));
      assert.match(exports[0], /"name":"rewrite"/);
      const { reply, rewrite: rewrites, rerank } = row.decision as {
        reply: string; rewrite: Array<{ outcome: string }>; rerank: Array<{ outcome: string }> };
      assert.deepEqual([reply, rewrites.map(a => a.outcome), rerank.map(a => a.outcome)],
        ['A fixture answer.', ['rewritten'], ['reranked']]);
      assert.deepEqual(rewriteWarnings(), []);
      assertNoText();
    });

    await t.step('NUL is stripped from the stored standalone question', async () => {
      groqRewrite = () => rewrite('How long\0 was it?');
      assert.equal((await ask(followUp)).standalone_question, 'How long was it?');
    });

    await t.step('no history or a malformed one: no extra call, no new column', async () => {
      for (const history of [undefined, [], 'x', { question: 'q' }, [{ question: '', answer: 'a' }], null]) {
        const row = await ask({ message: FOLLOW_UP, lang: 'en', ...(history === undefined ? {} : { history }) });
        assert.deepEqual(seen, await everyStep(FOLLOW_UP), JSON.stringify(history));
        assert.equal('standalone_question' in row, false);
      }
    });

    await t.step('an unchanged question is cached and adds no column', async () => {
      groqRewrite = () => rewrite(FOLLOW_UP);
      const row = await ask(followUp);
      assert.deepEqual(seen, { rewrite: [FOLLOW_UP], ...await everyStep(FOLLOW_UP) });
      assert.equal('standalone_question' in row, false);
    });

    await t.step('a Groq 429 that OpenRouter resolves is not warned', async () => {
      groqRewrite = () => new Response('synthetic-private-body', { status: 429 });
      openrouterRewrite = () => rewrite(STANDALONE);
      assert.equal((await ask(followUp)).standalone_question, STANDALONE);
      assert.deepEqual(rewriteWarnings(), []);
    });

    await t.step('a failed rewrite answers with the original and is not cached', async () => {
      groqRewrite = () => new Response('synthetic-private-body', { status: 429 });
      openrouterRewrite = () => new Response('synthetic-private-body', { status: 500 });
      const row = await ask(followUp);
      const { cacheWrite: _write, ...expected } = await everyStep(FOLLOW_UP);
      assert.deepEqual(seen, { rewrite: [FOLLOW_UP, FOLLOW_UP], ...expected });
      assert.equal('standalone_question' in row, false);
      assert.deepEqual(rewriteWarnings(),
        ['[chat] rewrite failed: http_error 429', '[chat] rewrite failed: http_error 500']);
      assertNoText();
    });

    await t.step('a follow-up too short to show its language gets the one of the standalone question', async () => {
      const standalone = '¿Con quién hizo Luis el proyecto Cronix?';
      groqRewrite = () => rewrite(standalone);
      const row = await ask({ ...followUp, message: '¿con quién?' });
      assert.deepEqual(seen.cacheRead, [await cacheKey(standalone, 'es')]);
      assert.equal(row.lang, 'es');
    });
  } finally {
    Deno.serve = restore.serve;
    Deno.env.get = restore.getEnv;
    delete runtimeHost.EdgeRuntime;
    globalThis.fetch = restore.fetch;
    console.info = restore.info;
    console.warn = restore.warn;
  }
});
