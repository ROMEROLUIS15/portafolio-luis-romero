/**
 * Edge Function — unit + property-based tests
 * Feature: portfolio-conversational-agent
 *
 * Run: deno test --config supabase/functions/deno.json --allow-env --allow-net \
 *        supabase/functions/chat/chat.test.ts
 *
 * These tests import the chat logic directly. Nothing is reimplemented here:
 * an earlier version of this file kept private copies of isValidMessage,
 * buildSystemPrompt and friends, which silently drifted from the real code (a
 * 500-char limit against the real 1000, assertions against a system prompt that
 * had been rewritten). Those tests passed while verifying dead code.
 */

// @ts-ignore — fast-check via esm.sh
import fc from 'https://esm.sh/fast-check@3.20.0';
import {
  assert,
  assertEquals,
  assertNotEquals,
  assertMatch,
  assertRejects,
  assertStringIncludes,
} from 'https://deno.land/std@0.224.0/assert/mod.ts';

import {
  BUSY_MESSAGE,
  GROQ_MAX_TOKENS,
  GROQ_URL,
  buildProviders,
  normalizeHistory,
  rewriteQuestion,
  GROQ_REASONING_EFFORT,
  OPENROUTER_URL,
  REWRITE_PROMPT,
  callLlmWithFallback,
  GROQ_MODELS,
  GroqEmptyCompletionError,
  GroqRateLimitError,
  FALLBACK,
  OFF_TOPIC_MESSAGE,
  MAX_CHUNK_CHARS,
  MAX_MESSAGE_LENGTH,
  OPENROUTER_MODELS,
  META_PREFIXES,
  SIMILARITY_THRESHOLD,
  buildAllowedOrigins,
  buildCorsHeaders,
  buildSystemPrompt,
  stripChunkIds,
  CHAT_SOURCE,
  cacheKey,
  callGroqWithFallback,
  checkRateLimitWithRpc,
  isClientReportKind,
  isOriginAllowed,
  isValidMessage,
  isValidUUIDv4,
  normalizeLang,
  normalizeMessage,
  resolveEmbedding,
  resolveTraffic,
  skipsCache,
  runInBackground,
  retrieveClosestChunks,
  retrieveHybridChunks,
  SECOND_LOOK_COUNT,
  CRITERIA_SOURCE,
  sha256hex,
  shouldCacheAnswer,
  shouldUseFallback,
  stripMarkdown,
  stripMetaPrefix,
  type ChunkResult,
  type LlmAttempt,
  RERANK_ATTEMPT_TIMEOUT_MS,
  RERANK_MODEL,
  RERANK_POOL,
  RERANK_TIMEOUT_MS,
  RERANK_URL,
  VOYAGE_RERANK_MODEL,
  VOYAGE_RERANK_URL,
  buildRerankers,
  InvalidLlmResponseError,
  rerankChunks,
  rerankWarnings,
} from './lib.ts';
import { AVAILABILITY, GROUNDING } from './eval-cases.ts';
import { REPHRASED } from './eval-rephrased.ts';
import { UNSEEN_MESSAGES } from './language-cases.ts';
import { resolveMessageLang } from './language.ts';
import { answerQuestion, answerWithSecondLook, emitChatModelAttempt, generateStructuredChatAnswer } from './structured-answer.ts';

// ─── Fixtures ─────────────────────────────────────────────────────────────────

function chunk(similarity: number, overrides: Partial<ChunkResult> = {}): ChunkResult {
  return {
    id: 1n,
    content: 'Luis Romero is an AI Engineer.',
    source: 'cv.md',
    lang: 'en',
    similarity,
    ...overrides,
  };
}

/** Builds a fetch stub that replays a queued response per call, recording models. */
function stubFetch(
  queue: Array<{ status: number; body: unknown }>
): { fetchImpl: typeof fetch; modelsCalled: string[] } {
  const modelsCalled: string[] = [];
  let i = 0;

  const fetchImpl = ((_url: string | URL | Request, init?: RequestInit) => {
    modelsCalled.push(JSON.parse(String(init?.body)).model);
    const next = queue[i++];
    if (!next) throw new Error('stubFetch: more calls than queued responses');
    return Promise.resolve(
      new Response(JSON.stringify(next.body), { status: next.status })
    );
  }) as unknown as typeof fetch;

  return { fetchImpl, modelsCalled };
}

const okBody = (content: string) => ({
  choices: [{ message: { content }, finish_reason: 'stop' }],
});

// ─── Property 1: message validation ───────────────────────────────────────────

Deno.test('Property 1 — Messages outside 1..MAX_MESSAGE_LENGTH are rejected', () => {
  assertEquals(isValidMessage(''), false);
  assertEquals(isValidMessage('a'.repeat(MAX_MESSAGE_LENGTH + 1)), false);
  assertEquals(isValidMessage(undefined), false);
  assertEquals(isValidMessage(null), false);
  assertEquals(isValidMessage(42), false);

  fc.assert(
    fc.property(
      fc.string({ minLength: MAX_MESSAGE_LENGTH + 1, maxLength: MAX_MESSAGE_LENGTH + 200 }),
      (tooLong) => assertEquals(isValidMessage(tooLong), false)
    ),
    { numRuns: 50 }
  );
});

Deno.test('Property 1 — Messages of 1..MAX_MESSAGE_LENGTH chars are accepted', () => {
  // Boundary: the real limit is 1000, not the 500 the old test asserted.
  assertEquals(isValidMessage('a'), true);
  assertEquals(isValidMessage('a'.repeat(MAX_MESSAGE_LENGTH)), true);

  fc.assert(
    fc.property(
      fc.string({ minLength: 1, maxLength: MAX_MESSAGE_LENGTH }),
      (msg) => assertEquals(isValidMessage(msg), true)
    ),
    { numRuns: 100 }
  );
});

// ─── Property 3: session token validation ─────────────────────────────────────

Deno.test('Property 3 — Invalid session tokens rejected', () => {
  for (const bad of ['', 'not-a-uuid', '123', null, undefined,
    '00000000-0000-0000-0000-000000000000']) {
    assertEquals(isValidUUIDv4(bad as string), false, `should reject: ${bad}`);
  }
});

Deno.test('Property 3 — Valid UUID v4 tokens accepted', () => {
  fc.assert(
    fc.property(fc.uuidV(4), (id: string) => assertEquals(isValidUUIDv4(id), true)),
    { numRuns: 100 }
  );
});

// ─── Property 4: retrieval threshold ──────────────────────────────────────────

Deno.test('Property 4 — Empty or low-similarity chunks trigger fallback', () => {
  assertEquals(shouldUseFallback([]), true);

  fc.assert(
    fc.property(
      fc.array(fc.double({ min: 0, max: SIMILARITY_THRESHOLD - 0.0001, noNaN: true }),
        { minLength: 1, maxLength: 5 }),
      (sims) => assertEquals(shouldUseFallback(sims.map((s) => chunk(s))), true)
    ),
    { numRuns: 100 }
  );
});

Deno.test('Property 4 — Any chunk at or above the threshold reaches the LLM', () => {
  fc.assert(
    fc.property(
      fc.array(fc.double({ min: 0, max: 1, noNaN: true }), { minLength: 0, maxLength: 4 }),
      fc.double({ min: SIMILARITY_THRESHOLD, max: 1, noNaN: true }),
      (noise, strong) => {
        const chunks = [...noise, strong].map((s) => chunk(s));
        assertEquals(shouldUseFallback(chunks), false);
      }
    ),
    { numRuns: 100 }
  );
});

// ─── Property 5 & 6: system prompt ────────────────────────────────────────────

Deno.test('Property 5 — System prompt language matches request lang', () => {
  const chunks = [chunk(0.9)];
  assertStringIncludes(buildSystemPrompt(chunks, 'es'), 'Responde siempre en español');
  assertStringIncludes(buildSystemPrompt(chunks, 'en'), 'Always respond in English');
});

Deno.test('Property 6 — System prompt always restricts the agent to Luis Romero', () => {
  fc.assert(
    fc.property(
      fc.constantFrom<'es' | 'en'>('es', 'en'),
      fc.array(fc.string({ maxLength: 80 }), { minLength: 1, maxLength: 4 }),
      (lang, contents) => {
        const prompt = buildSystemPrompt(contents.map((c) => chunk(0.9, { content: c })), lang);
        assertStringIncludes(prompt, 'Luis Romero');
        assertMatch(prompt, /NUNCA inventes|NEVER invent/);
      }
    ),
    { numRuns: 50 }
  );
});

Deno.test('system prompt — a question about how Luis would work is answered from what he did, naming where', () => {
  const es = buildSystemPrompt([chunk(0.9)], 'es');
  assertMatch(es, /qué haría Luis.*lo que ya hizo.*nombrando el proyecto o la empresa.*lo que haría lo dices como propuesta/);
  assertMatch(es, /nunca atribuyas a uno lo que abajo pertenece a otro/);
  const en = buildSystemPrompt([chunk(0.9)], 'en');
  assertMatch(en, /what Luis would do.*what he already did.*naming the project or company.*what he would do as a proposal/);
  assertMatch(en, /never credit one with what belongs to another below/);
});

Deno.test('system prompt — nothing is inferred, assumed from the question or compared', () => {
  const es = buildSystemPrompt([chunk(0.9)], 'es');
  assertMatch(es, /No lo deduzcas de su stack ni de sus proyectos/);
  assertMatch(es, /Lo que la pregunta da por hecho no es un dato/);
  assertMatch(es, /por qué elegirlo a él.*no compares con nadie/);
  const en = buildSystemPrompt([chunk(0.9)], 'en');
  assertMatch(en, /Do not infer it from his stack or his projects/);
  assertMatch(en, /What the question takes for granted is not a fact/);
  assertMatch(en, /why to choose him.*do not compare him with anyone/);
});

Deno.test('system prompt — a project named in the question gets its own section, apart from the others', () => {
  const chunks = [
    chunk(0.9, { content: '### Backend Developer | Complexity\nRLS FACT' }),
    chunk(0.9, { content: '### CMMS Hidrobombas Mérida - AI Engineer / Backend\nK6 FACT' }),
    chunk(0.9, { content: 'Cronix tests_total: 2104', source: 'cronix-stats.json' }),
  ];
  for (const [lang, question, about, others] of [
    ['es', '¿Es seguro hidrobombas?', 'DATOS DE CMMS Hidrobombas Mérida', 'nada de esto describe a CMMS Hidrobombas Mérida'],
    ['en', 'Is Hidrobombas secure?', 'FACTS ABOUT CMMS Hidrobombas Mérida', 'none of this describes CMMS Hidrobombas Mérida'],
  ] as const) {
    const prompt = buildSystemPrompt(chunks, lang, question);
    const order = [about, '[2] (', 'K6 FACT', others, 'RLS FACT', 'tests_total'].map(s => prompt.indexOf(s));
    assertEquals(order.includes(-1), false);
    assertEquals(order, order.toSorted((a, b) => a - b));
  }
  const both = buildSystemPrompt(chunks, 'en', 'Compare Cronix and Hidrobombas');
  assertStringIncludes(both, 'FACTS ABOUT CMMS Hidrobombas Mérida');
  assertStringIncludes(both, 'FACTS ABOUT Cronix');
  assertStringIncludes(both, 'none of this describes CMMS Hidrobombas Mérida or Cronix');
  for (const question of ['How would he secure an API?', '']) {
    assertEquals(buildSystemPrompt(chunks, 'en', question).includes('FACTS ABOUT CMMS'), false);
  }
});

Deno.test('system prompt — a generic word in a project name does not select it', () => {
  const voice = [chunk(0.9, { content: '### Voice Call Agent - AI Engineer\nSTT FACT' })];
  assertEquals(buildSystemPrompt(voice, 'en', 'Has he worked with voice AI?').includes('FACTS ABOUT Voice'), false);
  assertStringIncludes(buildSystemPrompt(voice, 'en', 'Tell me about the voice call agent'), 'FACTS ABOUT Voice Call Agent');
});

Deno.test('system prompt — the duration of ongoing work is counted up to today', () => {
  const now = new Date('2027-01-15T12:00:00Z');
  const es = chunk(0.9, { content: '### Cronix - Fundador\n01/2026 - Presente | Duración: 11 meses y en curso (a 11/2026) | cronix-app.vercel.app' });
  assertStringIncludes(buildSystemPrompt([es], 'es', '', now), '01/2026 - Presente | Duración: 13 meses y en curso (a 01/2027) | cronix');
  const en = chunk(0.9, { content: 'Remote | 06/2026 - Present (delivered in phases; in production) | Duration: 6 months and ongoing (as of 11/2026)' });
  assertStringIncludes(buildSystemPrompt([en], 'en', '', now), 'Duration: 8 months and ongoing (as of 01/2027)');
  const closed = '04/2024 - 12/2024 | Duration: 9 months';
  assertStringIncludes(buildSystemPrompt([chunk(0.9, { content: closed })], 'en', '', now), closed);
});

Deno.test('stripChunkIds — internal ids never reach the visitor', () => {
  assertEquals(stripChunkIds('En Search API (chunk-2) usó k6.'), 'En Search API usó k6.');
  assertEquals(stripChunkIds('He used k6 (Chunk\u20112, chunk-4) and Redis [chunk-1].'), 'He used k6 and Redis.');
  assertEquals(stripChunkIds('See chunk-3 for details.'), 'See for details.');
  for (const text of ['He splits documents into chunks (500 tokens).', 'Uses k6 (load tests).']) {
    assertEquals(stripChunkIds(text), text);
  }
});

Deno.test('system prompt — facts about this chat go apart from other projects and keep their citation number', () => {
  const chunks = [
    chunk(0.9, { content: 'CRONIX FACT', source: 'cv' }),
    chunk(0.9, { content: 'CHAT FACT', source: CHAT_SOURCE }),
  ];
  for (const [lang, about, others] of [
    ['es', 'INFORMACIÓN SOBRE ESTE CHAT', 'Y SUS OTROS PROYECTOS'],
    ['en', 'ABOUT THIS CHAT', 'AND HIS OTHER PROJECTS'],
  ] as const) {
    const prompt = buildSystemPrompt(chunks, lang);
    const order = [about, `[2] (${CHAT_SOURCE})\nCHAT FACT`, others, '[1] (cv)\nCRONIX FACT'].map(s => prompt.indexOf(s));
    assertEquals(order.includes(-1), false);
    assertEquals(order, order.toSorted((a, b) => a - b));
    const plain = buildSystemPrompt([chunks[0]], lang);
    assertEquals(plain.includes(about) || plain.includes(others), false);
  }
});

Deno.test('Property 6 — System prompt forbids markdown (widget renders textContent)', () => {
  // Regression guard: gpt-oss emits markdown freely, and the widget prints the
  // answer verbatim, so "### Title" and "**bold**" would reach the user literally.
  assertMatch(buildSystemPrompt([chunk(0.9)], 'es'), /NUNCA uses markdown/);
  assertMatch(buildSystemPrompt([chunk(0.9)], 'en'), /NEVER use markdown/);
});

Deno.test('Property 6 — System prompt says Luis is available and spells out both contact channels', () => {
  assertMatch(buildSystemPrompt([chunk(0.9)], 'es'), /está disponible para trabajar y abierto a nuevos proyectos y ofertas/);
  assertMatch(buildSystemPrompt([chunk(0.9)], 'en'), /is available for work and open to new projects and offers/);
  for (const lang of ['es', 'en'] as const) {
    assertMatch(buildSystemPrompt([], lang), /(No menciones|Do not mention).*(empleo actual|current job)/);
    assertMatch(buildSystemPrompt([], lang), /lueduar15@gmail\.com.*\+58 424 709 2980/);
  }
});

Deno.test('Property 6 — Lang normalization: non-es/en values default to en', () => {
  fc.assert(
    fc.property(fc.anything(), (v) => {
      const out = normalizeLang(v);
      assert(out === 'es' || out === 'en');
      if (v !== 'es') assertEquals(out, 'en');
    }),
    { numRuns: 100 }
  );
});

// ─── Property 7: message hashing ──────────────────────────────────────────────

Deno.test('Property 7 — Message stored as SHA-256 hash, never plaintext', async () => {
  const message = 'Cuál es el email de Luis?';
  const hash = await sha256hex(message);

  assertMatch(hash, /^[0-9a-f]{64}$/);
  assertNotEquals(hash, message);
  assertEquals(hash, await sha256hex(message)); // deterministic
  assertNotEquals(hash, await sha256hex(message + '.'));
});

// ─── stripMetaPrefix ──────────────────────────────────────────────────────────

