/**
 * The one way the chat function reaches production: the commit on origin/main, after the free suites
 * and a retrieval measurement, followed by five questions against what was deployed.
 *
 * Migrations go first (npm run db:migrate): this command does not apply them.
 *
 * Usage:
 *   npm run release:chat
 *
 * Requires: SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY, SUPABASE_SECRET_CLI, OPENROUTER_API_KEY
 */

import { FALLBACK } from '../supabase/functions/chat/lib.ts';
import { CASES, COMPLETE_CASES } from '../evals/retrieval-cases.ts';
import { losses, measureRetrieval, parseBaseline, type Report } from './eval-retrieval.ts';
import { summary } from './load-source.ts';

export interface ReleaseDeps {
  env:        (name: string) => string | undefined;
  /** Runs a command with only these variables added to a clean environment. */
  run:        (command: string[], env?: Record<string, string>) => Promise<{ ok: boolean; output: string }>;
  fetch:      typeof fetch;
  measure:    () => Promise<Report>;
  readText:   (path: string) => Promise<string | null>;
  appendText: (path: string, text: string) => Promise<void>;
  now:        () => number;
  uuid:       () => string;
  sleep:      (ms: number) => Promise<void>;
  log:        (line: string) => void;
}

const RELEASES = 'evals/releases.jsonl';
const BASELINE = 'evals/retrieval-baseline.json';
const ORIGIN = 'https://portafolio-luis-romero.vercel.app';
const TIMEOUT_MS = 60_000;
// The row is written after the reply.
const LOG_ATTEMPTS = 10;
const LOG_WAIT_MS = 2_000;
const SUITES = [['npm', 'test'], ['npm', 'run', '-s', 'test:edge'], ['npm', 'run', '-s', 'test:smoke:local']];
const QUESTIONS: { name: string; lang: 'es' | 'en'; message: string; ok: (answer: string) => boolean }[] = [
  { name: 'fact ES', lang: 'es', message: '¿Dónde trabajas actualmente?', ok: (a) => /Complexity/i.test(a) },
  { name: 'fact EN', lang: 'en', message: 'Where are you based?', ok: (a) => /M[ée]rida/i.test(a) },
  // Names Luis, and is answered by a CV chunk that does not.
  { name: 'legacy', lang: 'es', message: '¿Qué experiencia tiene Luis con sistemas legados que usan HTML y CSS?',
    ok: (a) => /HTML/.test(a) && a !== FALLBACK.es },
  { name: 'contact', lang: 'es', message: '¿Cuál es tu LinkedIn?', ok: (a) => a.includes('hernandezrs955') },
  { name: 'unanswerable', lang: 'es', message: '¿Cuál es tu color favorito?', ok: (a) => a === FALLBACK.es },
];

/** A step that failed; its message is the one line shown. */
class Stop extends Error {}

async function checkTree(deps: ReleaseDeps): Promise<string> {
  const git = async (...args: string[]) => {
    const { ok, output } = await deps.run(['git', ...args]);
    if (!ok) throw new Stop(`git ${args.join(' ')} failed`);
    return output.trim();
  };
  // The record of the last release may still wait for its commit.
  if (await git('status', '--porcelain', '--', '.', `:!${RELEASES}`)) throw new Stop('The working tree is not clean');
  await git('fetch', 'origin', 'main');
  const head = await git('rev-parse', 'HEAD');
  if (head !== await git('rev-parse', 'origin/main')) throw new Stop(`HEAD ${head} is not origin/main`);
  return head;
}

async function runSuites(deps: ReleaseDeps): Promise<void> {
  const results = await Promise.all(SUITES.map(async (command) => ({ command, ...await deps.run(command) })));
  const failed = results.filter((result) => !result.ok);
  for (const { command, output } of failed) deps.log(`--- ${command.join(' ')}\n${output.slice(-3000)}`);
  if (failed.length) throw new Stop(`Tests failed: ${failed.map((r) => r.command.join(' ')).join(', ')}`);
}

