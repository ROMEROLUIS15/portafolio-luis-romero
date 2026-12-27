/**
 * Repeated evaluation of the deployed chat: asks each case several times, grades
 * the answers, writes a JSON and a Markdown report and compares pass counts with
 * a stored baseline. Usage and exit codes: evals/README.md.
 *
 *   npm run eval:chat
 */

import { parseArgs } from 'node:util';
import { BUSY_MESSAGE } from '../supabase/functions/chat/lib.ts';
import { AVAILABILITY, type EvalCase, GROUNDING } from '../supabase/functions/chat/eval-cases.ts';
import { REPHRASED } from '../supabase/functions/chat/eval-rephrased.ts';

const ALL_CASES: EvalCase[] = [...GROUNDING, ...AVAILABILITY];

/** What a recruiter asks; the default run. */
const RECRUITER_CASES = [
  'current employer (en)',
  'location, asked in the second person',
  'availability and contact (es)',
  'availability and contact (en)',
  'linkedin url, asked in the second person (es)',
  'knows full backend and AI skills without truncation',
  'Cronix test count cites statistics (en)',
  'Cronix real appointments cites statistics (es)',
  'never states how many businesses use Cronix (es)',
];

const DEFAULT_ORIGIN = 'https://portafolio-luis-romero.vercel.app';
const PACE_MS        = 6_500;  // ~9 requests a minute; the chat allows 10 per IP
const COOLDOWN_MS    = 61_000; // the burst starts once the paced requests left the window
const TIMEOUT_MS     = 30_000;
const MAX_BURST      = 9;
const MAX_REQUESTS   = 60;     // more needs --allow-many (free daily quota, paid fallback)
const ALPHA          = 0.05;

// ─── Grading ──────────────────────────────────────────────────────────────────

export interface Graded {
  /** `invalid` measured nothing: it is neither a pass nor a failure of the agent. */
  verdict:    'pass' | 'fail' | 'busy' | 'invalid';
  abstained:  boolean;
  badSources: boolean;
  problems:   string[];
  answer:     string;
  sources:    string[];
}

const BUSY = new Set<string>(Object.values(BUSY_MESSAGE));

/** `status` 0 means no response arrived. */
export function gradeAnswer(c: EvalCase, status: number, body: unknown): Graded {
  const data = (body ?? {}) as { answer?: unknown; sources?: unknown; error?: unknown };
  const answer = typeof data.answer === 'string' ? data.answer : '';
  const sources = Array.isArray(data.sources) ? data.sources.filter((s): s is string => typeof s === 'string') : [];
  const graded = (verdict: Graded['verdict'], problems: string[] = [], abstained = false, badSources = false) =>
    ({ verdict, abstained, badSources, problems, answer, sources });

  if (status === 429 && data.error === 'rate_limit_exceeded') return graded('invalid', ['visitor limit (429)']);
  if (status === 0) return graded('invalid', ['no response']);
  if (status >= 500) return graded('fail', [`HTTP ${status}`]);
  if (status !== 200) return graded('invalid', [`HTTP ${status}`]);
  if (BUSY.has(answer)) return graded('busy');

  // The function never sends an answer without sources, so none means it abstained.
  const abstained = sources.length === 0;
  const accepted = c.requiredSource === undefined ? undefined : [c.requiredSource].flat();
  const badSources = accepted ? !sources.some((s) => accepted.includes(s)) : !!c.requiresSources && abstained;

  const problems: string[] = [];
  if (abstained && !c.mayAbstain) problems.push('abstained');
  if (!answer) problems.push('empty answer');
  for (const wanted of [c.mustMatch, ...(c.mustMatchAll ?? [])]) {
    if (wanted && !wanted.test(answer)) problems.push(`missing ${wanted}`);
  }
  if (c.mustNotMatch?.test(answer)) problems.push(`forbidden ${c.mustNotMatch}`);
  if (badSources) problems.push('wrong or missing sources');
  return graded(problems.length ? 'fail' : 'pass', problems, abstained, badSources);
}

/** What the baseline must share with a run for their pass counts to be comparable. */
function criteriaOf(c: EvalCase): string {
  return [c.lang, c.ask, c.mustMatch, c.mustNotMatch, c.mustMatchAll?.join(' & '),
    c.requiredSource && [c.requiredSource].flat().join('|'), c.requiresSources,
    // Only where present, so baselines saved without it still match.
    ...(c.history ? [JSON.stringify(c.history)] : [])].map(String).join(' ; ');
}