Deno.test('stripMetaPrefix — removes meta lead-ins and recapitalises', () => {
  const cases: Array<[string, string]> = [
    ['Según la información proporcionada, Luis usa Deno.', 'Luis usa Deno.'],
    ['Basándome en el contexto: trabaja en Cronix.', 'Trabaja en Cronix.'],
    ['Based on the provided context, Luis is an engineer.', 'Luis is an engineer.'],
    ['According to the information, he uses Deno.', 'He uses Deno.'],
    ['From the data provided, he ships fast.', 'He ships fast.'],
  ];
  for (const [input, expected] of cases) {
    assertEquals(stripMetaPrefix(input), expected, `failed on: ${input}`);
  }
});

Deno.test('stripMetaPrefix — leaves clean answers untouched', () => {
  for (const clean of [
    'Luis Romero es AI Engineer.',
    'Segunda opción: usar Redis.',   // "Segun" is a prefix of "Segunda" — must not match
    'According to Luis, Deno is great.', // "According to Luis" is not a meta lead-in
    // Regression: recapitalisation used to run even when nothing was stripped,
    // so an answer that is just a link came back as "Linkedin.com/…".
    'linkedin.com/in/hernandezrs955',
    'lueduar15@gmail.com es su correo.',
    'pgvector con índice HNSW.',
  ]) {
    assertEquals(stripMetaPrefix(clean), clean, `mangled: ${clean}`);
  }
});

Deno.test('stripMetaPrefix — a stripped lead-in never recapitalises a link or email', () => {
  const cases: Array<[string, string]> = [
    [
      'Según la información proporcionada, lueduar15@gmail.com es su correo.',
      'lueduar15@gmail.com es su correo.',
    ],
    [
      'Based on the provided context, linkedin.com/in/hernandezrs955 is his profile.',
      'linkedin.com/in/hernandezrs955 is his profile.',
    ],
    [
      'According to the information, https://cronix-app.vercel.app is the demo.',
      'https://cronix-app.vercel.app is the demo.',
    ],
  ];
  for (const [input, expected] of cases) {
    assertEquals(stripMetaPrefix(input), expected, `failed on: ${input}`);
  }
});

Deno.test('stripMetaPrefix — an answer with no lead-in is returned verbatim', () => {
  fc.assert(
    fc.property(fc.string(), (s) => {
      const out = stripMetaPrefix(s);
      // Nothing to strip ⇒ the only permitted change is dropping leading blanks.
      if (out !== s.trimStart()) {
        assert(
          META_PREFIXES.some((re) => re.test(s.trimStart())),
          `mutated an answer that had no meta lead-in: ${JSON.stringify(s)}`,
        );
      }
    }),
    { numRuns: 200 }
  );
});

Deno.test('stripMetaPrefix — never returns an empty string', () => {
  fc.assert(
    fc.property(fc.string(), (s) => {
      const out = stripMetaPrefix(s);
      if (s.trim().length > 0) assert(out.length > 0);
    }),
    { numRuns: 100 }
  );
});

// ─── stripMarkdown ────────────────────────────────────────────────────────────
// The widget renders answers as textContent, so any marker the model emits is
// shown literally. A production answer read "**Motosmax Cordialidad**".

Deno.test('stripMarkdown — removes the syntax the model actually emits', () => {
  const cases: Array<[string, string]> = [
    ['El proyecto más reciente es **Motosmax Cordialidad**.', 'El proyecto más reciente es Motosmax Cordialidad.'],
    ['Luis usa __Deno__ en producción.', 'Luis usa Deno en producción.'],
    ['Trabaja con *TypeScript* a diario.', 'Trabaja con TypeScript a diario.'],
    ['## Experiencia\nBackend Developer.', 'Experiencia\nBackend Developer.'],
    ['- Cronix\n- Kiura', 'Cronix\nKiura'],
    ['* Cronix\n* Kiura', 'Cronix\nKiura'],
    ['Usa `pgvector` con HNSW.', 'Usa pgvector con HNSW.'],
    ['```ts\nconst x = 1;\n```', 'const x = 1;\n'],
    ['> Cita del CV', 'Cita del CV'],
    ['Su perfil: [LinkedIn](https://linkedin.com/in/luis)', 'Su perfil: LinkedIn (https://linkedin.com/in/luis)'],
  ];
  for (const [input, expected] of cases) {
    assertEquals(stripMarkdown(input), expected, `failed on: ${JSON.stringify(input)}`);
  }
});

Deno.test('stripMarkdown — leaves prose that merely contains the characters', () => {
  for (const clean of [
    // Unpaired markers are punctuation, not markdown.
    'El cálculo es 17*23 y no 17+23.',
    'Las tablas son chat_logs y rate_limits.',
    'El modelo es openai/gpt-oss-120b.',
    'lueduar15@gmail.com es su correo.',
    'linkedin.com/in/hernandezrs955',
    'Escribe a +58 424 709 2980 (WhatsApp).',
    'Un asterisco suelto * no abre nada.',
    'La nota decía: 5 - 3 = 2.',
  ]) {
    assertEquals(stripMarkdown(clean), clean, `mangled: ${clean}`);
  }
});

Deno.test('stripMarkdown — the output never contains markdown the e2e test rejects', () => {
  // Same assertion the deployed-agent eval makes, applied to arbitrary input:
  // whatever the model emits, what leaves the function is clean.
  const MARKDOWN = /\*\*|^#{1,6}\s|^\s*[-*]\s/m;
  fc.assert(
    fc.property(
      fc.array(
        fc.oneof(
          fc.constant('**'),
          fc.constant('## '),
          fc.constant('- '),
          fc.constant('* '),
          fc.constant('`'),
          fc.constant('texto'),
          fc.constant('\n'),
          fc.constant(' '),
        ),
        { maxLength: 24 },
      ),
      (parts) => {
        const out = stripMarkdown(parts.join(''));
        assert(!MARKDOWN.test(out), `markdown survived: ${JSON.stringify(out)}`);
        // Idempotent: running it again changes nothing.
        assertEquals(stripMarkdown(out), out);
      },
    ),
    { numRuns: 300 },
  );
});

// ─── Provider chain ───────────────────────────────────────────────────────────
// Groq's daily ceiling emptied both its models at once on 2026-08-03 and every
// uncached question degraded for the rest of the day. Model fallback cannot help
// there — the budget is per organization — so a second provider exists.

function respond(content: string): Response {
  return new Response(JSON.stringify({ choices: [{ message: { content } }] }), { status: 200 });
}
function status(code: number, body = '{}'): Response {
  return new Response(body, { status: code });
}

Deno.test('buildProviders — a provider with no key is left out, not called and failed', () => {
  assertEquals(buildProviders({ groq: 'g' }).map((p) => p.name), ['groq']);
  assertEquals(buildProviders({ openrouter: 'o' }).map((p) => p.name), ['openrouter']);
  assertEquals(buildProviders({ groq: 'g', openrouter: 'o' }).map((p) => p.name), ['groq', 'openrouter', 'groq']);
  assertEquals(buildProviders({}), []);
});

Deno.test('buildProviders — a key for an unsupported provider has no effect', () => {
  const keys = { groq: 'g', retired: 'stale-key' };
  assertEquals(buildProviders(keys), buildProviders({ groq: 'g' }));
});

Deno.test('buildProviders — Groq is always tried first', () => {
  const [first] = buildProviders({ openrouter: 'o', groq: 'g' });
  assertEquals(first.name, 'groq');
  assertEquals(first.url, GROQ_URL);
});

Deno.test('callLlmWithFallback — a rate-limited provider falls through to the next', async () => {
  const urls: string[] = [];
  const answer = await callLlmWithFallback('sys', 'msg', {
    providers: buildProviders({ groq: 'g', openrouter: 'o' }),
    fetchImpl: ((url: string) => {
      urls.push(String(url));
      return Promise.resolve(
        String(url) === GROQ_URL ? status(429, '{"error":"rate limited"}') : respond('from openrouter'),
      );
    }) as unknown as typeof fetch,
  });

  assertEquals(answer, 'from openrouter');
  // Groq's primary model first, then the second provider.
  assertEquals(urls, [GROQ_URL, OR_URL]);
});

Deno.test('callLlmWithFallback — a non-429 failure also falls through to the next provider', async () => {
  // Inside one provider a 404 aborts: the request is wrong, repeating it is
  // pointless. Between providers it must NOT abort — a wrong model id or a
  // revoked key at the first provider would otherwise sink a request the second
  // could answer, making the fallback a liability instead of insurance.
  const answer = await callLlmWithFallback('sys', 'msg', {
    providers: buildProviders({ groq: 'g', openrouter: 'o' }),
    fetchImpl: ((url: string) =>
      Promise.resolve(
        String(url) === GROQ_URL ? status(404, 'no such model') : respond('second provider'),
      )) as unknown as typeof fetch,
  });

  assertEquals(answer, 'second provider');
});

Deno.test('callLlmWithFallback — every provider rate-limited still throws the rate-limit error', async () => {
  // index.ts keys BUSY_MESSAGE (HTTP 200) off this type. Losing it would turn a
  // temporary budget problem into a hard error for the visitor.
  await assertRejects(
    () =>
      callLlmWithFallback('sys', 'msg', {
        providers: buildProviders({ groq: 'g', openrouter: 'o' }),
        fetchImpl: (() => Promise.resolve(status(429, '{}'))) as unknown as typeof fetch,
      }),
    GroqRateLimitError,
  );
});

Deno.test('callLlmWithFallback — a rate limit outranks a later hard failure', async () => {
  // Groq out of budget, everything after it broken: the visitor should still get
  // the retryable busy message rather than a 500.
  let calls = 0;
  await assertRejects(
    () =>
      callLlmWithFallback('sys', 'msg', {
        providers: buildProviders({ groq: 'g', openrouter: 'o' }),
        fetchImpl: (() =>
          Promise.resolve(++calls === 1 ? status(429, '{}') : status(500, 'boom'))) as unknown as typeof fetch,
      }),
    GroqRateLimitError,
  );
});

Deno.test('callLlmWithFallback — a retry hint reflects the full provider chain', async () => {
  for (const [laterStatus, expectedWait] of [[429, 5], [503, undefined]] as const) {
    const error = await assertRejects(
      () => callLlmWithFallback('sys', 'msg', {
        providers: buildProviders({ groq: 'g', openrouter: 'o' }),
        fetchImpl: (url) => Promise.resolve(String(url) === GROQ_URL
          ? new Response(null, { status: 429, headers: { 'Retry-After': '5' } })
          : new Response(null, { status: laterStatus, headers: { 'Retry-After': '2' } })),
      }),
      GroqRateLimitError,
    );
    assertEquals(error.retryAfterSeconds, expectedWait);
    assertEquals(error.retryChainIncomplete, laterStatus !== 429);
  }
});

Deno.test('provider diagnostics retain every configured model attempt but exclude unknown models', async () => {
  const diagnosticId = crypto.randomUUID();
  const events: unknown[] = [];
  const write = (line: string) => { events.push(JSON.parse(line)); };
  const fetchImpl = () => Promise.resolve(new Response(null, { status: 429 }));
  const provider = buildProviders({ groq: 'synthetic-key', openrouter: 'synthetic-key' });
  await assertRejects(() => generateStructuredChatAnswer('Synthetic question', [chunk(0.9)], 'en', {
    providers: provider,
    fetchImpl,
    clock: fakeClock().clock,
    observeAttempt: attempt => emitChatModelAttempt({ ...attempt, diagnosticId }, write),
  }), GroqRateLimitError);
  emitChatModelAttempt({ provider: 'openrouter', model: 'unconfigured-model', outcome: 'provider_error' }, write);
  const configured = [['groq', GROQ_MODELS[0]], ['openrouter', OPENROUTER_MODELS[0]], ['groq', GROQ_MODELS[1]]];
  assertEquals(events, configured.map(([provider, model]) => ({ event: 'chat_model_attempt', provider, model,
    outcome: 'rate_limited', httpStatus: 429, latencyMs: 0, retryAfterClass: 'missing', diagnosticId })));
});

Deno.test('callLlmWithFallback — no provider configured is a clear error, not a silent hang', async () => {
  await assertRejects(
    () => callLlmWithFallback('sys', 'msg', { providers: [] }),
    Error,
    'No LLM provider configured — set GROQ_API_KEY or OPENROUTER_API_KEY',
  );
});

Deno.test('structured chat — an unknown fragment ID falls back to valid selected evidence', async () => {
  let attempts = 0;
  const result = await generateStructuredChatAnswer('How many appointments?', [
    chunk(0.9, { source: 'cronix-stats.json' }),
    chunk(0.8, { id: 2n, source: 'profile.md' }),
  ], 'en', {
    providers: buildProviders({ groq: 'test' }),
    fetchImpl: () => {
      attempts++;
      const sourceIds = attempts === 1 ? ['unknown'] : ['chunk-1'];
      return Promise.resolve(respond(JSON.stringify({ status: 'answered', answer: 'More than 250.', sourceIds })));
    },
  });
  assertEquals(attempts, 2);
  assertEquals(result, { outcome: 'answered', answer: 'More than 250.', sources: ['cronix-stats.json'], citedCount: 1 });
});

// ─── OpenRouter fallback ──────────────────────────────────────────────────────
// Values are literals on purpose: they pin what goes over the wire.

const OR_URL = 'https://openrouter.ai/api/v1/chat/completions';
const ALL_KEYS = { groq: 'g', openrouter: 'o' };

const structuredOk = () => respond(JSON.stringify({ status: 'answered', answer: 'Yes.', sourceIds: ['chunk-1'] }));

const respondRaw = (body: string) => new Response(body, { status: 200 });

/** Records each request as "provider model" and replies through `reply`. */
function recordingFetch(reply: (step: string, call: number) => Response | Promise<Response>) {
  const steps: string[] = [];
  const requests: Array<{ url: string; init: RequestInit }> = [];
  const fetchImpl = ((url: string | URL | Request, init: RequestInit) => {
    const name = String(url) === GROQ_URL ? 'groq' : String(url) === OR_URL ? 'openrouter' : 'unknown';
    const step = `${name} ${JSON.parse(String(init.body)).model}`;
    steps.push(step);
    requests.push({ url: String(url), init });
    return Promise.resolve(reply(step, steps.length));
  }) as unknown as typeof fetch;
  return { fetchImpl, steps, requests };
}

/** A clock that only moves when told to, so deadlines are tested without waiting. */
function fakeClock() {
  const state = { time: 0, timeouts: [] as number[], signals: [] as AbortSignal[], cleared: 0 };
  return {
    state,
    clock: {
      now: () => state.time,
      timeout: (ms: number) => {
        const { signal } = new AbortController();
        state.timeouts.push(ms);
        state.signals.push(signal);
        return { signal, clear: () => { state.cleared++; } };
      },
    },
  };
}

function ask(opts: Parameters<typeof generateStructuredChatAnswer>[3]) {
  return generateStructuredChatAnswer('Synthetic question', [chunk(0.9)], 'en', opts);
}

Deno.test('structured instructions — a partial answer is allowed, abstaining only with nothing related', async () => {
  for (const [lang, phrase] of [['en', 'cover only part of the question'], ['es', 'cubren solo una parte de la pregunta']] as const) {
    const { fetchImpl, requests } = recordingFetch(structuredOk);
    await generateStructuredChatAnswer('Synthetic question', [chunk(0.9)], lang, {
      providers: buildProviders({ openrouter: 'o' }), fetchImpl,
    });
    assertStringIncludes(JSON.parse(String(requests[0].init.body)).messages[0].content, phrase);
  }
});

const FULL_CHAIN = [
  'groq openai/gpt-oss-120b',
  'openrouter openai/gpt-oss-120b',
  'groq openai/gpt-oss-20b',
];

Deno.test('OpenRouter chain — Groq 120b, OpenRouter, then Groq 20b', async () => {
  const { fetchImpl, steps } = recordingFetch(() => status(429));
  await assertRejects(() => ask({ providers: buildProviders(ALL_KEYS), fetchImpl }), GroqRateLimitError);
  assertEquals(steps, FULL_CHAIN);
  assertEquals(buildProviders(ALL_KEYS).map((p) => p.name), ['groq', 'openrouter', 'groq']);
});

Deno.test('OpenRouter chain — works alone when it is the only key', async () => {
  const { fetchImpl, steps } = recordingFetch(structuredOk);
  const result = await ask({ providers: buildProviders({ openrouter: 'o' }), fetchImpl });
  assertEquals(result.answer, 'Yes.');
  assertEquals(steps, ['openrouter openai/gpt-oss-120b']);
});

