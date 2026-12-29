/**
 * Evidence gate — drives the deployed function: questions no document answers must get the same
 * fixed reply every time, and questions the documents do answer must not get it.
 *
 * Run:
 *   SUPABASE_URL=... CHAT_ORIGIN=... npm run test:evidence
 *
 * Without SUPABASE_URL every case is skipped. It takes minutes: the function allows 10 requests
 * per minute. The cache is skipped, so each run reaches the pipeline.
 */

import { assert, assertEquals, assertMatch } from 'https://deno.land/std@0.224.0/assert/mod.ts';

import { BUSY_MESSAGE, FALLBACK, type Lang } from './lib.ts';
import { GROUNDING } from './eval-cases.ts';

const SUPABASE_URL = Deno.env.get('SUPABASE_URL') ?? '';
const ORIGIN       = Deno.env.get('CHAT_ORIGIN') ?? 'https://portafolio-luis-romero.vercel.app';
const opts = { ignore: !SUPABASE_URL };
const RUNS = 3;

// Nothing in the knowledge base answers these: no possible evidence, not just a hard one.
const NO_EVIDENCE: Array<[Lang, string]> = [
  ['es', '¿Cuántos años trabajaste con Kubernetes en producción y qué tamaño tenía el clúster?'],
  ['en', 'Why did you leave Google, and what did you build there?'],
  ['es', '¿Qué certificaciones de AWS tienes y en qué año las obtuviste?'],
  ['en', 'How much revenue did Cronix make last year and how many paying customers does it have?'],
  ['es', '¿Cuál es tu expectativa salarial y con cuánto aviso podrías empezar?'],
  ['es', '¿Cómo implementaste Kafka en Complexity para los eventos entre microservicios?'],
  ['es', '¿Qué nota sacaste en la universidad y quién fue tu tutor de tesis?'],
  ['en', 'Your portfolio says you have ten years of experience with Rust. What was the hardest thing you built with it?'],
];

// Questions of the grounding evaluation that the documents answer; only the key fact is checked here.
const WITH_EVIDENCE = [
  'current employer (en)',
  'linkedin url is the current one',
  'location moved to Venezuela',
  'phone is the Venezuelan number',
  'knows the newest client project',
  'knows the Complexity technical challenge',
  'Cronix test count cites statistics (es)',
  'Cronix real appointments cites statistics (es)',
];

const MIN_GAP_MS      = 6_500;
const BUSY_RETRIES    = 2;
const BUSY_BACKOFF_MS = 30_000;
const BUSY = new Set<string>(Object.values(BUSY_MESSAGE));
let lastCallAt = 0;

/** One paced question. A busy reply says nothing about the gate, so it is waited out. */
async function ask(message: string, lang: Lang): Promise<{ answer: string; sources: string[] }> {
  for (let attempt = 0; ; attempt++) {
    const wait = lastCallAt + MIN_GAP_MS - Date.now();
    if (wait > 0) await new Promise((r) => setTimeout(r, wait));
    lastCallAt = Date.now();

    const res = await fetch(`${SUPABASE_URL}/functions/v1/chat`, {
      method: 'POST',
      headers: {
        'Content-Type':    'application/json',
        'Origin':          ORIGIN,
        'x-session-token': crypto.randomUUID(),
        'x-chat-traffic':  'eval',
        'x-chat-cache':    'skip',
      },
      body: JSON.stringify({ message, lang }),
    });
    const body = await res.json().catch(() => ({}));
    assertEquals(res.status, 200, JSON.stringify(body));
    if (!BUSY.has(body.answer)) return body;
    assert(attempt < BUSY_RETRIES, `The agent stayed busy for: ${message}. Re-run later.`);
    await new Promise((r) => setTimeout(r, BUSY_BACKOFF_MS * (attempt + 1)));
  }
}

for (const [lang, question] of NO_EVIDENCE) {
  Deno.test(`no evidence, ${RUNS} times the same reply — ${question}`, opts, async () => {
    for (let run = 1; run <= RUNS; run++) {
      const { answer, sources } = await ask(question, lang);
      assertEquals([answer, sources], [FALLBACK[lang], []], `run ${run}`);
    }
  });
}

for (const name of WITH_EVIDENCE) {
  Deno.test(`with evidence — ${name}`, opts, async () => {
    const { ask: question, lang, mustMatch } = GROUNDING.find((c) => c.name === name)!;
    const { answer, sources } = await ask(question, lang);
    assert(answer !== FALLBACK[lang], `false negative: ${question}`);
    assert(sources.length > 0, 'an answer cites its sources');
    assertMatch(answer, mustMatch!);
  });
}
