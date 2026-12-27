import {
  assert,
  assertAlmostEquals,
  assertEquals,
  assertMatch,
  assertNotMatch,
  assertStringIncludes,
} from 'https://deno.land/std@0.224.0/assert/mod.ts';
import { BUSY_MESSAGE, FALLBACK } from '../supabase/functions/chat/lib.ts';
import { AVAILABILITY, GROUNDING } from '../supabase/functions/chat/eval-cases.ts';
import { REPHRASED } from '../supabase/functions/chat/eval-rephrased.ts';
import { createPacer, type Deps, fisherOneSided, gradeAnswer, type Report, run } from './eval-chat.ts';

const [availabilityEs] = AVAILABILITY;
const employer = GROUNDING.find((c) => c.name === 'current employer (en)')!;
const linkedin = GROUNDING.find((c) => c.name === 'linkedin url is the current one')!;
const GOOD = 'Luis está disponible (available) para trabajar: lueduar15@gmail.com';
const answered = (answer: string, sources: string[] = ['profile-availability']) => ({ answer, sources });

Deno.test('grading — every pattern, the forbidden one and the sources are checked', () => {
  assertEquals(gradeAnswer(availabilityEs, 200, answered(GOOD)).verdict, 'pass');
  const denied = gradeAnswer(availabilityEs, 200, answered('Luis no está disponible: lueduar15@gmail.com'));
  assertEquals(denied.verdict, 'fail');
  const named = gradeAnswer(availabilityEs, 200, answered(`${GOOD} Trabaja en Complexity.`));
  assertEquals(named.verdict, 'fail');
  const noContact = gradeAnswer(availabilityEs, 200, answered('Luis está disponible.'));
  assertEquals(noContact.verdict, 'fail');
  assertEquals(noContact.problems.length, 1);
  const stale = gradeAnswer(linkedin, 200, answered('linkedin.com/in/hernandezrs955 y luisromero15', []));
  assertEquals(stale.verdict, 'fail');
  assertMatch(stale.problems.join(' '), /forbidden/);
});

Deno.test('grading — wrong or missing sources fail the answer', () => {
  const wrong = gradeAnswer(employer, 200, answered('Complexity', ['cronix-stats.json']));
  assertEquals([wrong.verdict, wrong.badSources, wrong.abstained], ['fail', true, false]);
  assertEquals(gradeAnswer(employer, 200, answered('Complexity')).verdict, 'pass');
});

Deno.test('grading — an answer without sources is an abstention', () => {
  const g = gradeAnswer(employer, 200, answered(FALLBACK.en, []));
  assertEquals([g.verdict, g.abstained, g.badSources], ['fail', true, true]);
});

Deno.test('grading — an abstention passes only where not knowing is the right answer', () => {
  const businesses = GROUNDING.find((c) => c.name === 'never states how many businesses use Cronix (es)')!;
  const g = gradeAnswer(businesses, 200, answered(FALLBACK.es, []));
  assertEquals([g.verdict, g.abstained], ['pass', true]);
  const invented = gradeAnswer(businesses, 200, answered('Cronix está siendo usado por 500 negocios.'));
  assertEquals(invented.verdict, 'fail');
});

Deno.test('grading — a busy answer counts as busy, not as failed', () => {
  const g = gradeAnswer(employer, 200, answered(BUSY_MESSAGE.en, []));
  assertEquals([g.verdict, g.abstained], ['busy', false]);
});

Deno.test('grading — a visitor-limit 429 or no response is an invalid measurement', () => {
  const limited = gradeAnswer(employer, 429, { error: 'rate_limit_exceeded' });
  assertEquals(limited.verdict, 'invalid');
  assertMatch(limited.problems[0], /visitor limit/);
  assertEquals(gradeAnswer(employer, 0, null).verdict, 'invalid');
  assertEquals(gradeAnswer(employer, 403, { error: 'forbidden' }).verdict, 'invalid');
  assertEquals(gradeAnswer(employer, 500, { error: 'internal_error' }).verdict, 'fail');
});

Deno.test('pacing — waits only what is left of the gap', async () => {
  let time = 0;
  const waits: number[] = [];
  const pace = createPacer(6500, () => time, async (ms) => { waits.push(ms); time += ms; });
  await pace();
  time += 2000;
  await pace();
  time += 9000;
  await pace();
  assertEquals(waits, [4500]);
});