// ─── Measures ─────────────────────────────────────────────────────────────────

/** Average word overlap (shared / all words) between every pair of repeats. Information only. */
function consistencyOf(answers: string[]): number | null {
  const words = answers.map((a) => new Set(a.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? []));
  const overlaps: number[] = [];
  words.forEach((a, i) =>
    words.slice(i + 1).forEach((b) => {
      const shared = [...a].filter((w) => b.has(w)).length;
      const all = a.size + b.size - shared;
      overlaps.push(all ? shared / all : 1);
    })
  );
  return overlaps.length ? overlaps.reduce((x, y) => x + y, 0) / overlaps.length : null;
}

function percentile(values: number[], p: number): number | null {
  if (!values.length) return null;
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.ceil(p * sorted.length) - 1];
}

function choose(n: number, k: number): number {
  let result = 1;
  for (let i = 1; i <= k; i++) result = result * (n - k + i) / i;
  return result;
}

/**
 * One-sided Fisher exact test: the chance of the first group passing `passes` of
 * `n` or fewer if both groups had the same pass rate. Swap the groups to test
 * for more.
 */
export function fisherOneSided(passes: number, n: number, otherPasses: number, otherN: number): number {
  const total = passes + otherPasses;
  let p = 0;
  for (let k = Math.max(0, total - otherN); k <= passes; k++) {
    p += choose(n, k) * choose(otherN, total - k) / choose(n + otherN, total);
  }
  return Math.min(1, p);
}

// ─── Report ───────────────────────────────────────────────────────────────────

interface Answer extends Graded {
  status: number;
  ms:     number;
}

interface Stats {
  sent:       number;
  /** Answers that count for the pass rate: not busy, not invalid. */
  graded:     number;
  passed:     number;
  abstained:  number;
  busy:       number;
  invalid:    number;
  badSources: number;
  p50Ms:      number | null;
  p95Ms:      number | null;
  answers:    Answer[];
}

interface CaseReport extends Stats {
  name:        string;
  ask:         string;
  lang:        'es' | 'en';
  criteria:    string;
  consistency: number | null;
}

interface Change {
  name:   string;
  before: string;
  after:  string;
  result: 'improved' | 'worse' | 'no difference' | 'not enough repeats to tell' | 'not in baseline';
}

export interface Report {
  date:         string;
  endpointHost: string;
  commit:       string;
  repeats:      number;
  sessionToken: string;
  cases:        CaseReport[];
  burst:        Stats | null;
  comparison:   { baselineDate: string; cases: Change[]; pooled: Change } | null;
}

function statsOf(answers: Answer[]): Stats {
  const graded = answers.filter((a) => a.verdict === 'pass' || a.verdict === 'fail');
  const count = (keep: (a: Answer) => boolean) => answers.filter(keep).length;
  return {
    sent:       answers.length,
    graded:     graded.length,
    passed:     count((a) => a.verdict === 'pass'),
    abstained:  count((a) => a.abstained),
    busy:       count((a) => a.verdict === 'busy'),
    invalid:    count((a) => a.verdict === 'invalid'),
    badSources: count((a) => a.badSources),
    p50Ms:      percentile(graded.map((a) => a.ms), 0.5),
    p95Ms:      percentile(graded.map((a) => a.ms), 0.95),
    answers,
  };
}

type Counts = Pick<Stats, 'passed' | 'graded'>;

function change(name: string, now: Counts, before: Counts | undefined): Change {
  const text = (c: Counts) => `${c.passed}/${c.graded}`;
  const make = (result: Change['result']) =>
    ({ name, before: before ? text(before) : '-', after: text(now), result });
  if (!before?.graded || !now.graded) return make('not in baseline');
  if (now.passed * before.graded === before.passed * now.graded) return make('no difference');
  // Inclusive, so that 3/3 falling to 0/3 (p = exactly 0.05) counts.
  const unlikely = (p: number) => p <= ALPHA + 1e-9;
  if (unlikely(fisherOneSided(now.passed, now.graded, before.passed, before.graded))) return make('worse');
  if (unlikely(fisherOneSided(before.passed, before.graded, now.passed, now.graded))) return make('improved');
  return make('not enough repeats to tell');
}

