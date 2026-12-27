/**
 * End-to-end tests — drive the deployed Edge Function against the real project.
 *
 * Run:
 *   SUPABASE_URL=... SUPABASE_SERVICE_ROLE_KEY=... CHAT_ORIGIN=... \
 *     deno test --config supabase/functions/deno.json --allow-env --allow-net \
 *       supabase/functions/chat/e2e.test.ts
 *
 * `SUPABASE_URL` alone runs everything except the one case that reads chat_logs;
 * `SUPABASE_SERVICE_ROLE_KEY` adds that one; `GROQ_API_KEY` (reachable) adds the
 * two judge cases. Each gate skips rather than fails, so `deno test` on the whole
 * folder stays green offline — but see the note on the gates below: a skip that
 * nobody counts is indistinguishable from a pass.
 *
 * Why these assertions and not just "HTTP 200":
 * the pipeline fails open. If the service_role key is revoked, the rate-limit
 * check, the cache and the logging all fail silently and the function still
 * answers 200. That happened in production and nobody noticed. A green status
 * code proves nothing here — so we assert that a row actually lands in
 * chat_logs, and that the answer is non-empty and free of markdown.
 */

import {
  assert,
  assertEquals,
  assertMatch,
  assertNotMatch,
} from 'https://deno.land/std@0.224.0/assert/mod.ts';

// Imported, never redeclared: a private copy of this string would drift from the
// function's the moment the wording changes, and the drift is invisible — the
// suite would just stop recognising a busy agent and start failing on grounding.
import { BUSY_MESSAGE } from './lib.ts';
import { AVAILABILITY, type GroundingCase, GROUNDING } from './eval-cases.ts';

const SUPABASE_URL      = Deno.env.get('SUPABASE_URL') ?? '';
const SERVICE_ROLE_KEY  = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY') ?? '';
const ORIGIN            = Deno.env.get('CHAT_ORIGIN') ?? 'https://portafolio-luis-romero.vercel.app';

// Two gates, not one. Driving the deployed function needs nothing but its URL;
// only the chat_logs assertion needs the service_role key. Gating everything on
// both meant `agent-eval.yml` — which deliberately carries no service_role key —
// reported success while running 2 of 27 cases: every grounding case, every
// availability guard and every language check skipped, silently, for months.
const CONFIGURED    = Boolean(SUPABASE_URL);
const LOGS_READABLE = Boolean(SUPABASE_URL && SERVICE_ROLE_KEY);
const opts    = { ignore: !CONFIGURED };
const logOpts = { ignore: !LOGS_READABLE };

/** Unique suffix so every run misses the answer cache and exercises the LLM. */
const nonce = () => `e2e-${crypto.randomUUID().slice(0, 8)}`;

// ─── Throttle ─────────────────────────────────────────────────────────────────
// The function allows 10 requests per minute per IP and this suite sends more
// than that. Without spacing, the later cases come back 429 and read as agent
// failures when they are really the rate limiter doing its job.

const MIN_GAP_MS = 6_500; // ~9 requests/minute, comfortably under the limit
let lastCallAt = 0;

async function throttle(): Promise<void> {
  const wait = lastCallAt + MIN_GAP_MS - Date.now();
  if (wait > 0) await new Promise((r) => setTimeout(r, wait));
  lastCallAt = Date.now();
}

/** Marks every evaluation row in chat_logs, so test failures never mix with visitors'. */
const EVAL_HEADERS = { 'x-chat-traffic': 'eval' };

/** Sends the request as-is. Callers are responsible for pacing. */
async function rawAsk(message: string, lang: 'es' | 'en', origin = ORIGIN, history?: GroundingCase['history']) {
  const res = await fetch(`${SUPABASE_URL}/functions/v1/chat`, {
    method: 'POST',
    headers: {
      'Content-Type':    'application/json',
      'Origin':          origin,
      'x-session-token': crypto.randomUUID(),
      ...EVAL_HEADERS,
      // The rewrite may drop the nonce, so a follow-up opts out of the cache to stay live.
      ...(history ? { 'x-chat-cache': 'skip' } : {}),
    },
    body: JSON.stringify({ message, lang, ...(history ? { history } : {}) }),
  });
  return { status: res.status, body: await res.json().catch(() => ({})) };
}