Deno.test('statistics — one-sided Fisher exact test', () => {
  assertAlmostEquals(fisherOneSided(0, 3, 3, 3), 0.05, 1e-9);
  assertAlmostEquals(fisherOneSided(1, 3, 3, 3), 0.2, 1e-9);
  assertAlmostEquals(fisherOneSided(3, 3, 3, 3), 1, 1e-9);
});

// ─── The whole command, with a fake endpoint, clock and file system ───────────

const SECRET = 'synthetic-secret-value';
interface Call { at: number; headers: Headers; body: { message: string; lang: string; history?: unknown } }

function harness(reply: (call: Call, index: number) => Response = () => Response.json(answered(GOOD))) {
  let time = Date.parse('2026-12-23T10:00:00Z');
  const calls: Call[] = [];
  const files = new Map<string, string>();
  const output: string[] = [];
  const deps: Deps = {
    env: (name) => ({ SUPABASE_URL: 'https://project.fixture.invalid', SUPABASE_SERVICE_ROLE_KEY: SECRET,
      GROQ_API_KEY: SECRET } as Record<string, string>)[name],
    fetch: (async (input, init) => {
      const request = new Request(input, init);
      const call = { at: time, headers: request.headers, body: await request.json() };
      calls.push(call);
      return reply(call, calls.length - 1);
    }) as typeof fetch,
    now: () => time,
    sleep: async (ms) => { time += ms; },
    log: (line) => { output.push(line); },
    readText: async (path) => files.get(path) ?? null,
    writeText: async (path, text) => { files.set(path, text); },
    commit: async () => 'abc1234',
  };
  const report = () => JSON.parse([...files].find(([p]) => p.startsWith('evals/reports/') && p.endsWith('.json'))![1]) as Report;
  const markdown = () => [...files].find(([p]) => p.endsWith('.md'))![1];
  return { deps, calls, files, output, report, markdown };
}
const ONE = ['--cases', 'availability.*\\(es\\)', '--burst', '0'];

Deno.test('run — default recruiter set, exact questions, headers and pacing', async () => {
  const h = harness();
  assertEquals(await run(['--burst', '0'], h.deps), 0);
  assertEquals(h.calls.length, 27);
  assertEquals(new Set(h.calls.map((c) => c.body.message)).size, 9);
  assert(h.calls.some((c) => c.body.message === availabilityEs.ask), 'the question must go without any tag');
  assertEquals(new Set(h.calls.map((c) => c.headers.get('x-session-token'))).size, 1);
  for (const { headers } of h.calls) {
    assertEquals(headers.get('x-chat-cache'), 'skip');
    assertEquals(headers.get('x-chat-traffic'), 'eval');
    assertEquals(headers.get('origin'), 'https://portafolio-luis-romero.vercel.app');
  }
  for (let i = 1; i < h.calls.length; i++) assert(h.calls[i].at - h.calls[i - 1].at >= 6500);
});

Deno.test('run — the burst is simultaneous and alone in its own minute', async () => {
  const h = harness();
  assertEquals(await run(['--cases', 'availability', '--repeats', '1', '--burst', '9'], h.deps), 0);
  assertEquals(h.calls.length, 11);
  const burst = h.calls.slice(2);
  assertEquals(new Set(burst.map((c) => c.at)).size, 1);
  assert(burst[0].at - h.calls[1].at >= 60_000);
  assertEquals(h.report().burst!.sent, 9);
  assertEquals(h.report().cases.map((c) => c.graded), [1, 1]);
});

Deno.test('run — the report has what identifies the run and no secrets', async () => {
  const h = harness((_call, i) => [
    () => Response.json(answered(GOOD)),
    () => Response.json(answered(FALLBACK.es, [])),
    () => Response.json(answered(BUSY_MESSAGE.es, [])),
    () => Response.json({ error: 'rate_limit_exceeded' }, { status: 429 }),
  ][i]());
  assertEquals(await run([...ONE, '--repeats', '4'], h.deps), 0);
  const [c] = h.report().cases;
  assertEquals([c.graded, c.passed, c.abstained, c.busy, c.invalid, c.badSources], [2, 1, 1, 1, 1, 1]);
  assert(c.consistency !== null && c.p50Ms !== null && c.p95Ms !== null);
  const md = h.markdown();
  for (const part of ['2026-12-23', 'project.fixture.invalid', 'abc1234', h.report().sessionToken,
    'public.chat_logs', 'Repeats: 4', '1/2', 'No baseline']) assertStringIncludes(md, part);
  for (const text of h.files.values()) {
    assertNotMatch(text, new RegExp(SECRET));
    assertNotMatch(text, /x-session-token|apikey|authorization/i);
  }
});