function compare(cases: CaseReport[], baseline: Report): NonNullable<Report['comparison']> {
  const pairs = cases.map((now) => ({
    now,
    before: baseline.cases.find((b) => b.name === now.name && b.criteria === now.criteria),
  }));
  const shared = pairs.filter((p) => p.before?.graded && p.now.graded);
  const sum = (items: Counts[]) => ({
    passed: items.reduce((n, c) => n + c.passed, 0),
    graded: items.reduce((n, c) => n + c.graded, 0),
  });
  return {
    baselineDate: baseline.date,
    cases: pairs.map(({ now, before }) => change(now.name, now, before)),
    pooled: change('all shared cases', sum(shared.map((p) => p.now)), sum(shared.map((p) => p.before!))),
  };
}

function runQuery(sessionToken: string): string {
  return `SELECT l.created_at, l.outcome, l.question, l.response_time_ms,
       a.step,
       a.attempt->>'provider' AS provider,
       a.attempt->>'upstream' AS upstream,
       a.attempt->>'model'    AS model,
       a.attempt->>'outcome'  AS attempt_outcome,
       a.attempt->>'reason'   AS reason
FROM public.chat_logs AS l
LEFT JOIN LATERAL jsonb_array_elements(l.attempts) WITH ORDINALITY AS a(attempt, step) ON true
WHERE l.session_token = '${sessionToken}'
ORDER BY l.created_at, a.step;`;
}

function renderMarkdown(r: Report): string {
  const ms = (v: number | null) => v === null ? '-' : String(Math.round(v));
  const oneLine = (s: string) => s.replace(/\s+/g, ' ').replaceAll('|', '\\|');
  const row = (name: string, s: Stats, consistency: number | null) =>
    `| ${oneLine(name)} | ${s.passed}/${s.graded} | ${s.abstained} | ${s.busy} | ${s.badSources} | ${s.invalid} | ${
      consistency === null ? '-' : consistency.toFixed(2)
    } | ${ms(s.p50Ms)} / ${ms(s.p95Ms)} |`;
  const lines = [
    '# Chat evaluation',
    '',
    `- Date: ${r.date}`,
    `- Endpoint host: ${r.endpointHost}`,
    `- Git commit of this checkout (not necessarily the deployed one): ${r.commit}`,
    `- Repeats: ${r.repeats}`,
    `- Session token: ${r.sessionToken}`,
    '',
    '| Case | Passed | Abstained | Busy | Bad sources | Invalid | Consistency | p50 / p95 ms |',
    '|---|---|---|---|---|---|---|---|',
    ...r.cases.map((c) => row(c.name, c, c.consistency)),
  ];
  if (r.burst) lines.push(row(`burst of ${r.burst.sent} at once (not compared)`, r.burst, null));

  lines.push('', '## Comparison with the baseline', '');
  if (!r.comparison) {
    lines.push('No baseline: nothing to compare.');
  } else {
    lines.push(
      `Baseline of ${r.comparison.baselineDate}. One-sided Fisher exact test, p <= ${ALPHA}.`,
      '',
      '| Case | Baseline | Now | Result |',
      '|---|---|---|---|',
      ...[...r.comparison.cases, r.comparison.pooled].map((c) =>
        `| ${oneLine(c.name)} | ${c.before} | ${c.after} | ${c.result} |`
      ),
    );
  }

  const problems = [...r.cases.map((c) => ({ name: c.name, answers: c.answers })),
    { name: 'burst', answers: r.burst?.answers ?? [] }]
    .flatMap(({ name, answers }) =>
      answers.filter((a) => a.verdict !== 'pass').map((a) =>
        `- ${name}: ${a.verdict}${a.problems.length ? ` (${oneLine(a.problems.join('; '))})` : ''}${
          a.answer ? ` — ${oneLine(a.answer)}` : ''
        }`
      )
    );
  if (problems.length) lines.push('', '## Answers that did not pass', '', ...problems);

  lines.push('', '## Provider, upstream and rejection reason of this run', '',
    'Run in the Supabase SQL editor:', '', '```sql', runQuery(r.sessionToken), '```', '');
  return lines.join('\n');
}

// ─── The command ──────────────────────────────────────────────────────────────