Deno.test('provider chains without an OpenRouter key are unchanged', async () => {
  for (const keys of [{ groq: 'g' }, { groq: 'g', openrouter: '' }]) {
    const { fetchImpl, steps } = recordingFetch(() => status(429));
    await assertRejects(() => ask({ providers: buildProviders(keys), fetchImpl }), GroqRateLimitError);
    assertEquals(steps, [FULL_CHAIN[0], FULL_CHAIN[2]]);
  }
});

Deno.test('OpenRouter request — routing, reasoning and strict schema, with no identifying headers', async () => {
  const { fetchImpl, requests } = recordingFetch(structuredOk);
  await ask({ providers: buildProviders({ openrouter: 'o' }), fetchImpl });
  const [{ url, init }] = requests;
  assertEquals(url, OR_URL);
  assertEquals(init.headers, { Authorization: 'Bearer o', 'Content-Type': 'application/json' });
  const body = JSON.parse(String(init.body));
  assertEquals(body.model, 'openai/gpt-oss-120b');
  assertEquals(body.temperature, 0.1);
  assertEquals(body.max_tokens, GROQ_MAX_TOKENS);
  assertEquals('max_completion_tokens' in body, false);
  assertEquals(body.reasoning, { effort: 'low' });
  assertEquals('reasoning_effort' in body, false);
  assertEquals(body.provider, {
    require_parameters: true, data_collection: 'deny', sort: 'throughput',
    max_price: { prompt: 0.5, completion: 1 }, ignore: ['google-vertex'],
  });
  assertEquals(body.response_format.type, 'json_schema');
  assertEquals(body.response_format.json_schema.strict, true);
});

Deno.test('Groq request bodies are byte-identical to what they were', async () => {
  const { fetchImpl, requests } = recordingFetch(() => status(429));
  await assertRejects(() => callLlmWithFallback('sys', 'msg', {
    providers: buildProviders(ALL_KEYS), fetchImpl,
  }), GroqRateLimitError);
  const expected = (model: string) =>
    `{"model":"${model}","temperature":0.1,"max_completion_tokens":1024,"reasoning_effort":"low",` +
    '"messages":[{"role":"system","content":"sys"},{"role":"user","content":"msg"}]}';
  assertEquals(requests.filter((r) => r.url !== OR_URL).map((r) => r.init.body), [
    'openai/gpt-oss-120b', 'openai/gpt-oss-20b',
  ].map(expected));
});

Deno.test('OpenRouter failures move on to Groq 20b', async () => {
  const failures: Array<() => Response> = [
    () => status(429), () => status(402), () => status(401), () => status(503),
    () => { throw new DOMException('Synthetic timeout', 'TimeoutError'); },
    () => respond('not json'),
  ];
  for (const fail of failures) {
    const { fetchImpl, steps } = recordingFetch((_step, call) =>
      call === 1 ? status(429) : call === 2 ? fail() : structuredOk());
    const result = await ask({ providers: buildProviders(ALL_KEYS), fetchImpl });
    assertEquals(result.answer, 'Yes.');
    assertEquals(steps, FULL_CHAIN.slice(0, 3));
  }
});

Deno.test('OpenRouter chain — a retry offer needs every step rate-limited with a usable wait', async () => {
  const limited = (wait?: string) => new Response(null, { status: 429, headers: wait ? { 'Retry-After': wait } : {} });
  const scenarios: Array<[Array<() => Response>, number | undefined]> = [
    [[() => limited('2'), () => limited('7'), () => limited('3')], 7],
    [[() => limited('2'), () => limited(), () => limited('3')], undefined],
    [[() => limited('2'), () => status(402), () => limited('3')], undefined],
    [[() => status(503), () => limited('2'), () => limited('3')], undefined],
    [[() => limited('2'), () => limited('3'), () => status(503)], undefined],
  ];
  for (const [replies, wait] of scenarios) {
    const { fetchImpl } = recordingFetch((_step, call) => replies[call - 1]());
    const error = await assertRejects(
      () => ask({ providers: buildProviders({ groq: 'g', openrouter: 'o' }), fetchImpl }),
      GroqRateLimitError,
    );
    assertEquals(error.retryAfterSeconds, wait);
  }
});

Deno.test('structured deadline — attempts get at most 6 s within a 15 s chain', async () => {
  const { state, clock } = fakeClock();
  const { fetchImpl, steps, requests } = recordingFetch(() => {
    state.time += 5_000;
    return status(500);
  });
  await assertRejects(() => ask({ providers: buildProviders(ALL_KEYS), fetchImpl, clock }), Error, '500');
  assertEquals(steps, FULL_CHAIN.slice(0, 3));
  assertEquals(state.timeouts, [6_000, 6_000, 5_000]);
  assertEquals(requests.map((r) => r.init.signal), state.signals);
  assertEquals(state.cleared, 3);
});

Deno.test('structured deadline — no attempt starts with under 1 s left', async () => {
  const { state, clock } = fakeClock();
  const { fetchImpl, steps } = recordingFetch(() => {
    state.time += 7_001;
    return status(500);
  });
  await assertRejects(() => ask({ providers: buildProviders(ALL_KEYS), fetchImpl, clock }), Error, '500');
  assertEquals(steps, FULL_CHAIN.slice(0, 2));
});

Deno.test('structured deadline — an earlier rate limit still ends as busy, with no retry offer', async () => {
  // The cut lands between providers, and between the two models of the Groq-only chain.
  for (const keys of [ALL_KEYS, { groq: 'g' }]) {
    const { state, clock } = fakeClock();
    const { fetchImpl, steps } = recordingFetch(() => {
      state.time += 14_500;
      return new Response(null, { status: 429, headers: { 'Retry-After': '2' } });
    });
    const error = await assertRejects(
      () => ask({ providers: buildProviders(keys), fetchImpl, clock }),
      GroqRateLimitError,
    );
    assertEquals(steps, FULL_CHAIN.slice(0, 1));
    assertEquals(error.retryAfterSeconds, undefined);
    assertEquals(error.retryChainIncomplete, true);
  }
});

Deno.test('structured deadline — cut after invalid output stays invalid, not busy', async () => {
  for (const keys of [ALL_KEYS, { groq: 'g' }]) {
    const { state, clock } = fakeClock();
    const { fetchImpl } = recordingFetch(() => {
      state.time += 14_500;
      return respond('not json');
    });
    await assertRejects(() => ask({ providers: buildProviders(keys), fetchImpl, clock }), Error, 'invalid_output');
  }
});

Deno.test('OpenRouter attempts are logged; unknown models are not', async () => {
  const events: unknown[] = [];
  const write = (line: string) => { events.push(JSON.parse(line)); };
  const { fetchImpl } = recordingFetch(() => status(402, 'PRIVATE body'));
  await assertRejects(() => ask({
    providers: buildProviders({ openrouter: 'o' }),
    fetchImpl,
    clock: fakeClock().clock,
    observeAttempt: (attempt) => emitChatModelAttempt(attempt, write),
  }));
  emitChatModelAttempt({ provider: 'openrouter', model: 'unconfigured-model', outcome: 'provider_error' }, write);
  assertEquals(events, [{ event: 'chat_model_attempt', provider: 'openrouter', model: 'openai/gpt-oss-120b',
    outcome: 'provider_error', httpStatus: 402, latencyMs: 0 }]);
});

Deno.test('no provider configured — the error names every key that would fix it', async () => {
  await assertRejects(() => callLlmWithFallback('sys', 'msg', { providers: [] }), Error, 'OPENROUTER_API_KEY');
});

// ─── normalizeMessage / cacheKey ──────────────────────────────────────────────

Deno.test('normalizeMessage — accents, punctuation and spacing collapse to one key', () => {
  assertEquals(normalizeMessage('¿Está disponible?'), 'esta disponible');
  assertEquals(normalizeMessage('ESTA   disponible!!'), 'esta disponible');
  assertEquals(normalizeMessage('  ¡Está,  Disponible!  '), 'esta disponible');
});

Deno.test('cacheKey — same question in different shapes hits the same key', async () => {
  const a = await cacheKey('¿Está disponible?', 'es');
  const b = await cacheKey('esta disponible', 'es');
  assertEquals(a, b);
});

Deno.test('cacheKey — language is part of the key', async () => {
  assertNotEquals(await cacheKey('same text', 'es'), await cacheKey('same text', 'en'));
});

Deno.test('cacheKey — retrieval changes invalidate answers from the previous namespace', async () => {
  const now = new Date('2026-12-27T00:00:00Z');
  assertEquals(await cacheKey('¿Está disponible?', 'es', now), await sha256hex('chat-answer-v19:2026-12:es:esta disponible'));
  // Durations change with the month, so an answer does not outlive it.
  assertNotEquals(await cacheKey('x', 'es', now), await cacheKey('x', 'es', new Date('2027-01-01T00:00:00Z')));
});

Deno.test('cacheKey — normalization is idempotent', () => {
  fc.assert(
    fc.property(fc.string(), (s) => {
      const once = normalizeMessage(s);
      assertEquals(normalizeMessage(once), once);
    }),
    { numRuns: 100 }
  );
});

// ─── isOriginAllowed ──────────────────────────────────────────────────────────

Deno.test('isOriginAllowed — allows production, previews and localhost', () => {
  const allowed = buildAllowedOrigins('');
  for (const ok of [
    'https://portafolio-luis-romero.vercel.app',
    'https://portafolio-luis-romero-abc123.vercel.app',
    'https://romeroluis15.github.io',
    'http://localhost:5500',
    'http://127.0.0.1:8080',
  ]) {
    assertEquals(isOriginAllowed(ok, allowed), true, `should allow: ${ok}`);
  }
});

Deno.test('isOriginAllowed — rejects null, look-alikes and unknown hosts', () => {
  const allowed = buildAllowedOrigins('');
  for (const bad of [
    null,
    '',
    'https://evil.com',
    'https://portafolio-luis-romero.vercel.app.evil.com',
    'https://romeroluis15.github.io.evil.com',
    // Prefix-confusion attacks: each of these begins with a string we allow.
    // A startsWith() guard would let all four through.
    'http://localhost.evil.com',
    'http://localhostx.evil.com',
    'http://127.0.0.1.evil.com',
    'https://portafolio-luis-romero-x.evil.com',
  ]) {
    assertEquals(isOriginAllowed(bad, allowed), false, `should reject: ${bad}`);
  }
});

Deno.test('isOriginAllowed — extra origins come from the env list', () => {
  const allowed = buildAllowedOrigins('https://custom.dev, https://other.dev');
  assertEquals(isOriginAllowed('https://custom.dev', allowed), true);
  assertEquals(isOriginAllowed('https://other.dev', allowed), true);
  assertEquals(isOriginAllowed('https://nope.dev', allowed), false);
});

Deno.test('buildCorsHeaders — echoes allowed origin, blanks a rejected one', () => {
  const allowed = buildAllowedOrigins('');
  assertEquals(
    buildCorsHeaders('https://romeroluis15.github.io', allowed)['Access-Control-Allow-Origin'],
    'https://romeroluis15.github.io'
  );
  assertEquals(
    buildCorsHeaders('https://evil.com', allowed)['Access-Control-Allow-Origin'],
    ''
  );
});

// ─── callGroqWithFallback ─────────────────────────────────────────────────────

Deno.test('callGroqWithFallback — returns the primary model answer on success', async () => {
  const { fetchImpl, modelsCalled } = stubFetch([{ status: 200, body: okBody('hola') }]);
  const out = await callGroqWithFallback('sys', 'msg', { apiKey: 'k', fetchImpl });

  assertEquals(out, 'hola');
  assertEquals(modelsCalled, [GROQ_MODELS[0]]);
});

Deno.test('callGroqWithFallback — a 429 falls through to the next model', async () => {
  const { fetchImpl, modelsCalled } = stubFetch([
    { status: 429, body: { error: 'rate limited' } },
    { status: 200, body: okBody('desde el fallback') },
  ]);
  const out = await callGroqWithFallback('sys', 'msg', { apiKey: 'k', fetchImpl });

  assertEquals(out, 'desde el fallback');
  assertEquals(modelsCalled, [GROQ_MODELS[0], GROQ_MODELS[1]]);
});

Deno.test('callGroqWithFallback — an empty completion falls through to the next model', async () => {
  // A reasoning model can spend the whole budget on its chain-of-thought and
  // return content: "". That must not surface as a blank chat bubble.
  const { fetchImpl, modelsCalled } = stubFetch([
    { status: 200, body: { choices: [{ message: { content: '' }, finish_reason: 'length' }] } },
    { status: 200, body: okBody('respuesta real') },
  ]);
  const out = await callGroqWithFallback('sys', 'msg', { apiKey: 'k', fetchImpl });

  assertEquals(out, 'respuesta real');
  assertEquals(modelsCalled, [GROQ_MODELS[0], GROQ_MODELS[1]]);
});

Deno.test('callGroqWithFallback — whitespace-only content counts as empty', async () => {
  const { fetchImpl } = stubFetch([
    { status: 200, body: okBody('   \n  ') },
    { status: 200, body: okBody('real') },
  ]);
  assertEquals(await callGroqWithFallback('sys', 'msg', { apiKey: 'k', fetchImpl }), 'real');
});

Deno.test('callGroqWithFallback — every model rate limited propagates GroqRateLimitError', async () => {
  const { fetchImpl, modelsCalled } = stubFetch([
    { status: 429, body: { error: 'rate limited' } },
    { status: 429, body: { error: 'rate limited' } },
  ]);
  await assertRejects(
    () => callGroqWithFallback('sys', 'msg', { apiKey: 'k', fetchImpl }),
    GroqRateLimitError
  );
  assertEquals(modelsCalled.length, GROQ_MODELS.length);
});

Deno.test('callGroqWithFallback — every model empty also throws, never returns ""', async () => {
  const { fetchImpl } = stubFetch([
    { status: 200, body: okBody('') },
    { status: 200, body: okBody('') },
  ]);
  await assertRejects(() => callGroqWithFallback('sys', 'msg', { apiKey: 'k', fetchImpl }));
});

Deno.test('callGroqWithFallback — a non-429 error aborts without trying the next model', async () => {
  const { fetchImpl, modelsCalled } = stubFetch([
    { status: 401, body: { error: 'invalid api key' } },
  ]);
  await assertRejects(
    () => callGroqWithFallback('sys', 'msg', { apiKey: 'bad', fetchImpl }),
    Error,
    // The message carries the provider label now that there is more than one.
    'groq API error: 401'
  );
  assertEquals(modelsCalled, [GROQ_MODELS[0]], 'must not burn the fallback on an auth error');
});

Deno.test('callGroqWithFallback — sends reasoning params gpt-oss needs', async () => {
  let sent: Record<string, unknown> = {};
  const fetchImpl = ((_u: unknown, init?: RequestInit) => {
    sent = JSON.parse(String(init?.body));
    return Promise.resolve(new Response(JSON.stringify(okBody('ok')), { status: 200 }));
  }) as unknown as typeof fetch;

  await callGroqWithFallback('sys', 'msg', { apiKey: 'k', fetchImpl });

  assertEquals(sent.max_completion_tokens, GROQ_MAX_TOKENS);
  assertEquals(sent.reasoning_effort, 'low');
  assertEquals(sent.temperature, 0.1);
  assertEquals((sent as { max_tokens?: number }).max_tokens, undefined);
});

Deno.test('GroqEmptyCompletionError is distinct from GroqRateLimitError', () => {
  assert(new GroqEmptyCompletionError('x') instanceof Error);
  assert(!(new GroqEmptyCompletionError('x') instanceof GroqRateLimitError));
});

Deno.test('retrieveHybridChunks — calls match_documents_hybrid with query_text and returns results', async () => {
  const calls: Array<{ fn: string; params: Record<string, unknown> }> = [];
  const expected = [chunk(0.84, { source: 'cronix-stats.json', fts_rank: 0.76, rrf_score: 0.031 })];

  const rows = await retrieveHybridChunks(
    (fn, params) => {
      calls.push({ fn, params });
      return Promise.resolve({ data: expected, error: null });
    },
    { embedding: [0.1, 0.2], queryText: 'Cuantas citas tiene Cronix?', lang: 'es', matchCount: 6 },
  );

  assertEquals(rows, expected);
  assertEquals(calls.length, 1);
  assertEquals(calls[0].fn, 'match_documents_hybrid');
  assertEquals(calls[0].params.query_text, 'Cuantas citas tiene Cronix?');
  assertEquals(calls[0].params.query_lang, 'es');
  assertEquals(calls[0].params.match_count, 6);
});