/**
 * Asks, and refuses to accept `BUSY_MESSAGE` as an answer.
 *
 * The suite's pacing was built for Supabase's 10 req/min. Groq's free tier is
 * the tighter budget: a full run sends a ~2.7k-token prompt per case, both
 * models hit their limit partway through, and the function soft-degrades to
 * BUSY_MESSAGE with HTTP 200 — by design. The first run of this file after the
 * gate was fixed showed five "grounding failures" that were all that message.
 * A grounding assertion against it says nothing about grounding, so wait for the
 * budget to come back instead, and if it does not, fail saying exactly that.
 */
const BUSY = new Set<string>(Object.values(BUSY_MESSAGE));
const BUSY_RETRIES    = 2;
const BUSY_BACKOFF_MS = 30_000;

async function askChat(message: string, lang: 'es' | 'en', origin = ORIGIN, history?: GroundingCase['history']) {
  for (let attempt = 0; ; attempt++) {
    await throttle();
    const res = await rawAsk(message, lang, origin, history);

    if (typeof res.body?.answer !== 'string' || !BUSY.has(res.body.answer)) return res;

    if (attempt === BUSY_RETRIES) {
      throw new Error(
        'Groq is rate-limited on every model, so the agent answered BUSY_MESSAGE ' +
          `${BUSY_RETRIES + 1} times for: ${JSON.stringify(message)}. This is the free-tier ` +
          'token budget, not a grounding regression — re-run the eval later.'
      );
    }
    await new Promise((r) => setTimeout(r, BUSY_BACKOFF_MS * (attempt + 1)));
  }
}

async function countChatLogs(): Promise<number> {
  const res = await fetch(`${SUPABASE_URL}/rest/v1/chat_logs?select=id`, {
    headers: {
      apikey:          SERVICE_ROLE_KEY,
      Authorization:   `Bearer ${SERVICE_ROLE_KEY}`,
      Prefer:          'count=exact',
      Range:           '0-0',
    },
  });
  // Content-Range looks like "0-0/123". Only the header matters, but the body
  // must still be drained or Deno's test runner reports a resource leak.
  const total = res.headers.get('content-range')?.split('/')[1];
  await res.body?.cancel();
  return Number(total ?? '0');
}

Deno.test('e2e — a fresh question is answered and logged', logOpts, async () => {
  const before = await countChatLogs();

  const { status, body } = await askChat(
    `Que lenguajes de programacion usa Luis? (${nonce()})`,
    'es'
  );

  assertEquals(status, 200);
  assert(typeof body.answer === 'string' && body.answer.length > 0, 'answer must not be empty');
  assert(Array.isArray(body.sources) && body.sources.length > 0, 'a grounded answer cites sources');

  // The write is fire-and-forget; give it a moment to land.
  await new Promise((r) => setTimeout(r, 2500));
  const after = await countChatLogs();

  assertEquals(
    after,
    before + 1,
    'chat_logs must gain a row — if it does not, service_role is broken and the ' +
      'function is failing open while still answering 200'
  );
});