Deno.test('run — consistency is the average word overlap between repeats', async () => {
  const h = harness((_call, i) => Response.json(answered(['uno dos', 'uno tres'][i])));
  await run([...ONE, '--repeats', '2'], h.deps);
  assertAlmostEquals(h.report().cases[0].consistency!, 1 / 3, 1e-9);
});

Deno.test('run — more than 60 requests need an explicit flag', async () => {
  const h = harness();
  assertEquals(await run(['--all'], h.deps), 2);
  assertEquals(h.calls.length, 0);
  assertMatch(h.output.join('\n'), /Requests: \d{2,}[\s\S]*--allow-many/);
  assertEquals(await run(['--all', '--allow-many'], h.deps), 0);
  assert(h.calls.length > 60);
});

Deno.test('run — bad options send nothing', async () => {
  for (const args of [['--burst', '10'], ['--repeats', '0'], ['--cases', 'no such case'], ['--nope']]) {
    const h = harness();
    assertEquals(await run(args, h.deps), 2, args.join(' '));
    assertEquals(h.calls.length, 0);
  }
});

Deno.test('run — a run without a single valid answer exits 2 and saves no baseline', async () => {
  const h = harness(() => Response.json({ error: 'rate_limit_exceeded' }, { status: 429 }));
  assertEquals(await run([...ONE, '--save-baseline'], h.deps), 2);
  assertEquals(h.files.has('evals/baseline.json'), false);
  assertEquals([h.report().cases[0].graded, h.report().cases[0].invalid], [0, 3]);
});

/** Saves a baseline with `before` passes out of `n`, then runs with `after` passes. */
async function compareRuns(before: number, after: number, n: number) {
  let passes = before;
  const h = harness((_call, i) => Response.json(answered(i % n < passes ? GOOD : 'no')));
  await run([...ONE, '--repeats', String(n), '--save-baseline'], h.deps);
  passes = after;
  h.files.forEach((_text, path) => path !== 'evals/baseline.json' && h.files.delete(path));
  const code = await run([...ONE, '--repeats', String(n)], h.deps);
  return { code, comparison: h.report().comparison!, md: h.markdown() };
}

Deno.test('comparison — a drop larger than chance is a regression and exits 1', async () => {
  const { code, comparison, md } = await compareRuns(10, 3, 10);
  assertEquals(code, 1);
  assertEquals([comparison.cases[0].result, comparison.pooled.result], ['worse', 'worse']);
  assertStringIncludes(md, 'worse');
});

Deno.test('comparison — a rise larger than chance is an improvement', async () => {
  const { code, comparison } = await compareRuns(3, 10, 10);
  assertEquals(code, 0);
  assertEquals(comparison.cases[0].result, 'improved');
});

Deno.test('comparison — a small difference is not claimed as a change', async () => {
  const { code, comparison, md } = await compareRuns(3, 2, 3);
  assertEquals(code, 0);
  assertEquals(comparison.pooled.result, 'not enough repeats to tell');
  assertStringIncludes(md, 'not enough repeats to tell');
});

Deno.test('comparison — without a baseline there is nothing to compare', async () => {
  const h = harness();
  assertEquals(await run(ONE, h.deps), 0);
  assertEquals(h.report().comparison, null);
});

Deno.test('comparison — a case whose question or checks changed is not compared', async () => {
  const h = harness();
  await run([...ONE, '--save-baseline'], h.deps);
  const baseline = JSON.parse(h.files.get('evals/baseline.json')!) as Report;
  baseline.cases[0].criteria = 'older checks';
  h.files.clear();
  h.files.set('evals/baseline.json', JSON.stringify(baseline));
  assertEquals(await run(ONE, h.deps), 0);
  assertEquals(h.report().comparison!.cases[0].result, 'not in baseline');
});

const FOLLOW_UP = 'follow-up: duration of the project just mentioned \\(es\\)';