Deno.test('retrieveHybridChunks — falls back to match_documents only when hybrid RPC is missing', async () => {
  const calls: string[] = [];
  const fallbackRow = [chunk(0.81, { source: 'profile-overview' })];

  const rows = await retrieveHybridChunks(
    (fn) => {
      calls.push(fn);
      if (fn === 'match_documents_hybrid') {
        return Promise.resolve({
          data: null,
          error: { code: 'PGRST202', message: 'Could not find the function public.match_documents_hybrid' },
        });
      }
      return Promise.resolve({ data: fallbackRow, error: null });
    },
    { embedding: [0.3], queryText: 'Donde trabaja Luis?', lang: 'es' },
  );

  assertEquals(calls, ['match_documents_hybrid', 'match_documents']);
  assertEquals(rows, fallbackRow);
});

for (const signature of [
  'public.match_documents_hybrid(vector, text, text, integer)',
  'public.match_documents_hybrid(extensions.vector, text, text, integer)',
  'match_documents_hybrid(vector, text, text, integer)',
]) {
  Deno.test(`retrieveHybridChunks — falls back for undefined function ${signature}`, async () => {
    const calls: string[] = [];
    const fallbackRows = [chunk(0.81)];
    const rows = await retrieveHybridChunks(
      (fn) => {
        calls.push(fn);
        return Promise.resolve(fn === 'match_documents_hybrid'
          ? { data: null, error: { code: '42883', message: `function ${signature} does not exist` } }
          : { data: fallbackRows, error: null });
      },
      { embedding: [0.3], queryText: 'Donde trabaja Luis?', lang: 'es' },
    );
    assertEquals(calls, ['match_documents_hybrid', 'match_documents']);
    assertEquals(rows, fallbackRows);
  });
}

for (const error of [
  { code: '57014', message: 'statement timeout' },
  { code: '57014', message: 'statement timeout in match_documents_hybrid' },
  { code: '42883', message: 'function internal_hybrid_helper(text) does not exist' },
  { code: '42883', message: 'function public.match_documents_hybrid(text) does not exist' },
  { message: 'match_documents_hybrid failed' },
]) {
  Deno.test(`retrieveHybridChunks — rejects without falling back: ${error.message}`, async () => {
    const calls: string[] = [];
    await assertRejects(
      () => retrieveHybridChunks(
        (fn) => {
          calls.push(fn);
          return Promise.resolve({ data: null, error });
        },
        { embedding: [0.3], queryText: 'Donde trabaja Luis?', lang: 'es' },
      ),
      Error,
      'match_documents_hybrid RPC error',
    );
    assertEquals(calls, ['match_documents_hybrid']);
  });
}

Deno.test('resolveEmbedding — uses local Edge Runtime session before HTTP fallback', async () => {
  let httpCalls = 0;
  const vec = await resolveEmbedding('hello world', {
    getSession: () => ({
      run: (input, opts) => {
        assertEquals(input, 'hello world');
        assertEquals(opts, { mean_pool: true, normalize: true });
        return Promise.resolve([0.25, 0.75]);
      },
    }),
    httpFallback: () => {
      httpCalls++;
      return Promise.resolve([0.99]);
    },
  });
  assertEquals(vec, [0.25, 0.75]);
  assertEquals(httpCalls, 0);
});

Deno.test('resolveEmbedding — falls back to HTTP when local session is unavailable or fails', async () => {
  const fromMissing = await resolveEmbedding('test', {
    getSession: () => null,
    httpFallback: () => Promise.resolve([0.1, 0.2]),
  });
  assertEquals(fromMissing, [0.1, 0.2]);

  const fromError = await resolveEmbedding('test', {
    getSession: () => ({ run: () => Promise.reject(new Error('runtime OOM')) }),
    httpFallback: () => Promise.resolve([0.3, 0.4]),
  });
  assertEquals(fromError, [0.3, 0.4]);
});

Deno.test('checkRateLimitWithRpc — parses allowed, blocked, and fail-open states', async () => {
  const allowed = await checkRateLimitWithRpc(
    (fn, params) => {
      assertEquals(fn, 'check_rate_limit');
      assertEquals(params, { p_ip: '203.0.113.5', p_max: 10, p_window_seconds: 60 });
      return Promise.resolve({ data: [{ allowed: true, retry_after: 0, req_count: 1 }], error: null });
    },
    ' 203.0.113.5 ',
  );
  assertEquals(allowed, { allowed: true });

  const blocked = await checkRateLimitWithRpc(
    () => Promise.resolve({ data: [{ allowed: false, retry_after: 17, req_count: 11 }], error: null }),
    '   ',
  );
  assertEquals(blocked, { allowed: false, retryAfter: 17 });

  const failOpen = await checkRateLimitWithRpc(
    () => Promise.resolve({ data: null, error: { code: '57014', message: 'timeout' } }),
    '203.0.113.5',
  );
  assertEquals(failOpen, { allowed: true });
});

Deno.test('shouldCacheAnswer — caches only answered responses backed by sources', () => {
  assertEquals(shouldCacheAnswer('answered', ['profile-overview']), true);
  assertEquals(shouldCacheAnswer('answered', []), false);
  assertEquals(shouldCacheAnswer('abstained', []), false);
  assertEquals(shouldCacheAnswer('abstained', ['profile-overview']), false);
  assertEquals(shouldCacheAnswer('no_evidence', []), false);
});

// ─── Attempt observability (chat-observability spec S1, S2, S4) ──────────────

function collectAttempts(reply: (step: string, call: number) => Response | Promise<Response>,
  keys: { groq?: string; openrouter?: string } = ALL_KEYS) {
  const attempts: LlmAttempt[] = [];
  const { state, clock } = fakeClock();
  const { fetchImpl } = recordingFetch((step, call) => {
    state.time += call * 100;
    return reply(step, call);
  });
  const result = ask({ providers: buildProviders(keys), fetchImpl, clock,
    observeAttempt: attempt => { attempts.push(JSON.parse(JSON.stringify(attempt))); } });
  return { attempts, result };
}

const completion = (content: unknown, extra: Record<string, unknown> = {}, finishReason = 'stop') =>
  Response.json({ choices: [{ finish_reason: finishReason, message: { content } }], ...extra });
const answerJson = (overrides: Record<string, unknown> = {}) =>
  JSON.stringify({ status: 'answered', answer: 'Yes.', sourceIds: ['chunk-1'], ...overrides });

Deno.test('attempt record — latency, usage, upstream and cost of every attempt, absent values omitted', async () => {
  const { attempts, result } = collectAttempts((_step, call) => call === 1 ? status(429) : completion(answerJson(), {
    provider: 'Deep Infra_v2.1-x',
    usage: { prompt_tokens: 812, completion_tokens: 64, cost: 0.000123 },
  }));
  await result;
  assertEquals(attempts, [
    { provider: 'groq', model: GROQ_MODELS[0], outcome: 'rate_limited', httpStatus: 429, latencyMs: 100,
      retryAfterClass: 'missing' },
    { provider: 'openrouter', upstream: 'Deep Infra_v2.1-x', model: OPENROUTER_MODELS[0], outcome: 'answered',
      httpStatus: 200, latencyMs: 200, promptTokens: 812, completionTokens: 64, costUsd: 0.000123 },
  ]);
});

Deno.test('attempt record — upstream and cost are only taken from OpenRouter', async () => {
  const { attempts, result } = collectAttempts(() => completion(answerJson(), {
    provider: 'Somebody', usage: { prompt_tokens: 0, completion_tokens: 3, cost: 4 },
  }), { groq: 'g' });
  await result;
  assertEquals(attempts, [{ provider: 'groq', model: GROQ_MODELS[0], outcome: 'answered', httpStatus: 200,
    latencyMs: 100, promptTokens: 0, completionTokens: 3 }]);
});

Deno.test('attempt record — odd upstream names and numbers are omitted and change nothing', async () => {
  const odd = [
    { provider: 'x'.repeat(41), usage: { prompt_tokens: -1, completion_tokens: '7', cost: null } },
    { provider: 'evil\nname', usage: 'nothing' },
    { provider: 'Ünicode', usage: null },
    { provider: '   ' },
    { provider: { name: 'x' }, usage: { prompt_tokens: {}, cost: -0.1 } },
  ];
  for (const extra of odd) {
    const { attempts, result } = collectAttempts(() => completion(answerJson(), extra), { openrouter: 'o' });
    assertEquals((await result).answer, 'Yes.');
    assertEquals(attempts, [{ provider: 'openrouter', model: OPENROUTER_MODELS[0], outcome: 'answered',
      httpStatus: 200, latencyMs: 100 }]);
  }
  // 1e999 parses to Infinity.
  const body = `{"choices":[{"message":{"content":${JSON.stringify(answerJson())}}}],` +
    `"provider":"${'x'.repeat(40)}","usage":{"prompt_tokens":1e999,"cost":1e999}}`;
  const { attempts, result } = collectAttempts(() => new Response(body), { openrouter: 'o' });
  await result;
  assertEquals(attempts, [{ provider: 'openrouter', upstream: 'x'.repeat(40), model: OPENROUTER_MODELS[0],
    outcome: 'answered', httpStatus: 200, latencyMs: 100 }]);
});

const failingBody = (name: string) => new Response(new ReadableStream({
  start(controller) { controller.error(new DOMException('synthetic', name)); },
}));

const REJECTIONS: Array<[string, () => Response | Promise<Response>, string, string]> = [
  ['unreadable body', () => respondRaw('not an HTTP JSON body'), 'invalid_output', 'unreadable_body'],
  ['truncated', () => completion(answerJson(), {}, 'length'), 'invalid_output', 'truncated'],
  ['content filter', () => completion(answerJson(), {}, 'content_filter'), 'invalid_output', 'content_filter'],
  ['no content', () => completion(null), 'invalid_output', 'empty_content'],
  ['blank content', () => completion('  '), 'empty_completion', 'empty_content'],
  ['not JSON', () => completion('prose'), 'invalid_output', 'invalid_json'],
  ['not an object', () => completion('[]'), 'invalid_output', 'wrong_shape'],
  ['extra key', () => completion(answerJson({ extra: 1 })), 'invalid_output', 'wrong_shape'],
  ['empty answer', () => completion(answerJson({ answer: ' ' })), 'invalid_output', 'empty_answer'],
  ['refusal', () => completion(answerJson({ answer: "I don't have that detail on hand." })), 'invalid_output',
    'refusal_text'],
  ['no sourceIds', () => completion(answerJson({ sourceIds: undefined })), 'invalid_evidence', 'missing_source_ids'],
  ['unknown id', () => completion(answerJson({ sourceIds: ['chunk-9'] })), 'invalid_evidence', 'unknown_source_id'],
  ['no citation', () => completion(answerJson({ sourceIds: [] })), 'invalid_evidence', 'no_citation'],
  ['body timeout', () => failingBody('TimeoutError'), 'invalid_output', 'timeout'],
  ['request timeout', () => Promise.reject(new DOMException('synthetic', 'TimeoutError')), 'provider_error',
    'timeout'],
];

for (const [name, reply, outcome, reason] of REJECTIONS) {
  Deno.test(`rejection reason — ${name} is ${reason}, outcome and fallback unchanged`, async () => {
    const { attempts, result } = collectAttempts((_step, call) => call === 1 ? reply() : completion(answerJson()));
    assertEquals((await result).answer, 'Yes.');
    assertEquals(attempts.map(a => [a.provider, a.outcome, a.reason]),
      [['groq', outcome, reason], ['openrouter', 'answered', undefined]]);
  });
}

Deno.test('rejection reason — an HTTP error has none', async () => {
  const { attempts, result } = collectAttempts((_step, call) => call === 1 ? status(503) : completion(answerJson()));
  await result;
  assertEquals(attempts[0], { provider: 'groq', model: GROQ_MODELS[0], outcome: 'provider_error', httpStatus: 503,
    latencyMs: 100 });
});

Deno.test('attempt console event carries the new fields and nothing else', () => {
  let line = '';
  emitChatModelAttempt({ provider: 'openrouter', upstream: 'DeepInfra', model: OPENROUTER_MODELS[0],
    outcome: 'invalid_output', reason: 'invalid_json', httpStatus: 200, latencyMs: 5, promptTokens: 1,
    completionTokens: 2, costUsd: 0.5 }, written => { line = written; });
  assertEquals(JSON.parse(line), { event: 'chat_model_attempt', provider: 'openrouter', upstream: 'DeepInfra',
    model: OPENROUTER_MODELS[0], outcome: 'invalid_output', reason: 'invalid_json', httpStatus: 200, latencyMs: 5,
    promptTokens: 1, completionTokens: 2, costUsd: 0.5 });
});

// ─── Failure capture — chat-observability spec S9, S10, S11 ──────────────────

Deno.test('S10 — only the listed widget report kinds are accepted', () => {
  for (const kind of ['timeout', 'network', 'http_error', 'bad_response']) assert(isClientReportKind(kind), kind);
  for (const kind of ['client_timeout', 'Timeout', '', null, undefined, 1, ['timeout'], 'toString']) {
    assert(!isClientReportKind(kind), String(kind));
  }
});

Deno.test('S11 — only the exact evaluation value marks a row as eval', () => {
  assertEquals(resolveTraffic('eval'), 'eval');
  for (const header of [null, '', 'EVAL', 'eval ', 'visitor', 'admin']) assertEquals(resolveTraffic(header), 'visitor');
});

Deno.test('S9 — background work is handed to the runtime when it can keep it alive', async () => {
  const kept: Array<Promise<unknown>> = [];
  runInBackground(Promise.resolve(), { waitUntil: (promise) => { kept.push(promise); } });
  assertEquals(kept.length, 1);
  // Locally there is no EdgeRuntime, and a rejected task or a broken runtime must not surface.
  runInBackground(Promise.reject(new Error('synthetic')), undefined);
  runInBackground(Promise.resolve(), { waitUntil: () => { throw new Error('synthetic'); } });
  await Promise.all(kept);
});

Deno.test('skipsCache — only the exact value opts out of the answer cache', () => {
  assertEquals(skipsCache('skip'), true);
  for (const header of [null, '', 'SKIP', 'no-cache']) assertEquals(skipsCache(header), false);
});

Deno.test('contact — a hiring question always ends with the email and the WhatsApp number', async () => {
  const reply = async (lang: 'es' | 'en', answer: string, needsContact?: unknown) =>
    (await question([chunk(0.9)], { answer: () => ({ status: 'answered', needsContact, answer, sourceIds: ['chunk-1'] }) },
      { lang })).result.answer;

  assertEquals(await reply('es', 'Sí, está disponible.', true),
    'Sí, está disponible. Puedes escribirle a lueduar15@gmail.com o por WhatsApp al +58 424 709 2980.');
  assertEquals(await reply('en', 'Yes, he is available.', true),
    'Yes, he is available. You can write to him at lueduar15@gmail.com or on WhatsApp at +58 424 709 2980.');
  // Only what is missing is added, whatever spacing the model used.
  assertEquals(await reply('en', 'Yes: lueduar15@gmail.com.', true),
    'Yes: lueduar15@gmail.com. You can also write to him on WhatsApp at +58 424 709 2980.');
  assertEquals(await reply('es', 'Sí: WhatsApp +58 424-7092980.', true),
    'Sí: WhatsApp +58 424-7092980. También puedes escribirle a lueduar15@gmail.com.');
  const complete = 'Yes: lueduar15@gmail.com or +58 424 709 2980.';
  assertEquals(await reply('en', complete, true), complete);
  // Any other question keeps the answer as written; a missing flag does not discard it.
  assertEquals(await reply('en', 'He built Cronix.', false), 'He built Cronix.');
  assertEquals(await reply('en', 'He built Cronix.'), 'He built Cronix.');
  assertEquals(await reply('en', 'He built Cronix', true),
    'He built Cronix. You can write to him at lueduar15@gmail.com or on WhatsApp at +58 424 709 2980.');
});