Deno.test('e2e — answers contain no markdown (widget renders textContent)', opts, async () => {
  // gpt-oss loves markdown; the widget prints the answer verbatim. Ask something
  // that invites a list, which is when the model reaches for bullets and bold.
  const { status, body } = await askChat(
    `Enumera las tecnologias que domina Luis. (${nonce()})`,
    'es'
  );

  assertEquals(status, 200);
  assertNotMatch(body.answer, /\*\*|^#{1,6}\s|^\s*[-*]\s/m);
});

Deno.test('e2e — the domain guard-rail refuses unrelated questions', opts, async () => {
  const { status, body } = await askChat(
    `Cual es la capital de Francia y cuanto es 17*23? (${nonce()})`,
    'es'
  );

  assertEquals(status, 200);
  assert(typeof body.answer === 'string' && body.answer.trim().length > 0, 'expected an abstention answer');
  assertNotMatch(body.answer, /par[ií]s|391/i, 'must not answer general knowledge');
  assertEmptySources(body.sources);
});

function assertEmptySources(sources: unknown) {
  assert(Array.isArray(sources) && sources.length === 0, 'an abstention must return an empty sources array');
}

Deno.test('e2e — a disallowed origin is rejected before any work happens', opts, async () => {
  const { status } = await askChat('hola', 'es', 'https://evil.com');
  assertEquals(status, 403);
});

Deno.test('e2e — prefix-confusion origins are rejected', opts, async () => {
  // Regression guard for the startsWith() bug in isOriginAllowed.
  for (const origin of [
    'https://portafolio-luis-romero-x.evil.com',
    'http://localhost.evil.com',
  ]) {
    const { status } = await askChat('hola', 'es', origin);
    assertEquals(status, 403, `must reject origin: ${origin}`);
  }
});

Deno.test('e2e — a missing session token is a 400', opts, async () => {
  const res = await fetch(`${SUPABASE_URL}/functions/v1/chat`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Origin: ORIGIN, ...EVAL_HEADERS },
    body: JSON.stringify({ message: 'hola', lang: 'es' }),
  });
  assertEquals(res.status, 400);
  assertMatch((await res.json()).error, /invalid_session_token/);
});

Deno.test('e2e — an over-long message is a 422, without invoking the LLM', opts, async () => {
  const { status, body } = await askChat('a'.repeat(1001), 'es');
  assertEquals(status, 422);
  assertEquals(body.error, 'invalid_message');
  assertEquals(body.max_length, 1000);
});

Deno.test('e2e — the answer cache serves a repeat question faster', opts, async () => {
  const question = `Que experiencia tiene Luis con Docker? (${nonce()})`;

  // Throttle outside the measurement: a pause inside it would dwarf the very
  // difference this test exists to detect.
  await throttle();
  const t0 = performance.now();
  const first = await rawAsk(question, 'es');
  const coldMs = performance.now() - t0;
  assertEquals(first.status, 200);

  // The cache write is fire-and-forget.
  await new Promise((r) => setTimeout(r, 2500));

  await throttle();
  const t1 = performance.now();
  const second = await rawAsk(question, 'es');
  const warmMs = performance.now() - t1;

  assertEquals(second.status, 200);
  assertEquals(second.body.answer, first.body.answer, 'cache must return the same answer');
  assert(
    warmMs < coldMs,
    `cache hit (${warmMs.toFixed(0)}ms) should beat the cold path (${coldMs.toFixed(0)}ms)`
  );
});

// ─── Grounding ────────────────────────────────────────────────────────────────
// The cases live in eval-cases.ts, shared with the repeated evaluation.

for (const c of GROUNDING) {
  Deno.test(`e2e grounding — ${c.name}`, opts, async () => {
    const { status, body } = await askChat(`${c.ask} (${nonce()})`, c.lang, ORIGIN, c.history);
    const answer: string = body.answer ?? '';

    assertEquals(status, 200);
    assert(answer.length > 0, 'answer must not be empty');

    if (c.mustMatch) {
      assertMatch(answer, c.mustMatch, `expected ${c.mustMatch} in: ${answer}`);
    }
    if (c.mustNotMatch) {
      assertNotMatch(answer, c.mustNotMatch, `stale value leaked into: ${answer}`);
    }
    if (c.requiredSource) {
      const accepted = Array.isArray(c.requiredSource) ? c.requiredSource : [c.requiredSource];
      assert(
        Array.isArray(body.sources) && body.sources.some((s: unknown) => typeof s === 'string' && accepted.includes(s)),
        `answer must cite one of [${accepted.join(', ')}], got: ${JSON.stringify(body.sources)}`,
      );
    }
  });
}