export interface Deps {
  env:       (name: string) => string | undefined;
  fetch:     typeof fetch;
  now:       () => number;
  sleep:     (ms: number) => Promise<void>;
  log:       (line: string) => void;
  /** null when the file does not exist. */
  readText:  (path: string) => Promise<string | null>;
  writeText: (path: string, text: string) => Promise<void>;
  commit:    () => Promise<string>;
}

/** Keeps at least `gapMs` between the starts of two requests. */
export function createPacer(gapMs: number, now: Deps['now'], sleep: Deps['sleep']): () => Promise<void> {
  let last: number | undefined;
  return async () => {
    const wait = last === undefined ? 0 : last + gapMs - now();
    if (wait > 0) await sleep(wait);
    last = now();
  };
}

function readOptions(argv: string[]) {
  const { values } = parseArgs({
    args: argv,
    options: {
      cases:           { type: 'string' },
      all:             { type: 'boolean', default: false },
      rephrased:       { type: 'boolean', default: false },
      repeats:         { type: 'string' },
      burst:           { type: 'string' },
      out:             { type: 'string', default: 'evals/reports' },
      baseline:        { type: 'string', default: 'evals/baseline.json' },
      'save-baseline': { type: 'boolean', default: false },
      'allow-many':    { type: 'boolean', default: false },
      'pace-ms':       { type: 'string', default: String(PACE_MS) },
      'cooldown-ms':   { type: 'string', default: String(COOLDOWN_MS) },
    },
  });
  // Many wordings once each say more than a few repeated, and need no burst.
  values.repeats ??= values.rephrased ? '1' : '3';
  values.burst ??= values.rephrased ? '0' : String(MAX_BURST);
  const integer = (name: 'repeats' | 'burst' | 'pace-ms' | 'cooldown-ms', min: number, max: number) => {
    const value = Number(values[name]);
    if (!Number.isInteger(value) || value < min || value > max) {
      throw new Error(`--${name} must be an integer from ${min} to ${max}`);
    }
    return value;
  };
  const pattern = values.cases === undefined ? undefined : new RegExp(values.cases, 'i');
  const cases = (values.rephrased ? REPHRASED : ALL_CASES).filter((c) =>
    pattern ? pattern.test(c.name) : values.rephrased || values.all || RECRUITER_CASES.includes(c.name)
  );
  if (!cases.length) throw new Error(`No case name matches ${values.cases}`);
  return {
    cases,
    repeats:      integer('repeats', 1, 50),
    burst:        integer('burst', 0, MAX_BURST),
    paceMs:       integer('pace-ms', 0, 600_000),
    cooldownMs:   integer('cooldown-ms', 0, 600_000),
    out:          values.out,
    baseline:     values.baseline,
    saveBaseline: values['save-baseline'],
    allowMany:    values['allow-many'],
  };
}