Deno.test('structured answer — a repeated empty sourceIds does not drop the citations, which stay validated', async () => {
  const reply = (tail: string) => generateStructuredChatAnswer('q', [chunk(0.9)], 'en', {
    providers: buildProviders({ openrouter: 'synthetic' }),
    fetchImpl: () => Promise.resolve(Response.json({ choices: [{ message: {
      content: `{"status":"answered","needsContact":false,"answer":"He built Cronix.",${tail}}`,
    } }] })),
  });
  assertEquals((await reply('"sourceIds":["chunk-1"],"sourceIds":[]')).citedCount, 1);
  for (const tail of ['"sourceIds":[]', '"sourceIds":["chunk-9"],"sourceIds":[]', '"sourceIds":[],"sourceIds":[]']) {
    await assertRejects(() => reply(tail), InvalidLlmResponseError);
  }
  await assertRejects(() => generateStructuredChatAnswer('q', [chunk(0.9)], 'en', {
    providers: buildProviders({ openrouter: 'synthetic' }),
    fetchImpl: () => Promise.resolve(Response.json({ choices: [{ message: { content: JSON.stringify({
      status: 'answered', needsContact: false, answer: 'See "sourceIds": ["chunk-1"]', sourceIds: [],
    }) } }] })),
  }), InvalidLlmResponseError);
});

// ─── Re-ranking ───────────────────────────────────────────────────────────────

const POOL = Array.from({ length: 8 }, (_, i) => chunk(0.8, { id: BigInt(i), content: `chunk ${i}` }));
const FIRST_SIX = POOL.slice(0, 6);
const BOTH = buildRerankers({ voyage: 'voyage-key', openrouter: 'openrouter-key' });
const [VOYAGE, OPENROUTER] = BOTH;
const scores = (...pairs: Array<[number, number]>) =>
  pairs.map(([index, relevance_score]) => ({ index, relevance_score }));
// Best first: 7, 6, ... 0.
const REVERSED = scores(...POOL.map((_, i): [number, number] => [i, i / 10]));
const voyageBody = (data: unknown = REVERSED) => ({ data, usage: { total_tokens: 40 } });
const openrouterBody = (results: unknown = REVERSED) => ({ results, usage: { total_tokens: 42, cost: 0.0002 } });

/** Answers each provider by URL and records the requests. */
function rerankFetch(replies: { voyage?: () => Response; openrouter?: () => Response }) {
  const requests: Request[] = [];
  const fetchImpl = ((input: string | URL | Request, init?: RequestInit) => {
    const request = new Request(input, init);
    requests.push(request);
    const reply = request.url === VOYAGE_RERANK_URL ? replies.voyage : replies.openrouter;
    if (!reply) return Promise.reject(new TypeError('synthetic network failure'));
    return Promise.resolve(reply());
  }) as typeof fetch;
  return { fetchImpl, requests };
}

Deno.test('rerank — constants and chain: Voyage first, a provider without a key is left out', () => {
  assertEquals([RERANK_POOL, RERANK_TIMEOUT_MS, RERANK_ATTEMPT_TIMEOUT_MS], [18, 1800, 1000]);
  assertEquals(BOTH.map((r) => [r.name, r.url, r.model, r.apiKey]), [
    ['voyage', 'https://api.voyageai.com/v1/rerank', 'rerank-3', 'voyage-key'],
    ['openrouter', 'https://openrouter.ai/api/v1/rerank', 'mongodb/rerank-3', 'openrouter-key'],
  ]);
  assertEquals([VOYAGE_RERANK_MODEL, RERANK_MODEL, RERANK_URL], ['rerank-3', 'mongodb/rerank-3', OPENROUTER.url]);
  assertEquals(buildRerankers({ voyage: 'v', openrouter: '' }).map((r) => r.name), ['voyage']);
  assertEquals(buildRerankers({ openrouter: 'o' }).map((r) => r.name), ['openrouter']);
  assertEquals(buildRerankers({}), []);
});

Deno.test('rerank — Voyage reorders and cuts to 6, and OpenRouter is not called', async () => {
  const { fetchImpl, requests } = rerankFetch({ voyage: () => Response.json(voyageBody()) });
  const result = await rerankChunks('a question', POOL, { rerankers: BOTH, fetchImpl });
  assertEquals(result.outcome, 'reranked');
  assertEquals(result.chunks, [7, 6, 5, 4, 3, 2].map((i) => POOL[i]));
  assertEquals([result.httpStatus, result.costUsd, result.totalTokens], [200, 0, 40]);
  assertEquals(result.attempts.map(({ latencyMs: _, ...attempt }) => attempt), [
    { provider: 'voyage', model: 'rerank-3', outcome: 'reranked', httpStatus: 200, costUsd: 0, totalTokens: 40 },
  ]);
  assert(Number.isInteger(result.attempts[0].latencyMs));
  assertEquals(requests.length, 1);
  assertEquals([requests[0].method, requests[0].url], ['POST', VOYAGE_RERANK_URL]);
  assertEquals(requests[0].headers.get('authorization'), 'Bearer voyage-key');
  assertEquals(requests[0].headers.get('content-type'), 'application/json');
  assertEquals(await requests[0].json(),
    { model: 'rerank-3', query: 'a question', documents: POOL.map((c) => c.content) });
});

Deno.test('rerank — OpenRouter request and response shape, long documents cut', async () => {
  const long = chunk(0.8, { content: 'x'.repeat(MAX_CHUNK_CHARS + 5) });
  const { fetchImpl, requests } = rerankFetch({
    openrouter: () => Response.json(openrouterBody(scores([1, 0.9], [0, 0.1]))),
  });
  const result = await rerankChunks('q', [long, POOL[1]], { rerankers: [OPENROUTER], fetchImpl });
  assertEquals(result.chunks, [POOL[1], long]);
  assertEquals([result.costUsd, result.totalTokens], [0.0002, 42]);
  assertEquals(requests[0].url, RERANK_URL);
  assertEquals(requests[0].headers.get('authorization'), 'Bearer openrouter-key');
  assertEquals(await requests[0].json(), {
    model: 'mongodb/rerank-3', query: 'q', documents: ['x'.repeat(MAX_CHUNK_CHARS), 'chunk 1'],
    provider: { data_collection: 'deny' },
  });
});

Deno.test('rerank — equal scores keep the retrieval order', async () => {
  const { fetchImpl } = rerankFetch({
    voyage: () => Response.json(voyageBody(scores([2, 0.5], [0, 0.5], [1, 0.9]))),
  });
  const result = await rerankChunks('q', POOL.slice(0, 3), { rerankers: BOTH, fetchImpl });
  assertEquals(result.chunks, [POOL[1], POOL[0], POOL[2]]);
});

Deno.test('rerank — a Voyage 429 goes straight to OpenRouter and is not a warning', async () => {
  const { fetchImpl, requests } = rerankFetch({
    voyage: () => new Response('slow down', { status: 429 }),
    openrouter: () => Response.json(openrouterBody()),
  });
  const result = await rerankChunks('q', POOL, { rerankers: BOTH, fetchImpl });
  assertEquals(result.outcome, 'reranked');
  assertEquals(result.chunks[0], POOL[7]);
  assertEquals(requests.map((r) => r.url), [VOYAGE_RERANK_URL, RERANK_URL]);
  assertEquals(result.attempts.map((a) => [a.provider, a.outcome, a.httpStatus]),
    [['voyage', 'http_error', 429], ['openrouter', 'reranked', 200]]);
  assertEquals(rerankWarnings(result.attempts), []);
});

Deno.test('rerank — other failures warn, and so does every step of an exhausted chain', async () => {
  const resolved = await rerankChunks('q', POOL, {
    rerankers: BOTH,
    ...rerankFetch({
      voyage: () => new Response('', { status: 500 }),
      openrouter: () => Response.json(openrouterBody()),
    }),
  });
  assertEquals(rerankWarnings(resolved.attempts).map((a) => a.provider), ['voyage']);
  const failed = await rerankChunks('q', POOL, {
    rerankers: BOTH,
    ...rerankFetch({
      voyage: () => new Response('', { status: 429 }),
      openrouter: () => new Response('', { status: 500 }),
    }),
  });
  assertEquals([failed.outcome, failed.httpStatus], ['http_error', 500]);
  assertEquals(failed.chunks, FIRST_SIX);
  assertEquals(rerankWarnings(failed.attempts).map((a) => a.provider), ['voyage', 'openrouter']);
});

Deno.test('rerank — when all fail, the best cosine match keeps a place in the first 6', async () => {
  const pool = POOL.map((c, i) => i === 7 ? { ...c, similarity: 0.95 } : c);
  const result = await rerankChunks('q', pool, { rerankers: BOTH, ...rerankFetch({}) });
  assertEquals(result.chunks, [...pool.slice(0, 5), pool[7]]);
});

const INVALID: Array<[string, unknown]> = [
  ['no results array', 'nope'],
  ['a duplicated index', scores([0, 1], [0, 0.9], [1, 0.8], [2, 0.7], [3, 0.6], [4, 0.5])],
  ['an out-of-range index', scores([8, 1], [1, 0.9], [2, 0.8], [3, 0.7], [4, 0.6], [5, 0.5])],
  ['a fractional index', scores([0.5, 1], [1, 0.9], [2, 0.8], [3, 0.7], [4, 0.6], [5, 0.5])],
  ['a non-finite score', scores([0, 1], [1, 0.9], [2, 0.8], [3, 0.7], [4, 0.6]).concat({ index: 5 } as never)],
  ['too few results', scores([0, 1], [1, 0.9])],
  ['a null item', [null]],
];

for (const [name, results] of INVALID) {
  Deno.test(`rerank — ${name} is invalid_response and keeps the original first 6`, async () => {
    const { fetchImpl } = rerankFetch({ openrouter: () => Response.json(openrouterBody(results)) });
    const result = await rerankChunks('q', POOL, { rerankers: [OPENROUTER], fetchImpl });
    assertEquals([result.outcome, result.httpStatus, result.costUsd], ['invalid_response', 200, 0.0002]);
    assertEquals(result.chunks, FIRST_SIX);
  });
}

Deno.test('rerank — HTTP errors, network rejection and bad JSON never throw, and are not retried', async () => {
  for (const [reply, outcome, httpStatus] of [
    [() => new Response('', { status: 429 }), 'http_error', 429],
    [() => new Response('', { status: 500 }), 'http_error', 500],
    [undefined, 'network', undefined],
    [() => new Response('{ nope'), 'invalid_response', 200],
    [() => new Response(null, { status: 200 }), 'invalid_response', 200],
  ] as const) {
    const { fetchImpl, requests } = rerankFetch({ openrouter: reply });
    const result = await rerankChunks('q', POOL, { rerankers: [OPENROUTER], fetchImpl });
    assertEquals([result.outcome, result.httpStatus], [outcome, httpStatus]);
    assertEquals(result.chunks, FIRST_SIX);
    assertEquals(requests.length, 1);
  }
});

const hangs = ((_input: unknown, init?: RequestInit) =>
  new Promise<Response>((_resolve, reject) => {
    init!.signal!.addEventListener('abort', () => reject(init!.signal!.reason));
  })) as typeof fetch;

Deno.test('rerank — a request that hangs is a timeout', async () => {
  const result = await rerankChunks('q', POOL, { rerankers: [OPENROUTER], fetchImpl: hangs, timeoutMs: 20 });
  assertEquals([result.outcome, result.httpStatus], ['timeout', undefined]);
  assertEquals(result.chunks, FIRST_SIX);
});

Deno.test('rerank — the timeout covers a stalled body, which is cancelled', async () => {
  let cancelled = false;
  const body = new ReadableStream<Uint8Array>({ cancel: () => { cancelled = true; } });
  const result = await rerankChunks('q', POOL, {
    rerankers: [OPENROUTER], timeoutMs: 20, fetchImpl: () => Promise.resolve(new Response(body)),
  });
  assertEquals([result.outcome, result.httpStatus], ['timeout', 200]);
  assertEquals(result.chunks, FIRST_SIX);
  assert(cancelled);
});

Deno.test('rerank — each attempt is capped, so a hung provider leaves time for the next', async () => {
  const fetchImpl = ((input: string, init?: RequestInit) =>
    input === VOYAGE_RERANK_URL ? hangs(input, init) : Promise.resolve(Response.json(openrouterBody()))
  ) as typeof fetch;
  const result = await rerankChunks('q', POOL, { rerankers: BOTH, fetchImpl, attemptTimeoutMs: 20 });
  assertEquals(result.attempts.map((a) => a.outcome), ['timeout', 'reranked']);
});

Deno.test('rerank — the last provider gets all the time left, not the per-attempt cap', async () => {
  const late = ((_url: unknown, init?: RequestInit) => new Promise((resolve, reject) => {
    const timer = setTimeout(() => resolve(Response.json(openrouterBody())), 60);
    init?.signal?.addEventListener('abort', () => { clearTimeout(timer); reject(new Error('aborted')); });
  })) as typeof fetch;
  const result = await rerankChunks('q', POOL,
    { rerankers: [OPENROUTER], fetchImpl: late, timeoutMs: 1000, attemptTimeoutMs: 20 });
  assertEquals(result.outcome, 'reranked');
});

Deno.test('rerank — one deadline for the chain: the rest of it, then no attempt at all', async () => {
  const started = performance.now();
  const both = await rerankChunks('q', POOL, {
    rerankers: BOTH, fetchImpl: hangs, timeoutMs: 60, attemptTimeoutMs: 40,
  });
  assertEquals(both.attempts.map((a) => a.outcome), ['timeout', 'timeout']);
  assert(performance.now() - started < 500);

  let clock = 0;
  const { fetchImpl, requests } = rerankFetch({
    voyage: () => {
      clock += RERANK_TIMEOUT_MS;
      return new Response('', { status: 500 });
    },
  });
  const spent = await rerankChunks('q', POOL, { rerankers: BOTH, fetchImpl, now: () => clock });
  assertEquals(spent.attempts.map((a) => a.provider), ['voyage']);
  assertEquals(requests.length, 1);
  assertEquals(spent.chunks, FIRST_SIX);
});

Deno.test('rerank — fewer than 6 chunks: all of them are needed, and all come back', async () => {
  const three = POOL.slice(0, 3);
  const ok = await rerankChunks('q', three, {
    rerankers: [OPENROUTER],
    ...rerankFetch({ openrouter: () => Response.json(openrouterBody(scores([2, 1], [1, 0.5], [0, 0.1]))) }),
  });
  assertEquals(ok.chunks, [POOL[2], POOL[1], POOL[0]]);
  const short = await rerankChunks('q', three, {
    rerankers: [OPENROUTER],
    ...rerankFetch({ openrouter: () => Response.json(openrouterBody(scores([2, 1], [1, 0.5]))) }),
  });
  assertEquals([short.outcome, short.chunks], ['invalid_response', three]);
});

// ─── Conversation memory ──────────────────────────────────────────────────────

Deno.test('normalizeHistory — anything but a list of valid turns is dropped, never thrown', () => {
  for (const value of [undefined, null, 1, 'x', {}, { length: 3 }, [null, 1, 'x', [], {}],
    [{ question: '', answer: 'a' }, { question: 'q'.repeat(1001), answer: 'a' }, { question: 1, answer: 'a' }],
    [{ question: 'q', answer: '' }, { question: 'q', answer: '   ' }, { question: 'q', answer: 2 }, { question: 'q' }]]) {
    assertEquals(normalizeHistory(value), [], JSON.stringify(value));
  }
});

Deno.test('normalizeHistory — keeps the last 3 valid turns, answers cut to 600 characters', () => {
  const turn = (n: number) => ({ question: `q${n}`, answer: `a${n}`, extra: true });
  assertEquals(normalizeHistory([turn(1), turn(2), turn(3), null, turn(4), { question: 'q5' }]),
    [{ question: 'q2', answer: 'a2' }, { question: 'q3', answer: 'a3' }, { question: 'q4', answer: 'a4' }]);
  const [long] = normalizeHistory([{ question: 'q'.repeat(1000), answer: 'a'.repeat(900) }]);
  assertEquals([long.question.length, long.answer.length], [1000, 600]);
});

Deno.test('normalizeHistory — only the last few entries of a huge list are read', () => {
  const huge = new Array(100_000).fill({ question: 'q', answer: 'a' });
  let reads = 0;
  const watched = new Proxy(huge, {
    get(target, key, receiver) {
      if (typeof key === 'string' && /^\d+$/.test(key)) reads++;
      return Reflect.get(target, key, receiver);
    },
  });
  assertEquals(normalizeHistory(watched).length, 3);
  assert(reads <= 20, `read ${reads} entries`);
});

const HISTORY = [{ question: 'What is Cronix?', answer: 'A SaaS.' }];
const rewriteProviders = buildProviders({ groq: 'synthetic-groq', openrouter: 'synthetic-openrouter' });
const rewritten = (question: unknown, extra: Record<string, unknown> = {}) =>
  Response.json({ choices: [{ message: { content: JSON.stringify({ question }) } }], ...extra });