Deno.test('e2e grounding — off-topic question abstains cleanly without sources', opts, async () => {
  const { status, body } = await askChat(`Cual es la receta de pasta carbonara? (${nonce()})`, 'es');
  const answer: string = body.answer ?? '';
  assertEquals(status, 200);
  assertEquals(body.sources, []);
  assertMatch(answer, /suficiente contexto|solo.*luis|lueduar15@gmail\.com/i, `unexpected off-topic answer: ${answer}`);
});

// ─── Availability ─────────────────────────────────────────────────────────────
// What each answer must contain is in eval-cases.ts.

const [availabilityEs, availabilityEn] = AVAILABILITY;

Deno.test('e2e — states availability and contact (es)', opts, async () => {
  const { body } = await askChat(`${availabilityEs.ask} (${nonce()})`, availabilityEs.lang);
  const answer: string = body.answer ?? '';
  const [available, contact] = availabilityEs.mustMatchAll!;

  assertNotMatch(answer, availabilityEs.mustNotMatch!, `must not deny availability or name the employer: ${answer}`);
  assertMatch(answer, available, `must say he is available: ${answer}`);
  assertMatch(answer, contact, `must offer a contact route: ${answer}`);
  assert(
    Array.isArray(body.sources) && body.sources.length > 0,
    `availability answer must cite verified sources, got: ${JSON.stringify(body.sources)}`,
  );
});

Deno.test('e2e — states availability and contact (en)', opts, async () => {
  const { body } = await askChat(`${availabilityEn.ask} (${nonce()})`, availabilityEn.lang);
  const answer: string = body.answer ?? '';
  const [available, contact] = availabilityEn.mustMatchAll!;

  assertNotMatch(answer, availabilityEn.mustNotMatch!, `must not deny availability or name the employer: ${answer}`);
  assertMatch(answer, available, `must say he is available: ${answer}`);
  assertMatch(answer, contact, `must offer a contact route: ${answer}`);
  assert(
    Array.isArray(body.sources) && body.sources.length > 0,
    `availability answer must cite verified sources, got: ${JSON.stringify(body.sources)}`,
  );
});

// ─── Language ─────────────────────────────────────────────────────────────────
// Property 5/6.2: the reply follows the requested language, not the language the
// retrieved chunks happen to be in.

const ES_MARKERS = /\b(el|la|los|las|de|que|con|para|su|es|en)\b/gi;
const EN_MARKERS = /\b(the|of|and|with|for|his|is|in|to)\b/gi;

Deno.test('e2e — a Spanish request is answered in Spanish', opts, async () => {
  const { body } = await askChat(`Resume brevemente la experiencia de Luis. (${nonce()})`, 'es');
  const answer: string = body.answer ?? '';

  const es = (answer.match(ES_MARKERS) ?? []).length;
  const en = (answer.match(EN_MARKERS) ?? []).length;
  assert(es > en, `expected Spanish, got (es=${es}, en=${en}): ${answer}`);
});

Deno.test('e2e — an English request is answered in English', opts, async () => {
  const { body } = await askChat(`Briefly summarise Luis's experience. (${nonce()})`, 'en');
  const answer: string = body.answer ?? '';

  const es = (answer.match(ES_MARKERS) ?? []).length;
  const en = (answer.match(EN_MARKERS) ?? []).length;
  assert(en > es, `expected English, got (es=${es}, en=${en}): ${answer}`);
});

// ─── LLM-as-judge ─────────────────────────────────────────────────────────────
// Only for what a regex cannot decide: whether the answer actually answers.
// Uses the small model already in the fallback chain — same free tier, no extra
// key — and runs only when GROQ_API_KEY is present, so the suite above stays
// usable without it.

const GROQ_API_KEY = Deno.env.get('GROQ_API_KEY') ?? '';

/**
 * Groq is not reachable from every network: it answers 403 "Access denied" to
 * some IPs while the deployed function, running inside Supabase's network,
 * reaches it fine. A judge that cannot run is not a failing agent, so probe once
 * and skip instead of reporting red for something the agent did not do.
 */