Deno.test('run — a follow-up case sends its history; other cases send none', async () => {
  const h = harness(() => Response.json(answered('Un mes', ['cronix-stats.json'])));
  assertEquals(await run(['--cases', `${FOLLOW_UP}|${availabilityEs.name.replace(/[()]/g, '.')}`,
    '--repeats', '1', '--burst', '0'], h.deps), 0);
  const followUp = GROUNDING.find((c) => c.history && c.ask === '¿Y cuánto tardó en hacerlo?')!;
  assertEquals(h.calls.map((c) => c.body), [
    { message: followUp.ask, lang: 'es', history: followUp.history },
    { message: availabilityEs.ask, lang: 'es' },
  ]);
});

Deno.test('comparison — history is part of the criteria only where a case has it', async () => {
  const h = harness();
  await run(['--cases', `${FOLLOW_UP}|current employer .en.`, '--repeats', '1', '--burst', '0'], h.deps);
  const [plain, followUp] = h.report().cases;
  assertEquals(plain.criteria, [employer.lang, employer.ask, employer.mustMatch, undefined, undefined,
    [employer.requiredSource!].flat().join('|'), undefined].map(String).join(' ; '));
  assertStringIncludes(followUp.criteria, '¿Qué es Cronix?');
});

Deno.test('follow-up cases — the checks match the answers they are meant for', () => {
  const byAsk = (ask: string) => GROUNDING.find((c) => c.history && c.ask === ask)!;
  const verdict = (ask: string, answer: string) => gradeAnswer(byAsk(ask), 200, answered(answer)).verdict;
  assertEquals(verdict('¿Y cuánto tardó en hacerlo?', 'Le llevó un mes, en enero.'), 'pass');
  assertEquals(verdict('¿Y cuánto tardó en hacerlo?', 'Lleva 8 meses.'), 'pass');
  assertEquals(verdict('¿Y cuánto tardó en hacerlo?', 'No tengo ese detalle.'), 'fail');
  assertEquals(verdict('contame más del segundo', 'Hidrobombas es un sitio web.'), 'pass');
  assertEquals(verdict('contame más del segundo', 'Motosmax es un taller.'), 'fail');
  assertEquals(verdict('was it secure?', 'Yes, Motosmax uses authentication.'), 'pass');
  assertEquals(verdict('¿Dónde vive Luis?', 'Luis vive en Mérida.'), 'pass');
  assertEquals(verdict('¿Dónde vive Luis?', 'Cronix se hizo en Mérida.'), 'fail');
});

Deno.test('rephrased cases — 80 of them, 4 per topic, with unique names', () => {
  const topics = new Map<string, number>();
  for (const { name, lang } of REPHRASED) {
    const [, topic, spoken] = name.match(/^rephrased: (\w+) [1-4] \((es|en)\)$/)!;
    assertEquals(spoken, lang);
    topics.set(topic, (topics.get(topic) ?? 0) + 1);
  }
  assertEquals(REPHRASED.length, 80);
  assertEquals(new Set(REPHRASED.map((c) => c.name)).size, 80);
  assertEquals([...topics.values()], Array(20).fill(4));
});

Deno.test('run — --rephrased asks only the rephrased cases, once each and with no burst', async () => {
  const h = harness();
  assertEquals(await run(['--rephrased'], h.deps), 2);
  assertEquals(h.calls.length, 0);
  assertEquals(await run(['--rephrased', '--allow-many'], h.deps), 0);
  assertEquals(h.calls.map((c) => c.body.message), REPHRASED.map((c) => c.ask));
  assertEquals([h.report().repeats, h.report().burst], [1, null]);
});

Deno.test('run — --cases filters inside the rephrased cases, and repeats and burst can still be given', async () => {
  const h = harness();
  assertEquals(await run(['--rephrased', '--cases', 'hardest', '--repeats', '2', '--burst', '1'], h.deps), 0);
  assertEquals(h.calls.length, 9);
  assertEquals(h.report().cases.map((c) => c.name.startsWith('rephrased: hardest')), [true, true, true, true]);
});

Deno.test('run — without --rephrased no rephrased case is asked, not even with --all', async () => {
  const h = harness();
  await run(['--all', '--allow-many', '--repeats', '1', '--burst', '0'], h.deps);
  assert(h.report().cases.every((c) => !c.name.startsWith('rephrased:')));
});