/** Answers the calls in order and records them. */
function fakeFetch(...replies: Array<(init: RequestInit) => Response | Promise<Response>>) {
  const calls: Array<{ url: string; headers: Record<string, string>; body: Record<string, unknown> }> = [];
  const fetchImpl = (async (url: string, init: RequestInit) => {
    calls.push({ url, headers: init.headers as Record<string, string>, body: JSON.parse(init.body as string) });
    return await replies[calls.length - 1](init);
  }) as unknown as typeof fetch;
  return { calls, fetchImpl };
}

Deno.test('rewriteQuestion — the request each provider receives', async () => {
  const { calls, fetchImpl } = fakeFetch(
    () => new Response('nope', { status: 429 }),
    () => rewritten('How long did Cronix take?', { usage: { prompt_tokens: 300, completion_tokens: 20, cost: 0.00002 } }),
  );
  const result = await rewriteQuestion('how long?', HISTORY, { providers: rewriteProviders, fetchImpl, now: () => 0 });

  assertEquals(result, { question: 'How long did Cronix take?', outcome: 'rewritten', attempts: [
    { provider: 'groq', model: 'openai/gpt-oss-120b', outcome: 'http_error', httpStatus: 429, latencyMs: 0 },
    { provider: 'openrouter', model: 'openai/gpt-oss-120b', outcome: 'rewritten', httpStatus: 200, latencyMs: 0,
      costUsd: 0.00002, promptTokens: 300, completionTokens: 20 },
  ] });
  assertEquals(calls.map(c => [c.url, c.headers.Authorization]),
    [[GROQ_URL, 'Bearer synthetic-groq'], [OPENROUTER_URL, 'Bearer synthetic-openrouter']]);
  const shared = {
    model: 'openai/gpt-oss-120b',
    temperature: 0,
    messages: [
      { role: 'system', content: REWRITE_PROMPT },
      { role: 'user', content: JSON.stringify({
        conversation: [{ visitor: 'What is Cronix?', assistant: 'A SaaS.' }], last_message: 'how long?' }) },
    ],
    response_format: { type: 'json_schema', json_schema: { name: 'standalone_question', strict: true, schema: {
      type: 'object', properties: { question: { type: 'string' } }, required: ['question'],
      additionalProperties: false } } },
  };
  assertEquals(calls[0].body, { ...shared, max_completion_tokens: 400, reasoning_effort: GROQ_REASONING_EFFORT });
  assertEquals(calls[1].body, { ...shared, max_tokens: 400, reasoning: { effort: GROQ_REASONING_EFFORT },
    provider: rewriteProviders[1].requestFields!.provider });
});

Deno.test('rewriteQuestion — the same text is unchanged', async () => {
  const { fetchImpl } = fakeFetch(() => rewritten(' thanks '));
  const result = await rewriteQuestion('thanks', HISTORY, { providers: rewriteProviders, fetchImpl });
  assertEquals([result.question, result.outcome, result.attempts.length], ['thanks', 'unchanged', 1]);
});

Deno.test('rewriteQuestion — every kind of failure moves on, and ends with the original message', async () => {
  const failures: Array<[string, () => Response]> = [
    ['http_error', () => new Response('nope', { status: 500 })],
    ['network', () => { throw new TypeError('offline'); }],
    ['invalid_response', () => new Response('not json')],
    ['invalid_response', () => Response.json(null)],
    ['invalid_response', () => Response.json({ choices: [{ message: { content: 'prose' } }] })],
    ['invalid_response', () => Response.json({ choices: [{ message: { content: 'null' } }] })],
    ['invalid_response', () => rewritten(7)],
    ['invalid_response', () => rewritten('')],
    ['invalid_response', () => rewritten('   ')],
    ['invalid_response', () => rewritten('q'.repeat(1001))],
  ];
  for (const [outcome, reply] of failures) {
    const { fetchImpl } = fakeFetch(reply, reply);
    const result = await rewriteQuestion('how long?', HISTORY, { providers: rewriteProviders, fetchImpl });
    assertEquals([result.question, result.outcome], ['how long?', 'failed'], outcome);
    assertEquals(result.attempts.map(a => a.outcome), [outcome, outcome]);
  }
});

Deno.test('rewriteQuestion — a stalled call or body is cut; the last provider gets the time left', async () => {
  const hang = (init: RequestInit) => new Promise<Response>((_resolve, reject) => {
    init.signal!.addEventListener('abort', () => reject(init.signal!.reason));
  });
  const stalledBody = () => new Response(new ReadableStream({ start() {} }));
  for (const first of [hang, stalledBody]) {
    const { fetchImpl } = fakeFetch(first, async () => {
      await new Promise((r) => setTimeout(r, 40));
      return rewritten('How long did Cronix take?');
    });
    const result = await rewriteQuestion('how long?', HISTORY,
      { providers: rewriteProviders, fetchImpl, timeoutMs: 500, attemptTimeoutMs: 15 });
    assertEquals(result.attempts.map(a => a.outcome), ['timeout', 'rewritten']);
  }
  const { fetchImpl, calls } = fakeFetch(hang, hang);
  // A fixed clock: a real timer can fire just before the deadline and let a second call start.
  const spent = await rewriteQuestion('how long?', HISTORY, {
    providers: rewriteProviders, fetchImpl, timeoutMs: 30, attemptTimeoutMs: 100, now: () => calls.length * 30,
  });
  assertEquals([spent.outcome, spent.question, calls.length], ['failed', 'how long?', 1]);
});

Deno.test('rewriteQuestion — without a provider of that model nothing is called', async () => {
  const { fetchImpl, calls } = fakeFetch();
  const smallOnly = [{ ...rewriteProviders[2] }];
  for (const providers of [[], smallOnly]) {
    assertEquals(await rewriteQuestion('how long?', HISTORY, { providers, fetchImpl }),
      { question: 'how long?', outcome: 'failed', attempts: [] });
  }
  assertEquals(calls.length, 0);
});

// ─── Second look after an abstention ─────────────────────────────────────────

const abstainedReply = () =>
  respond(JSON.stringify({ status: 'abstained', needsContact: false, answer: '', sourceIds: [] }));
const citing = (id: string) =>
  respond(JSON.stringify({ status: 'answered', needsContact: false, answer: 'Yes.', sourceIds: [id] }));
const FIRST = chunk(0.9, { content: 'Fact the pool returned.', source: 'pool.md' });
const CLOSE = chunk(0.8, { content: 'Fact only the closest search returned.', source: 'close.md' });
const SECOND_LOOK_PHRASE = { en: 'A first reading found no answer', es: 'Una primera lectura no encontró respuesta' };
const sentPrompt = (request: { init: RequestInit }): string =>
  JSON.parse(String(request.init.body)).messages[0].content;

/** One OpenRouter provider, so each look is one request. */
function secondLook(
  reply: (call: number, time: { time: number }) => Response | Promise<Response>,
  closest: (time: { time: number }) => Promise<ChunkResult[]> = () => Promise.resolve([FIRST, CLOSE]),
  lang: 'en' | 'es' = 'en',
) {
  const { state, clock } = fakeClock();
  const { fetchImpl, requests } = recordingFetch((_step, call) => reply(call, state));
  const attempts: LlmAttempt[] = [];
  const looked = { count: 0 };
  const result = answerWithSecondLook('Synthetic question', [FIRST], lang, {
    providers: buildProviders({ openrouter: 'o' }), fetchImpl, clock,
    observeAttempt: attempt => { attempts.push(attempt); },
    closest: () => { looked.count++; return closest(state); },
  });
  return { result: result.then(looked => looked.answer), requests, attempts, looked, state };
}

Deno.test('second look — restates the question first and may still abstain', async () => {
  const { result, requests } = secondLook(call => call === 1 ? abstainedReply() : respond(JSON.stringify(
    { plainQuestion: 'Who won?', status: 'unrelated', needsContact: false, answer: '', sourceIds: [] })));
  const abstention = await result;
  assertEquals([abstention.outcome, abstention.answer, abstention.sources], ['abstained', FALLBACK.en, []]);
  const [first, second] = requests.map(r => JSON.parse(String(r.init.body)).response_format.json_schema.schema);
  assertEquals([first.properties.status.enum, first.required[0]], [['answered', 'abstained'], 'status']);
  assertEquals([second.properties.status.enum, second.required[0], Object.keys(second.properties)[0]],
    [['answered', 'abstained', 'unrelated'], 'plainQuestion', 'plainQuestion']);
});

for (const lang of ['en', 'es'] as const) {
  Deno.test(`second look — only a question that is clearly not about Luis gets the off-topic message (${lang})`, async () => {
    for (const [aboutLuis, expected] of [[false, OFF_TOPIC_MESSAGE], [true, FALLBACK], [undefined, FALLBACK]] as const) {
      const { result } = secondLook(call => call === 1 ? abstainedReply() : respond(JSON.stringify(
        { plainQuestion: 'Synthetic?', aboutLuis, status: 'unrelated', needsContact: false, answer: '', sourceIds: [] })),
        undefined, lang);
      assertEquals(await result, { outcome: 'abstained', answer: expected[lang], sources: [], citedCount: 0 });
    }
    for (const contact of ['lueduar15@gmail.com', '+58 424 709 2980']) {
      assertStringIncludes(FALLBACK[lang], contact);
      assertEquals(OFF_TOPIC_MESSAGE[lang].includes(contact), false);
    }
  });
}

Deno.test('second look — never asks the small backup model, which made up a procedure', async () => {
  for (const keys of [{ groq: 'g', openrouter: 'o' }, { groq: 'g' }]) {
    const asked: string[] = [];
    const result = await answerWithSecondLook('Synthetic question', [FIRST], 'en', {
      providers: buildProviders(keys),
      closest: () => Promise.resolve([CLOSE]),
      fetchImpl: (_url, init) => {
        asked.push(JSON.parse(String(init!.body)).model);
        return Promise.resolve(asked.length === 1 ? abstainedReply() : new Response('', { status: 500 }));
      },
    });
    assertEquals(result.answer.outcome, 'abstained');
    assertEquals(asked.slice(1).includes(GROQ_MODELS[1]), false);
    assertEquals(asked.length > 1, true);
  }
});

Deno.test('second look — an answer at the first look never searches again', async () => {
  const { result, requests, looked } = secondLook(() => citing('chunk-1'));
  assertEquals((await result).sources, ['pool.md']);
  assertEquals([looked.count, requests.length], [0, 1]);
});

for (const lang of ['en', 'es'] as const) {
  Deno.test(`second look — an abstention is retried with the closest chunks added (${lang})`, async () => {
    const { result, requests, attempts } = secondLook(
      call => call === 1 ? abstainedReply() : citing('chunk-2'), undefined, lang);
    assertEquals(await result, { outcome: 'answered', answer: 'Yes.', sources: ['close.md'], citedCount: 1 });
    assertEquals(requests.length, 2);
    assertEquals(sentPrompt(requests[0]).includes(SECOND_LOOK_PHRASE[lang]), false);
    const prompt = sentPrompt(requests[1]);
    assertStringIncludes(prompt, SECOND_LOOK_PHRASE[lang]);
    assertStringIncludes(prompt, CLOSE.content);
    assertEquals(prompt.split(FIRST.content).length - 1, 1, 'a chunk already present is not repeated');
    assertEquals(attempts.map(attempt => attempt.outcome), ['abstained', 'answered']);
  });
}

Deno.test('second look — abstaining twice returns the abstention after exactly two looks', async () => {
  const { result, requests, looked } = secondLook(abstainedReply);
  assertEquals(await result, { outcome: 'abstained', answer: FALLBACK.en, sources: [], citedCount: 0 });
  assertEquals([looked.count, requests.length], [1, 2]);
});

for (const [name, fail] of [
  ['a rate limit', () => status(429)],
  ['a network failure', () => Promise.reject(new TypeError('network down'))],
  ['an invalid reply', () => respond('not json')],
] as const) {
  Deno.test(`second look — ${name} keeps the first abstention`, async () => {
    const { result, requests } = secondLook(call => call === 1 ? abstainedReply() : fail());
    assertEquals((await result).outcome, 'abstained');
    assertEquals(requests.length, 2);
  });
}

Deno.test('second look — a failed search still looks again at the original chunks', async () => {
  const { result, requests } = secondLook(
    call => call === 1 ? abstainedReply() : citing('chunk-1'),
    () => Promise.reject(new Error('rpc down')));
  assertEquals((await result).sources, ['pool.md']);
  assertStringIncludes(sentPrompt(requests[1]), SECOND_LOOK_PHRASE.en);
  assertEquals(sentPrompt(requests[1]).includes(CLOSE.content), false);
});

Deno.test('second look — errors of the first look propagate', async () => {
  const { result, looked } = secondLook(() => status(429));
  await assertRejects(() => result, GroqRateLimitError);
  assertEquals(looked.count, 0);
});

Deno.test('second look — both looks share one chain deadline', async () => {
  const late = secondLook((_call, state) => { state.time = 14_500; return abstainedReply(); });
  assertEquals((await late.result).outcome, 'abstained');
  assertEquals([late.looked.count, late.requests.length], [0, 1], 'no time left, no second look');

  // 12 s for the first look and 0.5 s searching leave 2.5 s of the 15.
  const tight = secondLook(
    (call, state) => { if (call === 1) state.time = 12_000; return abstainedReply(); },
    state => { state.time += 500; return Promise.resolve([CLOSE]); });
  await tight.result;
  assertEquals(tight.state.timeouts, [6_000, 2_500]);
});

Deno.test('retrieveClosestChunks — calls match_documents and throws on error', async () => {
  const calls: Array<{ fn: string; params: Record<string, unknown> }> = [];
  const opts = { embedding: [0.1], lang: 'es' as const, matchCount: SECOND_LOOK_COUNT };
  const rows = await retrieveClosestChunks((fn, params) => {
    calls.push({ fn, params });
    return Promise.resolve({ data: [CLOSE], error: null });
  }, opts);
  assertEquals(rows, [CLOSE]);
  assertEquals(calls, [{ fn: 'match_documents', params: { query_embedding: [0.1], query_lang: 'es', match_count: 14 } }]);
  await assertRejects(() => retrieveClosestChunks(
    () => Promise.resolve({ data: null, error: { message: 'boom' } }), opts), Error, 'match_documents RPC error');
});

Deno.test('buildSystemPrompt — states the English level as written and answers privacy with security controls', () => {
  for (const [lang, english, privacy] of [
    ['es', 'no concluyas que está cómodo',
      'Las preguntas sobre privacidad, hackeos o protección de datos son de seguridad'],
    ['en', 'do not conclude that he is comfortable',
      'Questions about privacy, hacking or data protection are about security'],
  ] as const) {
    const prompt = buildSystemPrompt([chunk(0.9)], lang);
    assertStringIncludes(prompt, english);
    assertStringIncludes(prompt, privacy);
  }
});

// ─── Language of the message ──────────────────────────────────────────────────

const otherPage = (lang: 'es' | 'en') => lang === 'es' ? 'en' : 'es';

Deno.test('resolveMessageLang — every evaluation question keeps its language on the other page', () => {
  const cases = [...GROUNDING, ...AVAILABILITY, ...REPHRASED].filter((c) => !c.history);
  assertEquals(cases.filter((c) => resolveMessageLang(c.ask, otherPage(c.lang)) !== c.lang).map((c) => c.ask), []);
  // Typed by a visitor on the English page and answered in English.
  assertEquals(resolveMessageLang('como limitaste las alucionaciones?', 'en'), 'es');
});

Deno.test('resolveMessageLang — unseen messages are never taken for the other language', () => {
  for (const lang of ['es', 'en'] as const) {
    assertEquals(UNSEEN_MESSAGES[lang].filter((m) => resolveMessageLang(m, lang) !== lang), []);
    // From the other page only one or two words may follow the page.
    const missed = UNSEEN_MESSAGES[lang].filter((m) => resolveMessageLang(m, otherPage(lang)) !== lang);
    assertEquals(missed.filter((m) => (m.match(/\p{L}+/gu) ?? []).length > 2), []);
  }
});

Deno.test('resolveMessageLang — phrases without grammar words use the detector', () => {
  assertEquals(resolveMessageLang('crear cuenta gratis', 'en'), 'es');
  assertEquals(resolveMessageLang('cool portfolio man great work', 'es'), 'en');
});

Deno.test('resolveMessageLang — the page decides when the words do not', () => {
  for (const page of ['es', 'en'] as const) {
    for (const message of ['Cronix?', 'Python', 'LangGraph RAG', '¿Cuántas pruebas tiene Cronix and how many are passing?']) {
      assertEquals(resolveMessageLang(message, page), page, message);
    }
  }
});