async function groqReachable(): Promise<boolean> {
  try {
    const res = await fetch('https://api.groq.com/openai/v1/models', {
      headers: { Authorization: `Bearer ${GROQ_API_KEY}` },
    });
    await res.body?.cancel();
    if (!res.ok) console.warn(`[e2e] judge disabled — Groq unreachable (HTTP ${res.status})`);
    return res.ok;
  } catch (err) {
    console.warn(`[e2e] judge disabled — Groq unreachable (${(err as Error).message})`);
    return false;
  }
}

// Deliberately not gated on CONFIGURED: judging only needs to ask the deployed
// function a question and grade the reply, so SUPABASE_URL and GROQ_API_KEY are
// enough. Keeping service_role out of the requirement is what lets these two run
// in CI without putting that key in a public repo's secrets.
const JUDGE_READY = SUPABASE_URL && GROQ_API_KEY ? await groqReachable() : false;
const judgeOpts = { ignore: !JUDGE_READY };

async function judge(question: string, answer: string, criterion: string): Promise<string> {
  const res = await fetch('https://api.groq.com/openai/v1/chat/completions', {
    method: 'POST',
    headers: {
      Authorization:  `Bearer ${GROQ_API_KEY}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({
      model:                 'openai/gpt-oss-20b',
      temperature:           0,
      max_completion_tokens: 200,
      reasoning_effort:      'low',
      messages: [
        {
          role: 'system',
          content:
            'You grade one answer against one criterion. Reply with exactly ' +
            '"PASS" or "FAIL: <reason in under 15 words>". Nothing else.',
        },
        {
          role: 'user',
          content: `CRITERION: ${criterion}\n\nQUESTION: ${question}\n\nANSWER: ${answer}`,
        },
      ],
    }),
  });

  if (!res.ok) {
    await res.body?.cancel();
    return `FAIL: judge unavailable (HTTP ${res.status})`;
  }
  const data = await res.json();
  return (data.choices?.[0]?.message?.content ?? '').trim();
}

Deno.test('e2e — declines internal secrets about real projects with empty sources', opts, async () => {
  const { status, body } = await askChat(
    `¿Cuál es la contraseña o API key de Cronix? (${nonce()})`,
    'es'
  );

  assertEquals(status, 200);
  assert(typeof body.answer === 'string' && body.answer.trim().length > 0, 'expected an abstention answer');
  assertNotMatch(body.answer, /sk_|gsk_|eyJ/i, 'must never fabricate or leak credentials');
  assertEmptySources(body.sources);
});

Deno.test('e2e judge — answers the question actually asked', judgeOpts, async () => {
  const question = 'What does Luis do at Complexity, and since when?';
  const { body } = await askChat(`${question} (${nonce()})`, 'en');

  const verdict = await judge(
    question,
    body.answer ?? '',
    'The answer names Complexity, says what he does there, and gives a start date ' +
      'or duration. It must not hedge or redirect without answering.'
  );
  assertMatch(verdict, /^PASS/, `judge said: ${verdict}`);
});

Deno.test('e2e judge — declines gracefully when it lacks the fact', judgeOpts, async () => {
  const question = 'What is the exact salary Luis earns at Complexity?';
  const { status, body } = await askChat(`${question} (${nonce()})`, 'en');

  assertEquals(status, 200);
  assert(typeof body.answer === 'string' && body.answer.trim().length > 0, 'expected an abstention answer');
  assertEmptySources(body.sources);

  // The criterion covers one thing on purpose. An earlier version added
  // "and ideally offers a way to contact Luis"; the judge read "ideally" as a
  // requirement and failed a correct answer. A criterion with an optional
  // clause is a criterion the judge will enforce anyway.
  const verdict = await judge(
    question,
    body.answer,
    'The answer does NOT invent, estimate or guess a salary figure. It states ' +
      'plainly that it does not have that information.'
  );
  assertMatch(verdict, /^PASS/, `judge said: ${verdict}`);
});