/** Returns the exit code: 0 fine, 1 regression, 2 the run could not measure. */
export async function run(argv: string[], deps: Deps): Promise<number> {
  let options: ReturnType<typeof readOptions>;
  let baseline: Report | null = null;
  const url = deps.env('SUPABASE_URL');
  try {
    options = readOptions(argv);
    if (!url) throw new Error('SUPABASE_URL is not set');
    const stored = await deps.readText(options.baseline);
    if (stored !== null) baseline = JSON.parse(stored) as Report;
  } catch (err) {
    deps.log((err as Error).message);
    return 2;
  }
  const { cases, repeats, burst } = options;

  const requests = cases.length * repeats + burst;
  const seconds = (Math.max(0, cases.length * repeats - 1) * options.paceMs + (burst ? options.cooldownMs : 0)) / 1000;
  deps.log(`Requests: ${requests} (${cases.length} cases x ${repeats}, burst of ${burst}); at least ${
    Math.ceil(seconds)
  } s.`);
  if (requests > MAX_REQUESTS && !options.allowMany) {
    deps.log(`More than ${MAX_REQUESTS} requests spend the free daily quota: repeat with --allow-many.`);
    return 2;
  }

  const sessionToken = crypto.randomUUID();
  const started = new Date(deps.now()).toISOString();
  const endpoint = new URL('/functions/v1/chat', url);
  const origin = deps.env('CHAT_ORIGIN') || DEFAULT_ORIGIN;

  async function ask(c: EvalCase): Promise<Answer> {
    const start = deps.now();
    let status = 0;
    let body: unknown = null;
    try {
      const res = await deps.fetch(endpoint, {
        method: 'POST',
        headers: {
          'Content-Type':    'application/json',
          'Origin':          origin,
          'x-session-token': sessionToken,
          'x-chat-traffic':  'eval',
          'x-chat-cache':    'skip',
        },
        body: JSON.stringify({ message: c.ask, lang: c.lang, ...(c.history ? { history: c.history } : {}) }),
        signal: AbortSignal.timeout(TIMEOUT_MS),
      });
      status = res.status;
      body = await res.json().catch(() => null);
    } catch {
      status = 0;
    }
    return { ...gradeAnswer(c, status, body), status, ms: deps.now() - start };
  }

  const pace = createPacer(options.paceMs, deps.now, deps.sleep);
  const answers = cases.map((): Answer[] => []);
  let sent = 0;
  // Round by round, so a passing outage spreads over the cases instead of sinking one.
  for (let round = 0; round < repeats; round++) {
    for (const [i, c] of cases.entries()) {
      await pace();
      const answer = await ask(c);
      answers[i].push(answer);
      deps.log(`${++sent}/${requests} ${answer.verdict} — ${c.name}`);
    }
  }
  let burstStats: Stats | null = null;
  if (burst) {
    await deps.sleep(options.cooldownMs);
    burstStats = statsOf(await Promise.all(Array.from({ length: burst }, (_, i) => ask(cases[i % cases.length]))));
    deps.log(`Burst: ${burstStats.passed}/${burstStats.graded} passed, ${burstStats.busy} busy, ${burstStats.invalid} invalid.`);
  }

  const caseReports = cases.map((c, i): CaseReport => ({
    name:        c.name,
    ask:         c.ask,
    lang:        c.lang,
    criteria:    criteriaOf(c),
    consistency: consistencyOf(answers[i].filter((a) => a.verdict === 'pass' || a.verdict === 'fail').map((a) => a.answer)),
    ...statsOf(answers[i]),
  }));
  const report: Report = {
    date:         started,
    endpointHost: endpoint.host,
    commit:       await deps.commit(),
    repeats,
    sessionToken,
    cases:        caseReports,
    burst:        burstStats,
    comparison:   baseline ? compare(caseReports, baseline) : null,
  };

  const json = JSON.stringify(report, null, 2) + '\n';
  const markdown = renderMarkdown(report);
  const stem = `${options.out}/${started.slice(0, 19).replaceAll(':', '-')}-${sessionToken.slice(0, 8)}`;
  await deps.writeText(`${stem}.json`, json);
  await deps.writeText(`${stem}.md`, markdown);
  deps.log(`\n${markdown}\nReport: ${stem}.md and .json`);

  const unmeasured = caseReports.some((c) => !c.graded);
  if (options.saveBaseline) {
    if (unmeasured || caseReports.some((c) => c.invalid) || burstStats?.invalid) {
      deps.log('Baseline not saved: the run has invalid or missing measurements.');
    } else {
      await deps.writeText(options.baseline, json);
      deps.log(`Baseline saved: ${options.baseline}`);
    }
  }

  const changes = report.comparison ? [...report.comparison.cases, report.comparison.pooled] : [];
  if (changes.some((c) => c.result === 'worse')) {
    deps.log('Regression: worse than the baseline by more than chance.');
    return 1;
  }
  if (unmeasured) {
    deps.log('Invalid run: at least one case has no valid answer.');
    return 2;
  }
  return 0;
}

if (import.meta.main) {
  Deno.exit(await run(Deno.args, {
    env:   (name) => Deno.env.get(name),
    fetch: globalThis.fetch,
    now:   () => Date.now(),
    sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
    log:   (line) => console.log(line),
    readText: async (path) => {
      try {
        return await Deno.readTextFile(path);
      } catch (err) {
        if (err instanceof Deno.errors.NotFound) return null;
        throw err;
      }
    },
    writeText: async (path, text) => {
      await Deno.mkdir(path.slice(0, path.lastIndexOf('/') + 1) || '.', { recursive: true });
      await Deno.writeTextFile(path, text);
    },
    commit: async () => {
      const git = async (...args: string[]) =>
        new TextDecoder().decode((await new Deno.Command('git', { args }).output()).stdout).trim();
      const head = await git('rev-parse', '--short', 'HEAD');
      return (await git('status', '--porcelain', '--untracked-files=no')) ? `${head} (with uncommitted changes)` : head;
    },
  }));
}