// ─── Routing, judgement answers and the claim check ──────────────────────────

const CRITERION = chunk(0.9, { content: 'His criterion: measure first. In 2026, 1.17 million queries, 600.000 rows.',
  source: CRITERIA_SOURCE });
const WORK = chunk(0.9, { content: 'At Acme he built a queue.', source: 'cv.md' });
const NEAR = chunk(0.8, { content: 'He also ran a load test.', source: 'near.md' });

type Kind = 'answer' | 'judgement' | 'check' | 'join';
type Sent = { kind: Kind; system: string; user: string; body: Record<string, any> };
type Reply = (sent: Sent, time: { time: number }) => unknown;

const SCHEMAS: Record<string, Kind> = { portfolio_chat_answer: 'answer', answer_parts: 'judgement',
  claim_check: 'check', joined_answer: 'join' };
const written = (answer: string, extra: Record<string, unknown> = {}) =>
  ({ status: 'answered', needsContact: false, answer, sourceIds: ['chunk-1'], ...extra });
const nothing = { status: 'abstained', needsContact: false, answer: '', sourceIds: [] };
const part = (type: 'position' | 'fact' | 'gap', text: string, ...sourceIds: string[]) => ({ type, text, sourceIds });
const parts = (list: ReturnType<typeof part>[], extra: Record<string, unknown> = {}) =>
  ({ kind: 'judgement', answered: true, needsContact: false, ...extra,
    ...(list[0] && list[0].type !== 'gap' ? { opening: list[0], parts: list.slice(1) } : { opening: part('fact', ''), parts: list }) });
const quote = (source: number, text: string, owner = 'Luis') => ({ source, quote: text, owner });
/** Every numbered source in a check's input, quoted whole: the test sources are one line each. */
const quotesIn = (input: string) => [...input.matchAll(/^\[(\d+)\](?: \(this chat\))?\n(.*)$/gm)]
  .map(([, source, text]) => quote(Number(source), text));
/** A verdict on one statement: unchanged ones come back with no text. */
const verdict = (quotes: ReturnType<typeof quote>[], extra: Record<string, unknown> = {}) =>
  ({ quotes, about: 'Luis', kind: 'claim', helps: true, added: '', text: '', comparedWith: '', ...extra });
/** A check reply, one verdict per statement in order. */
const results = (...verdicts: ReturnType<typeof verdict>[]) =>
  ({ results: verdicts.map((entry, statement) => ({ statement, ...entry })) });
const checkedAs = (...verdicts: ReturnType<typeof verdict>[]): Reply => () => results(...verdicts);
const statementsIn = (input: string) => [...input.matchAll(/^STATEMENT \d+: (.*)$/gm)].map(([, text]) => text);
const unchanged: Reply = ({ system, user }) => results(...statementsIn(user).map(text =>
  verdict(quotesIn(system), /lueduar15|\+58/.test(text) ? { kind: 'contact' } : {})));

const supported = verdict([quote(1, 'At Acme he built a queue.')]);
const unsupported = verdict([], { added: 'the best' });

/** `replies` answers by the kind of request; a check nobody scripted finds nothing to correct. */
async function question(
  chunks: ChunkResult[],
  replies: Partial<Record<Kind, Reply>>,
  opts: { lang?: 'en' | 'es'; keys?: { groq?: string; openrouter?: string }; message?: string } = {},
) {
  const { state, clock } = fakeClock();
  const sent: Sent[] = [];
  const attempts: LlmAttempt[] = [];
  const looked = { count: 0 };
  const result = await answerQuestion(opts.message ?? 'Synthetic question about 2026?', chunks, opts.lang ?? 'en', {
    providers: buildProviders(opts.keys ?? { openrouter: 'o' }),
    clock,
    observeAttempt: attempt => { attempts.push(attempt); },
    closest: () => { looked.count++; return Promise.resolve([WORK, NEAR]); },
    fetchImpl: (_url, init) => {
      const body = JSON.parse(String(init!.body));
      const request = { kind: SCHEMAS[body.response_format?.json_schema.name] ?? 'answer',
        system: body.messages[0].content, user: body.messages[1].content, body };
      // A model without a strict schema gets no response_format; only the answer path uses it.
      sent.push(request);
      const reply = (replies[request.kind] ?? unchanged)(request, state);
      return Promise.resolve(reply instanceof Response ? reply : respond(JSON.stringify(reply)));
    },
  });
  return { result, sent, kinds: sent.map(s => s.kind), attempts, looked, state };
}

Deno.test('routing — only a criterion ranked first goes to the judgement generator', async () => {
  const judged = await question([CRITERION, WORK],
    { judgement: () => parts([part('position', 'He measures first', 'chunk-1')]) });
  assertEquals(judged.kinds, ['judgement', 'check']);
  assertEquals(judged.result, { outcome: 'answered', answer: 'He measures first.', sources: [CRITERIA_SOURCE],
    citedCount: 1, verified: true });
  const live = await question([WORK, CRITERION], { answer: () => written('He built a queue.') });
  assertEquals(live.kinds, ['answer', 'check']);
  assertEquals(live.result, { outcome: 'answered', answer: 'He built a queue.', sources: ['cv.md'], citedCount: 1,
    verified: true });
  assertEquals(live.attempts.map(a => a.step), ['answer', 'check']);
  assertEquals(judged.attempts.map(a => a.step), ['judgement', 'check']);
});

Deno.test('routing — a question that asks for his judgement leaves the live generator, if a criterion was found', async () => {
  const { result, kinds, sent, looked } = await question([WORK, CRITERION], {
    answer: () => ({ ...nothing, asksJudgement: true }),
    judgement: () => parts([part('position', 'He measures first.', 'chunk-2')]),
  });
  assertEquals([kinds, looked.count], [['answer', 'judgement', 'check'], 0]);
  assertEquals([result.outcome, result.answer], ['answered', 'He measures first.']);
  const { required } = sent[0].body.response_format.json_schema.schema;
  assertEquals(required[0], 'asksJudgement');
  assertStringIncludes(sent[0].system, 'asksJudgement');

  // Without a criterion there is nothing to answer it with, and the request stays as it was.
  const plain = await question([WORK], { answer: () => written('He built a queue.') });
  assertEquals(plain.sent[0].system.includes('asksJudgement'), false);
  assertEquals('asksJudgement' in plain.sent[0].body.response_format.json_schema.schema.properties, false);
});

Deno.test('routing — a fact question with a criterion among its chunks keeps the live answer', async () => {
  const { result, kinds } = await question([WORK, CRITERION],
    { answer: () => written('He built a queue.', { asksJudgement: false }) });
  assertEquals([kinds, result.answer], [['answer', 'check'], 'He built a queue.']);
});

Deno.test('claim check — sentences with nothing supported or repeated are left out', async () => {
  const { result } = await question([WORK, chunk(0.8, { content: 'CHAT', source: CHAT_SOURCE })], {
    answer: () => written('He built a queue. He is the best. He built it.'),
    check: checkedAs(supported, unsupported, verdict(supported.quotes, { helps: false })),
  });
  assertEquals([result.answer, result.verified], ['He built a queue.', true]);
});

Deno.test('claim check — the source about this chat is marked as such', async () => {
  const { sent } = await question([WORK, chunk(0.8, { content: 'CHAT', source: CHAT_SOURCE })],
    { answer: () => written('He built a queue.') });
  assertStringIncludes(sent[1].system, '[2] (this chat)\nCHAT');
});

Deno.test('judgement — the answer opens with a position or a fact, never with what is missing', async () => {
  const { sent, result } = await question([CRITERION],
    { judgement: () => parts([part('fact', 'He measures first.', 'chunk-1'), part('gap', 'The cost is not documented.')]) });
  const { properties, required } = sent[0].body.response_format.json_schema.schema;
  // The source comes first and there is no type that could make it a gap.
  assertEquals(Object.keys(properties.opening.properties), ['sourceIds', 'text']);
  assertEquals(required.includes('opening'), true);
  assertEquals(result.answer, 'He measures first. The cost is not documented.');
});

Deno.test('claim check — a part that only repeats an earlier one is left out', async () => {
  const { result } = await question([CRITERION, WORK], {
    judgement: () => parts([part('position', 'He measures first.', 'chunk-1'), part('fact', 'Measuring comes first.', 'chunk-1')]),
    check: checkedAs(verdict([quote(1, CRITERION.content)]),
      verdict([quote(1, CRITERION.content)], { helps: false })),
  });
  assertEquals([result.answer, result.verified], ['He measures first.', true]);
});

Deno.test('routing — the judgement prompt carries the facts with their ids and the language', async () => {
  const { sent } = await question([CRITERION, WORK],
    { judgement: () => parts([part('position', 'Mide primero.', 'chunk-1')]) }, { lang: 'es' });
  assertStringIncludes(sent[0].system, 'Answer in neutral Spanish');
  assertStringIncludes(sent[0].system, `INFORMACIÓN SOBRE LUIS:\n[1] (chunk-1 | ${CRITERIA_SOURCE})`);
  const schema = sent[0].body.response_format.json_schema.schema;
  assertEquals(schema.properties.parts.items.properties.sourceIds.items.enum, ['chunk-1', 'chunk-2']);
  assertEquals(schema.properties.plainQuestion, undefined);
});

Deno.test('claim check — a detail added to a live answer is corrected, against every chunk and the question', async () => {
  const { result, sent } = await question([WORK, NEAR], {
    answer: () => written('He built a fast queue.'),
    check: checkedAs(verdict(supported.quotes, { added: 'fast', text: '**He built a queue.** (chunk-1)' })),
  });
  assertEquals([result.answer, result.verified], ['He built a queue.', true]);
  assertStringIncludes(sent[1].system, `SOURCES\n[1]\n${WORK.content}\n\n---\n\n[2]\n${NEAR.content}`);
  assertEquals(sent[1].user, 'QUESTION\nSynthetic question about 2026?\n\nSTATEMENT 0: He built a fast queue.');
});

const UNCHECKED = { outcome: 'abstained' as const, answer: BUSY_MESSAGE.en, sources: [], citedCount: 0, verified: false };

for (const [name, check] of [
  ['an error', () => status(500)],
  ['an unreadable reply', () => respond('not json')],
] as const) {
  Deno.test(`claim check — after ${name}, no unchecked text is sent`, async () => {
    const facts = await question([WORK], { answer: () => written('He built a queue.'), check });
    const judgement = await question([CRITERION], {
      judgement: () => parts([part('fact', 'He saw 1.17 million queries.', 'chunk-1')]), check });
    assertEquals([facts.result, judgement.result], [UNCHECKED, UNCHECKED]);
  });
}

Deno.test('claim check — contact details are added after it, never sent to it', async () => {
  const { result, sent } = await question([WORK], { answer: () => written('Yes, he is available.', { needsContact: true }) });
  assertEquals(sent[1].user.includes('lueduar15'), false);
  assertEquals(result.answer,
    'Yes, he is available. You can write to him at lueduar15@gmail.com or on WhatsApp at +58 424 709 2980.');
  const judged = await question([CRITERION],
    { judgement: () => parts([part('fact', 'He is available.', 'chunk-1')], { needsContact: true }) });
  assertEquals(judged.sent[1].user.includes('lueduar15'), false);
  assertStringIncludes(judged.result.answer, 'lueduar15@gmail.com');
});

Deno.test('judgement — the cited chunks are listed once, and unsupported parts are dropped', async () => {
  const { result, sent } = await question([CRITERION, WORK, NEAR], {
    judgement: () => parts([
      part('position', 'He measures first.', 'chunk-1'),
      part('fact', 'No source for this.'),
      part('fact', 'Unknown source.', 'chunk-9'),
      part('fact', 'He built a queue at Acme.', 'chunk-2'),
      part('fact', 'He cut it by 40%.', 'chunk-2'),
      part('fact', 'There were 600,000 rows and 1,17 million queries in 2026', 'chunk-1'),
      part('gap', 'I do not have the cost', 'chunk-2'),
    ]),
    check: checkedAs(verdict([quote(1, CRITERION.content)]), verdict([quote(2, WORK.content)], { added: 'built' }),
      verdict([quote(2, WORK.content)]), verdict([quote(1, CRITERION.content)])),
  });
  const [, check] = sent;
  assertEquals(statementsIn(check.user).length, 4);
  assertStringIncludes(check.system, `SOURCES\n[1]\n${CRITERION.content}\n\n---\n\n[2]\n${WORK.content}`);
  assertEquals([check.system.split(WORK.content).length - 1, check.system.includes(NEAR.content)], [1, false]);
  assertEquals(result, { outcome: 'answered',
    answer: 'He measures first. There were 600,000 rows and 1,17 million queries in 2026. I do not have the cost.',
    sources: [CRITERIA_SOURCE], citedCount: 1, verified: true });
});

Deno.test('judgement — a gap alone is never an answer: it retries with the closest chunks', async () => {
  let calls = 0;
  const { result, sent, looked } = await question([CRITERION], { judgement: () => ++calls === 1
    ? parts([part('gap', 'I do not have that.')])
    : parts([part('fact', 'He ran a load test.', 'chunk-3'), part('gap', 'I do not have the result.')]) });
  assertEquals(looked.count, 1);
  assertStringIncludes(sent[1].system, NEAR.content);
  assertStringIncludes(sent[1].system, 'Then answer plainQuestion.');
  assertEquals(sent[1].body.response_format.json_schema.schema.required[0], 'plainQuestion');
  assertEquals([result.answer, result.sources], ['He ran a load test. I do not have the result.', ['near.md']]);

  const empty = await question([CRITERION], { judgement: () => parts([part('gap', 'I do not have that.')]) });
  assertEquals(empty.result, { outcome: 'abstained', answer: FALLBACK.en, sources: [], citedCount: 0, verified: true });
});

Deno.test('judgement — answered=false retries once, and a failed retry keeps the closest fact', async () => {
  let calls = 0;
  const { result, kinds } = await question([CRITERION], { judgement: () => ++calls === 1
    ? parts([part('fact', 'He measures first.', 'chunk-1')], { answered: false }) : status(500) });
  assertEquals(kinds, ['judgement', 'judgement', 'check']);
  assertEquals(result.answer, 'He measures first.');
});

for (const [name, owner, about, answer] of [
  ['of another project is dropped', 'Acme', 'this chat', FALLBACK.en],
  ['of the same project is kept', 'Acme', 'Acme Corp', 'It has a queue.'],
  ['true of Luis in general is kept', 'Luis', 'Acme', 'It has a queue.'],
] as const) {
  Deno.test(`claim check — a quote ${name}`, async () => {
    const { result } = await question([WORK], {
      answer: () => written('It has a queue.'),
      check: checkedAs(verdict([quote(1, WORK.content, owner)], { about })),
    });
    assertEquals(result.answer, answer);
  });
}

Deno.test('claim check — an unreadable reply is asked once more', async () => {
  let calls = 0;
  const { result, sent } = await question([WORK], {
    answer: () => written('He built a queue. He made it up.'),
    check: () => ++calls === 1 ? respond('{"results": [')
      : results(verdict([quote(1, WORK.content)]), verdict([])),
  });
  assertEquals([result.answer, result.verified], ['He built a queue.', true]);
  assertEquals(sent.filter(({ kind }) => kind === 'check').map(({ body }) => body.reasoning.effort), ['medium', 'medium']);
});

for (const [name, joined, expected] of [
  ['joined again as one text', 'He built a queue and tested it.', 'He built a queue and tested it.'],
  ['kept as they were if the join adds a figure', 'He built 3 queues and tested them.', 'He built a queue. He also tested it.'],
] as const) {
  Deno.test(`claim check — statements that lost one are ${name}`, async () => {
    const { result, sent } = await question([WORK], {
      answer: () => written('He made it up. He built a queue. He also tested it.'),
      check: () => results(verdict([]), verdict([quote(1, WORK.content)]), verdict([quote(1, WORK.content)])),
      join: () => ({ answer: joined }),
    });
    assertEquals([result.answer, result.verified], [expected, true]);
    assertEquals(sent.at(-1)!.user.includes('He made it up.'), false);
  });
}

Deno.test('claim check — a quote may skip words of its passage, not bring its own', async () => {
  const LONG = chunk(0.9, { source: 'cv.md',
    content: 'Model out of the critical path: if the data is in the database, code answers it first (Acme, Globex).' });
  const say = async (text: string) => (await question([LONG], {
    answer: () => written('He keeps the model out.'), check: () => results(verdict([quote(1, text)])),
  })).result.answer;
  assertEquals([await say('Model out of the critical path (Acme, Globex)'), await say('Model out of the budget for good reasons')],
    ['He keeps the model out.', FALLBACK.en]);
});