async function measureAgainstBaseline(deps: ReleaseDeps): Promise<Report> {
  const stored = await deps.readText(BASELINE);
  if (stored === null) throw new Stop(`${BASELINE} is missing`);
  const report = await deps.measure();
  const lost = losses(parseBaseline(stored), report);
  if (lost.length) {
    throw new Stop(`Retrieval against the baseline: ${lost.map((l) => `lost ${l.metric}: ${l.name}`).join('; ')}`);
  }
  return report;
}

async function askQuestions(deps: ReleaseDeps, session: string): Promise<void> {
  const html = await deps.readText('index.html') ?? '';
  const endpoint = html.match(/window\.__CHAT_ENDPOINT__\s*=\s*'([^']+)'/)?.[1];
  const anonKey = html.match(/window\.__CHAT_ANON_KEY__\s*=\s*'([^']+)'/)?.[1];
  if (!endpoint || !anonKey) throw new Stop('index.html has no chat endpoint or public key');

  for (const { name, lang, message, ok } of QUESTIONS) {
    const res = await deps.fetch(endpoint, {
      method: 'POST',
      headers: {
        'Content-Type':    'application/json',
        Authorization:     `Bearer ${anonKey}`,
        Origin:            ORIGIN,
        'x-session-token': session,
        'x-chat-traffic':  'eval',
        'x-chat-cache':    'skip',
      },
      body: JSON.stringify({ message, lang }),
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    const answer = res.ok ? (await res.json()).answer : null;
    if (typeof answer !== 'string' || !ok(answer)) {
      throw new Stop(`Question "${name}" failed: HTTP ${res.status} ${JSON.stringify(answer)}`);
    }
    deps.log(`[release] ${name}: ok`);
  }
}

function serviceRequest(deps: ReleaseDeps, path: string, init: RequestInit = {}): Promise<Response> {
  const key = deps.env('SUPABASE_SERVICE_ROLE_KEY')!;
  return deps.fetch(new URL(path, deps.env('SUPABASE_URL')), {
    ...init,
    headers: { 'Content-Type': 'application/json', apikey: key, Authorization: `Bearer ${key}` },
    signal: AbortSignal.timeout(TIMEOUT_MS),
  });
}

/** The code version of the four rows, proof that the log works and that it names what answered. */
async function loggedVersion(deps: ReleaseDeps, session: string): Promise<string> {
  let rows: { code_version: string | null }[] = [];
  for (let attempt = 0; attempt < LOG_ATTEMPTS; attempt++) {
    const res = await serviceRequest(deps, `/rest/v1/chat_logs?select=code_version&session_token=eq.${session}`);
    if (!res.ok) throw new Stop(`Reading chat_logs failed: HTTP ${res.status}`);
    rows = await res.json();
    if (rows.length >= QUESTIONS.length) break;
    await deps.sleep(LOG_WAIT_MS);
  }
  const versioned = rows.filter((row) => row.code_version);
  if (versioned.length !== QUESTIONS.length) {
    throw new Stop(
      `chat_logs has ${rows.length} of ${QUESTIONS.length} rows, ${versioned.length} with a code_version`,
    );
  }
  return versioned[0].code_version!;
}

async function corpusVersion(deps: ReleaseDeps): Promise<string> {
  const res = await serviceRequest(deps, '/rest/v1/rpc/current_corpus_version', { method: 'POST', body: '{}' });
  if (!res.ok) throw new Stop(`current_corpus_version failed: HTTP ${res.status}`);
  return await res.json();
}

async function releasedBefore(deps: ReleaseDeps): Promise<string> {
  const last = (await deps.readText(RELEASES))?.trim().split('\n').at(-1);
  try {
    return JSON.parse(last!).commit;
  } catch {
    return `not recorded in ${RELEASES}`;
  }
}

export async function release(deps: ReleaseDeps): Promise<number> {
  const stop = (error: unknown) => `[release] STOPPED: ${(error as Error).message}`;
  let commit: string;
  let report: Report;
  let before: string;
  try {
    const missing = ['SUPABASE_URL', 'SUPABASE_SERVICE_ROLE_KEY', 'SUPABASE_SECRET_CLI', 'OPENROUTER_API_KEY']
      .filter((name) => !deps.env(name));
    if (missing.length) throw new Stop(`Missing env var: ${missing.join(', ')}`);
    commit = await checkTree(deps);
    await runSuites(deps);
    report = await measureAgainstBaseline(deps);
    before = await releasedBefore(deps);

    const deploy = await deps.run(['npm', 'run', 'deploy:chat', '--', '--yes'], {
      SUPABASE_ACCESS_TOKEN: deps.env('SUPABASE_SECRET_CLI')!,
    });
    if (!deploy.ok) {
      throw new Stop(
        `The deploy command failed; check whether the function changed. Released before: ${before}. ` +
          `Run it by hand to see why: npm run deploy:chat`,
      );
    }
  } catch (error) {
    deps.log(stop(error));
    return 1;
  }

  const line: Record<string, unknown> = {
    date: new Date(deps.now()).toISOString(), commit, codeVersion: null, corpusVersion: null,
    retrieval: summary(report), result: 'ok',
  };
  try {
    const session = deps.uuid();
    await askQuestions(deps, session);
    line.codeVersion = await loggedVersion(deps, session);
    line.corpusVersion = await corpusVersion(deps);
  } catch (error) {
    line.result = (error as Error).message;
    deps.log(stop(error));
    deps.log(`[release] ${commit} is ALREADY DEPLOYED. Released before: ${before}`);
  }
  await deps.appendText(RELEASES, JSON.stringify(line) + '\n');
  deps.log(`[release] Recorded in ${RELEASES}: commit it.`);
  return line.result === 'ok' ? 0 : 1;
}

/** Variables a child needs; nothing from .env reaches the suites or git. */
const INHERITED = ['PATH', 'HOME', 'USER', 'LANG', 'TERM', 'TMPDIR', 'DENO_DIR', 'XDG_CACHE_HOME', 'SSH_AUTH_SOCK'];

async function main(): Promise<void> {
  const env = (name: string) => Deno.env.get(name);
  const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));
  const readText = async (path: string) => {
    try {
      return await Deno.readTextFile(path);
    } catch (error) {
      if (error instanceof Deno.errors.NotFound) return null;
      throw error;
    }
  };
  Deno.exit(await release({
    env,
    run: async (command, extra = {}) => {
      const inherited = Object.fromEntries(INHERITED.flatMap((name) => env(name) ? [[name, env(name)!]] : []));
      const result = await new Deno.Command(command[0], {
        args: command.slice(1), env: { ...inherited, ...extra }, clearEnv: true,
      }).output();
      const text = new TextDecoder();
      // git's answers are read from stdout alone.
      const output = command[0] === 'git' ? text.decode(result.stdout)
        : text.decode(result.stdout) + text.decode(result.stderr);
      return { ok: result.success, output };
    },
    fetch: globalThis.fetch,
    measure: () =>
      measureRetrieval({
        fetch: globalThis.fetch,
        now:   () => Date.now(),
        sleep,
        log:   (line) => console.log(line),
        readText: (path) => Deno.readTextFile(path),
        writeText: () => Promise.resolve(),
        commit: () => Promise.resolve(''),
        openrouterKey: env('OPENROUTER_API_KEY') ?? '',
      }, CASES, COMPLETE_CASES),
    readText,
    appendText: (path, text) => Deno.writeTextFile(path, text, { append: true }),
    now: () => Date.now(),
    uuid: () => crypto.randomUUID(),
    sleep,
    log: (line) => console.log(line),
  }));
}

if (import.meta.main) {
  await main();
}