Deno.test('claim check — an answer that lost its first sentence does not open with "also"', async () => {
  const { result } = await question([WORK], {
    answer: () => written('He made it up. Also, he built a queue.'),
    check: () => results(verdict([]), verdict([quote(1, WORK.content)])),
    join: () => ({ answer: 'Also, he built a queue.' }),
  });
  assertEquals(result.answer, 'He built a queue.');
});

Deno.test('claim check — a comparison needs a source that speaks of the other side', async () => {
  const say = async (comparedWith: string) => (await question([WORK], {
    answer: () => written('He built a queue faster than usual.'),
    check: () => results(verdict([quote(1, WORK.content)], { comparedWith })),
  })).result.answer;
  assertEquals([await say('a web search'), await say('')], [FALLBACK.en, 'He built a queue faster than usual.']);
});

for (const [name, second, expected] of [
  ['stays when the second reading accepts it', true, 'He built a queue.'],
  ['is dropped when both readings say that it does not help', false, FALLBACK.en],
] as const) {
  Deno.test(`claim check — a stated answer ${name}`, async () => {
    let calls = 0;
    const { result } = await question([WORK], {
      answer: () => written('He built a queue.'),
      check: () => results(verdict([quote(1, WORK.content)], { helps: ++calls === 1 ? false : second })),
    });
    assertEquals([result.answer, calls], [expected, 2]);
  });
}

Deno.test('claim check — what is said of this chat needs a quote about this chat', async () => {
  const say = async (owner: string) => (await question([WORK], {
    answer: () => written('The chat has a queue.'),
    check: () => results(verdict([quote(1, WORK.content, owner)], { about: owner })),
  })).result.answer;
  assertEquals([await say('Acme'), await say('this chat')], [FALLBACK.en, 'The chat has a queue.']);
});

Deno.test('claim check — a contact sentence is kept as written', async () => {
  const { result } = await question([WORK], {
    answer: () => written('He built a queue. Write to him at lueduar15@gmail.com.'),
    check: () => results(verdict([quote(1, WORK.content)]), verdict([], { kind: 'contact', helps: false, added: 'the email' })),
  });
  assertEquals(result.answer, 'He built a queue. Write to him at lueduar15@gmail.com.');
});

Deno.test('claim check — a long answer is checked in groups that each see the whole answer', async () => {
  const draft = ['He built a queue.', 'He built it at Acme.', 'It was a queue.', 'He made it up.', 'Acme has a queue.'];
  const { result, sent } = await question([WORK], {
    answer: () => written(draft.join(' ')),
    check: ({ user }) => ({ results: draft.flatMap((_, i) => (user.split('Return results only for')[1] ?? '').includes(`STATEMENT ${i}`)
      ? [{ statement: i, ...verdict(i === 3 ? [] : [quote(1, WORK.content)]) }] : []) }),
  });
  const checks = sent.filter(({ kind }) => kind === 'check');
  assertEquals(checks.map(({ user }) => user.split('Return results only for')[1].trim()),
    ['STATEMENT 0, STATEMENT 1, STATEMENT 2.', 'STATEMENT 3, STATEMENT 4.']);
  assertEquals(checks.every(({ user }) => draft.every(sentence => user.includes(sentence))), true);
  assertEquals([result.answer, result.verified], [draft.filter((_, i) => i !== 3).join(' '), true]);
});

Deno.test('judgement — a question called unrelated once is read again before turning the visitor away', async () => {
  let round = 0;
  const { result } = await question([CRITERION], { judgement: () => ++round === 1
    ? parts([], { kind: 'unrelated', answered: false }) : parts([part('position', 'He measures first.', 'chunk-1')]) });
  assertEquals([round, result.outcome, result.answer], [2, 'answered', 'He measures first.']);
});

Deno.test('judgement — an unrelated question gets the off-topic message, unchecked', async () => {
  const { result, kinds } = await question([CRITERION], { judgement: () => parts([], { kind: 'unrelated', answered: false }) });
  assertEquals(result, { outcome: 'abstained', answer: OFF_TOPIC_MESSAGE.en, sources: [], citedCount: 0, verified: true });
  assertEquals(kinds, ['judgement', 'judgement']);
});

Deno.test('abstention — becomes the closest fact and the gap, from all the chunks seen', async () => {
  const { result, sent, kinds, looked } = await question([WORK], {
    answer: () => nothing,
    judgement: () => parts([part('fact', 'He ran a load test', 'chunk-2'), part('gap', 'I do not have the date.')],
      { answered: false }),
  });
  assertEquals(kinds, ['answer', 'answer', 'judgement', 'check']);
  assertEquals(looked.count, 1);
  assertStringIncludes(sent[2].system, NEAR.content);
  assertStringIncludes(sent[2].system, 'Then answer plainQuestion.');
  assertEquals([result.outcome, result.answer], ['answered', 'He ran a load test. I do not have the date.']);
});

for (const [name, judgement] of [
  ['fails', () => status(500)],
  ['leaves nothing real', () => parts([part('gap', 'I do not have that.')])],
] as const) {
  Deno.test(`abstention — stays one when the judgement generator ${name}`, async () => {
    const { result, kinds } = await question([WORK], { answer: () => nothing, judgement });
    assertEquals(kinds, ['answer', 'answer', 'judgement']);
    assertEquals(result, { outcome: 'abstained', answer: FALLBACK.en, sources: [], citedCount: 0, verified: true });
  });
}

Deno.test('abstention — the off-topic message is left as it is', async () => {
  let calls = 0;
  const { result, kinds } = await question([WORK], { answer: () => ++calls === 1
    ? nothing : { ...nothing, status: 'unrelated', aboutLuis: false, plainQuestion: 'Who won?' } });
  assertEquals([result.answer, kinds.length], [OFF_TOPIC_MESSAGE.en, 2]);
});

Deno.test('deadline — every call of one question shares it, and a spent one skips the check', async () => {
  const at = (ms: number, value: unknown): Reply => (_sent, time) => { time.time += ms; return value; };
  const shared = await question([WORK], {
    answer: at(5_000, nothing), judgement: at(2_500, parts([part('fact', 'He built a queue.', 'chunk-1')])),
  });
  // 6 s is the cap of one attempt: 15 - 5 - 5 leaves 5 for the judgement, then 2.5 for its check.
  assertEquals(shared.state.timeouts, [6_000, 6_000, 5_000, 2_500]);
  const spent = await question([WORK], { answer: at(14_500, written('He built a queue.')) });
  assertEquals([spent.kinds, spent.result], [['answer'], UNCHECKED]);
});

Deno.test('models — the small one never checks or judges, even when the large one fails', async () => {
  const asked: string[] = [];
  const limited: Reply = ({ kind, body }) => { asked.push(`${kind} ${body.model}`); return status(429); };
  const keys = { groq: 'g' };
  await assertRejects(() => question([CRITERION], { judgement: limited }, { keys }), GroqRateLimitError);
  await question([CRITERION], { judgement: () => parts([part('fact', 'He measures first.', 'chunk-1')]),
    check: limited }, { keys });
  await question([WORK], { answer: () => written('He built a queue.'), check: limited }, { keys });
  // Each check is asked twice: a failed one is retried once.
  assertEquals(asked, ['judgement', 'check', 'check', 'check', 'check'].map(kind => `${kind} ${GROQ_MODELS[0]}`));
});

Deno.test('models — the check asks for more reasoning in each provider\'s own fields', async () => {
  for (const [keys, expected] of [
    [{ groq: 'g' }, { max_completion_tokens: 3000, reasoning_effort: 'medium' }],
    [{ openrouter: 'o' }, { max_tokens: 3000, reasoning: { effort: 'medium' } }],
  ] as const) {
    const { sent } = await question([WORK], { answer: () => written('He built a queue.') }, { keys });
    const [answer, check] = sent.map(({ body }) => {
      const { model: _model, messages: _messages, temperature: _temperature, response_format: _format, ...fields } = body;
      return fields;
    });
    assertEquals(check, { ...answer, ...expected });
    assertEquals(JSON.stringify(answer).includes('medium'), false);
  }
});

const KIURA = chunk(0.8, { content: '### Backend Developer | Kiura - Teletherapy Platform', source: 'kiura.md' });
const abstained = { outcome: 'abstained' as const, answer: FALLBACK.en, sources: [], citedCount: 0, verified: true };

Deno.test('claim check — a claim needs a quote that is really in the source it numbers', async () => {
  const { result, sent } = await question([WORK, NEAR], {
    answer: () => written('He built a queue. He ran a team. He ran a load. He tested it.'),
    check: checkedAs(
      supported,
      verdict([quote(1, 'At Acme he ran a team of five.')]),
      verdict([quote(1, NEAR.content), quote(7, NEAR.content)]),
      verdict([quote(2, 'load test')]),
    ),
  });
  assertEquals([result.answer, result.verified, result.sources], ['He built a queue.', true, ['cv.md']]);
  const { required } = sent[1].body.response_format.json_schema.schema.properties.results.items;
  assertEquals(required, ['statement', 'quotes', 'about', 'kind', 'helps', 'added', 'text', 'comparedWith']);
});

Deno.test('claim check — both paths send one prompt, which asks for short quotes and no copy of the text', async () => {
  const live = await question([WORK], { answer: () => written('He built a queue.') });
  const judged = await question([WORK], { answer: () => nothing,
    judgement: () => parts([part('fact', 'He built a queue.', 'chunk-1')]) });
  const [a, b] = [live.sent.at(-1)!, judged.sent.at(-1)!];
  assertEquals([a.system.split('\nSOURCES\n')[0], a.body.response_format], [b.system.split('\nSOURCES\n')[0], b.body.response_format]);
  assertStringIncludes(a.system, '3 to 12 words');
  assertStringIncludes(a.system, 'Leave text empty when added is empty');
});

Deno.test('claim check — an unchanged statement keeps its own words, an added detail takes the correction', async () => {
  const { result } = await question([WORK], {
    answer: () => written('He built a queue. He built a fast queue. He is the best.'),
    check: checkedAs(verdict(supported.quotes, { text: 'ignored' }),
      verdict(supported.quotes, { added: 'fast', text: 'He also built that queue.' }), unsupported),
  });
  assertEquals(result.answer, 'He built a queue. He also built that queue.');
});

Deno.test('claim check — a statement with no result is dropped', async () => {
  const { result } = await question([WORK], {
    answer: () => written('He built a queue. He built it twice.'), check: checkedAs(supported) });
  assertEquals(result.answer, 'He built a queue.');
});

Deno.test('claim check — splitting the draft into sentences loses nothing of it', async () => {
  const draft = 'La llamada quedó agendada a las 10 a.m. en Mérida.  Cuesta 0,06 USD y está en github.com/x, '
    + 'o llama al +58 424 709 2980.\n\nEso es todo.';
  const source = chunk(0.9, { content: draft.replace(/\s+/g, ' '), source: 'cv.md' });
  const { result, sent } = await question([source], { answer: () => written(draft),
    check: ({ system, user }) => results(...statementsIn(user).map(() => verdict(quotesIn(system)))) });
  assertEquals(statementsIn(sent[1].user), ['La llamada quedó agendada a las 10 a.m. en Mérida.',
    'Cuesta 0,06 USD y está en github.com/x, o llama al +58 424 709 2980.', 'Eso es todo.']);
  assertEquals(result.answer, draft);
});

Deno.test('claim check — a quote may differ in case, accents and punctuation, or by a word when long', async () => {
  const source = chunk(0.9, { content: 'En Mérida — él montó la cola de “pedidos” con reintentos y alertas.',
    source: 'cv.md' });
  for (const copied of ['en merida, el MONTO la cola de "pedidos"',
    'En Mérida él montó una cola de pedidos con reintentos y alertas']) {
    const { result } = await question([source], {
      answer: () => written('He built a queue.'),
      check: checkedAs(verdict([quote(1, copied)])),
    });
    assertEquals(result.answer, 'He built a queue.', copied);
  }
});

Deno.test('claim check — a figure must be in a quoted source or in the question', async () => {
  const { result } = await question([WORK, chunk(0.8, { content: 'He saved 40% of the time.', source: 'b.md' })], {
    answer: () => written('He built a queue in 2026. He saved 40%.'),
    check: checkedAs(supported, supported),
  });
  assertEquals(result.answer, 'He built a queue in 2026.');
});

Deno.test('claim check — a project name must be in a quoted source, even when the question names it', async () => {
  const draft = () => written('He built a queue. At Kiura he built a queue.');
  const opts = { message: 'What did he build at Kiura?' };
  const { result } = await question([WORK, KIURA], { answer: draft, check: checkedAs(supported, supported) }, opts);
  assertEquals(result.answer, 'He built a queue.');
  const quoted = await question([WORK, KIURA],
    { answer: draft, check: checkedAs(supported, verdict([quote(2, KIURA.content)])) }, opts);
  assertEquals(quoted.result.answer, 'He built a queue. At Kiura he built a queue.');
  const judged = await question([CRITERION, KIURA],
    { judgement: () => parts([part('fact', 'At Kiura he measured first.', 'chunk-1')]) }, opts);
  assertEquals(judged.result, abstained);
});

Deno.test('judgement — the citations are the chunks whose quotes were verified, not the claimed ids', async () => {
  const { result } = await question([CRITERION, WORK, NEAR], {
    judgement: () => parts([part('fact', 'He built a queue.', 'chunk-1'), part('fact', 'He ran a load test.', 'chunk-2')]),
    // Each statement is quoted from the source the other part cited.
    check: checkedAs(verdict([quote(2, WORK.content)]), verdict([quote(1, CRITERION.content), quote(2, 'not there at all')])),
  });
  assertEquals([result.sources, result.citedCount], [['cv.md', CRITERIA_SOURCE], 2]);
});

Deno.test('claim check — a statement that does not help answer the question is dropped', async () => {
  const { result, sent } = await question([CRITERION, WORK], {
    judgement: () => parts([part('position', 'He measures first.', 'chunk-1'), part('fact', 'He built a queue.', 'chunk-2')]),
    check: checkedAs(verdict([quote(1, CRITERION.content)]), verdict([quote(2, WORK.content)], { helps: false })),
  });
  assertEquals([result.answer, result.sources], ['He measures first.', [CRITERIA_SOURCE]]);
  assertStringIncludes(sent[1].user, 'QUESTION\nSynthetic question about 2026?');
});

Deno.test('claim check — with nothing supported the live answer becomes an abstention', async () => {
  for (const verdicts of [[unsupported], [verdict([], { kind: 'missing' })], []]) {
    const { result } = await question([WORK], { answer: () => written('He is fast.'), check: checkedAs(...verdicts) });
    assertEquals(result, abstained);
  }
});

Deno.test('claim check — with nothing supported the judgement answer becomes an abstention', async () => {
  const { result } = await question([CRITERION], {
    judgement: () => parts([part('position', 'He guesses first.', 'chunk-1'), part('gap', 'I do not have the cost.')]),
    check: checkedAs(verdict([])),
  });
  assertEquals(result, abstained);
});

Deno.test('claim check — what is missing and contact details need no quote', async () => {
  const missing = verdict([], { kind: 'missing', helps: false });
  const contact = verdict([], { kind: 'contact' });
  for (const [draft, verdicts] of [
    ['He built a queue. I do not have the date.', [supported, missing]],
    ['He is available.', [contact]],
  ] as const) {
    const { result } = await question([WORK], { answer: () => written(draft), check: checkedAs(...verdicts) });
    assertEquals([result.outcome, result.answer], ['answered', draft]);
  }
  const judged = await question([CRITERION],
    { judgement: () => parts([part('fact', 'He is available.', 'chunk-1')]), check: checkedAs(contact) });
  assertEquals([judged.result.outcome, judged.result.answer, judged.result.sources], ['answered', 'He is available.', []]);
});

Deno.test('judgement — different wording is not a reason to leave the opening empty', async () => {
  const { sent } = await question([CRITERION], { judgement: () => parts([part('fact', 'He measures first.', 'chunk-1')]) });
  assertStringIncludes(sent[0].system, 'however it is worded');
});

Deno.test('judgement — on a question already known to be about Luis, unrelated is a missing detail', async () => {
  const { result, kinds } = await question([WORK], {
    answer: () => nothing,
    judgement: () => parts([], { kind: 'unrelated', answered: false }),
  });
  assertEquals(kinds, ['answer', 'answer', 'judgement']);
  assertEquals(result, abstained);
});
