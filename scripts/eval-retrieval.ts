/**
 * Evaluation of the retrieval step alone: for each labelled question, where does
 * the first chunk that answers it rank with vectors only, keywords only, the
 * hybrid search and the re-ranked hybrid pool that production uses, and do
 * multi-fact questions get every fact among the first 6. Read-only. Usage and
 * exit codes: evals/README.md.
 *
 *   npm run eval:retrieval
 */

import { parseArgs } from 'node:util';
import {
  buildRerankers, RAG_MATCH_COUNT, RERANK_MODEL, RERANK_POOL, rerankChunks,
} from '../supabase/functions/chat/lib.ts';
import { CASES, COMPLETE_CASES, type CompleteCase, type RetrievalCase } from '../evals/retrieval-cases.ts';

const ALL_ROWS    = 100; // more than the eligible chunks: the RPC returns every one
const CONCURRENCY = 4;
const TIMEOUT_MS  = 15_000;
const RETRY_MS    = 1_000;
const BASELINE    = 'evals/retrieval-baseline.json';
const NO_KEY      = 'OPENROUTER_API_KEY is not set: the re-ranked method cannot be measured';
const REPORTS     = 'evals/reports';
const METHODS     = ['vector', 'keywords', 'hybrid', 'reranked'] as const;
const GROUPS      = ['all', 'es', 'en'] as const;

type Method = typeof METHODS[number];
type Group = typeof GROUPS[number];

/** A row of match_documents_hybrid. */
export interface Row {
  id:         number;
  content:    string;
  source:     string;
  lang:       string;
  similarity: number;
  fts_rank:   number;
}

interface Doc {
  content:  string;
  metadata: { source: string; lang: string };
}

interface Metrics {
  cases: number;
  hit1:  number;
  hit3:  number;
  hit6:  number;
  mrr6:  number;
}

interface CaseReport {
  name:      string;
  lang:      'es' | 'en';
  ask:       string;
  ranks:     Record<Method, number | null>;
  /** What the hybrid search returned instead, only for its misses. */
  returned?: { source: string; text: string }[];
}

interface Completeness {
  cases:     number;
  /** Share of cases with every fact among the first 6. */
  complete6: number;
  /** Mean share of facts among the first 6. */
  coverage6: number;
}

interface CompleteReport {
  name:    string;
  lang:    'es' | 'en';
  ask:     string;
  facts:   string[];
  missing: Record<Method, string[]>;
}

export interface Report {
  date:       string;
  commit:     string;
  chunks:     number;
  matchCount: number;
  metrics:    Record<Method, Record<Group, Metrics>>;
  paired:     { hybridOnly: string[]; vectorOnly: string[] };
  cases:      CaseReport[];
  complete:      Record<Method, Record<Group, Completeness>>;
  completeCases: CompleteReport[];
  rerank:        { model: string; calls: number; costUsd: number; latencyMs: { p50: number | null; p95: number | null } };
}

export interface Deps {
  fetch:     typeof fetch;
  now:       () => number;
  sleep:     (ms: number) => Promise<void>;
  log:       (line: string) => void;
  /** null when the file does not exist. */
  readText:  (path: string) => Promise<string | null>;
  writeText: (path: string, text: string) => Promise<void>;
  commit:    () => Promise<string>;
  /** Empty when the variable is not set. */
  openrouterKey: string;
}

// ─── Ranking and metrics ──────────────────────────────────────────────────────

/** `all` holds every eligible row; `production` is the hybrid answer in its own order. */
export function rankMethods(all: Row[], production: Row[]): Record<Exclude<Method, 'reranked'>, Row[]> {
  return {
    vector:   [...all].sort((a, b) => b.similarity - a.similarity || a.id - b.id),
    keywords: all.filter((r) => r.fts_rank > 0)
      .sort((a, b) => b.fts_rank - a.fts_rank || b.similarity - a.similarity || a.id - b.id),
    hybrid:   production,
  };
}

/** `ranks` holds the 1-based position of the first sufficient chunk, or null. */
export function measure(ranks: (number | null)[]): Metrics {
  const mean = (value: (rank: number) => number) =>
    ranks.reduce<number>((sum, r) => sum + (r === null ? 0 : value(r)), 0) / (ranks.length || 1);
  const hit = (k: number) => mean((r) => r <= k ? 1 : 0);
  return { cases: ranks.length, hit1: hit(1), hit3: hit(3), hit6: hit(6), mrr6: mean((r) => r <= 6 ? 1 / r : 0) };
}

function measureFacts(cases: CompleteReport[], method: Method): Completeness {
  const mean = (value: (c: CompleteReport) => number) =>
    cases.reduce((sum, c) => sum + value(c), 0) / (cases.length || 1);
  return {
    cases:     cases.length,
    complete6: mean((c) => c.missing[method].length ? 0 : 1),
    coverage6: mean((c) => 1 - c.missing[method].length / c.facts.length),
  };
}

/** Nearest rank; null with no values. */
const percentile = (values: number[], p: number) =>
  [...values].sort((a, b) => a - b)[Math.ceil(values.length * p) - 1] ?? null;

const isHit = (rank: number | null) => rank !== null && rank <= 6;
const label = (c: { name: string; lang: string }) => `${c.name} (${c.lang})`;

/** The first 60 characters that tell chunks apart: headings and date lines repeat. */
function excerpt(content: string): string {
  const body = content.split('\n').filter((line) => !/^#|Duraci[oó]n:|Duration:/.test(line));
  return (body.join(' ').trim() || content).replace(/\s+/g, ' ').slice(0, 60);
}

// ─── Requests ─────────────────────────────────────────────────────────────────

/** GET without a body, POST with one. One retry on network error, 429 or 5xx. */
function createClient(origin: string, key: string, deps: Deps) {
  return async function request(path: string, body?: unknown): Promise<unknown> {
    for (let attempt = 1;; attempt++) {
      let failure: string;
      let retry = true;
      try {
        const res = await deps.fetch(new URL(path, origin), {
          method: body === undefined ? 'GET' : 'POST',
          headers: { 'apikey': key, 'Authorization': `Bearer ${key}`, 'Content-Type': 'application/json' },
          body: body === undefined ? undefined : JSON.stringify(body),
          signal: AbortSignal.timeout(TIMEOUT_MS),
        });
        if (res.ok) return await res.json();
        await res.body?.cancel();
        failure = `HTTP ${res.status}`;
        retry = res.status === 429 || res.status >= 500;
      } catch (err) {
        failure = (err as Error).message;
      }
      if (!retry || attempt === 2) throw new Error(`${path.split('?')[0]}: ${failure}`);
      await deps.sleep(RETRY_MS);
    }
  };
}

type Client = ReturnType<typeof createClient>;

/**
 * The production re-ranker step, with OpenRouter alone: Voyage's free quota
 * allows 3 requests a minute. A failure is retried once and then thrown, so the
 * silent fallback to the hybrid order is never reported as re-ranked.
 */
function createReranker(deps: Deps) {
  const rerankers = buildRerankers({ openrouter: deps.openrouterKey });
  const latencies: number[] = [];
  let costUsd = 0;
  return {
    async apply(query: string, pool: Row[]): Promise<Row[]> {
      if (pool.length <= 1) return pool;
      for (let attempt = 1;; attempt++) {
        const result = await rerankChunks(query, pool, { rerankers, fetchImpl: deps.fetch });
        costUsd += result.costUsd ?? 0;
        if (result.outcome === 'reranked') {
          latencies.push(result.attempts[0].latencyMs);
          return result.chunks;
        }
        if (attempt === 2) {
          throw new Error(`rerank: ${result.outcome}${result.httpStatus ? ` ${result.httpStatus}` : ''}`);
        }
        await deps.sleep(RETRY_MS);
      }
    },
    totals: (): Report['rerank'] => ({
      model: RERANK_MODEL,
      calls: latencies.length,
      costUsd,
      latencyMs: { p50: percentile(latencies, 0.5), p95: percentile(latencies, 0.95) },
    }),
  };
}

type Rerank = ReturnType<typeof createReranker>['apply'];

async function searchMethods(
  ask: string, lang: string, request: Client, rerank: Rerank,
): Promise<Record<Method, Row[]>> {
  const { embedding } = await request('/functions/v1/embed', { input: ask }) as { embedding?: unknown };
  if (!Array.isArray(embedding) || embedding.length !== 384) throw new Error('embed returned no vector');
  const search = async (matchCount: number) => {
    const rows = await request('/rest/v1/rpc/match_documents_hybrid', {
      query_embedding: embedding,
      query_text:      ask,
      query_lang:      lang,
      match_count:     matchCount,
    });
    if (!Array.isArray(rows) || !rows.length) throw new Error('the search returned no rows');
    return rows as Row[];
  };
  // Separate calls: the candidate pool of the hybrid search depends on match_count.
  const ranked = rankMethods(await search(ALL_ROWS), await search(RAG_MATCH_COUNT));
  return { ...ranked, reranked: await rerank(ask, await search(RERANK_POOL)) };
}

const perMethod = <T>(value: (method: Method) => T) =>
  Object.fromEntries(METHODS.map((m) => [m, value(m)])) as Record<Method, T>;

async function measureCase(c: RetrievalCase, request: Client, rerank: Rerank): Promise<CaseReport> {
  const ranked = await searchMethods(c.ask, c.lang, request, rerank);
  const ranks = perMethod((m) => {
    const index = ranked[m].findIndex((r) => c.expected.test(r.content));
    return index < 0 ? null : index + 1;
  });
  return {
    name: c.name,
    lang: c.lang,
    ask:  c.ask,
    ranks,
    ...(isHit(ranks.hybrid)
      ? {}
      : { returned: ranked.hybrid.map((r) => ({ source: r.source, text: excerpt(r.content) })) }),
  };
}

async function measureCompleteCase(c: CompleteCase, request: Client, rerank: Rerank): Promise<CompleteReport> {
  const ranked = await searchMethods(c.ask, c.lang, request, rerank);
  return {
    name:    c.name,
    lang:    c.lang,
    ask:     c.ask,
    facts:   c.needs.map(String),
    missing: perMethod((m) => {
      const top = ranked[m].slice(0, RAG_MATCH_COUNT);
      return c.needs.filter((need) => !top.some((r) => need.test(r.content))).map(String);
    }),
  };
}

// ─── Report ───────────────────────────────────────────────────────────────────

function renderMarkdown(r: Report): string {
  const pct = (v: number) => `${(v * 100).toFixed(1)}%`;
  const cell = (s: string) => s.replaceAll('|', '\\|');
  const list = (names: string[]) => names.length ? names.join(', ') : 'none';
  const lines = [
    '# Retrieval evaluation',
    '',
    `- Date: ${r.date}`,
    `- Git commit: ${r.commit}`,
    `- Chunks: ${r.chunks}`,
    `- Cases: ${r.cases.length}`,
    '',
    '| Method | Group | Cases | hit@1 | hit@3 | hit@6 | MRR@6 |',
    '|---|---|---|---|---|---|---|',
    ...METHODS.flatMap((method) =>
      GROUPS.map((group) => {
        const m = r.metrics[method][group];
        return `| ${method} | ${group} | ${m.cases} | ${pct(m.hit1)} | ${pct(m.hit3)} | ${pct(m.hit6)} | ${
          m.mrr6.toFixed(3)
        } |`;
      })
    ),
    '',
    '## Hybrid against vector at 6',
    '',
    `- Only hybrid hits (${r.paired.hybridOnly.length}): ${list(r.paired.hybridOnly)}`,
    `- Only vector hits (${r.paired.vectorOnly.length}): ${list(r.paired.vectorOnly)}`,
    '',
    '## Rank of the first sufficient chunk',
    '',
    '| Case | Vector | Keywords | Hybrid |',
    '|---|---|---|---|',
    ...r.cases.map((c) => `| ${label(c)} | ${METHODS.map((m) => c.ranks[m] ?? '-').join(' | ')} |`),
    '',
    '## Re-ranking',
    '',
    `- Model: ${r.rerank.model}`,
    `- Calls: ${r.rerank.calls}`,
    `- Total cost: ${r.rerank.costUsd.toFixed(6)} USD`,
    `- Latency p50 / p95: ${r.rerank.latencyMs.p50 ?? '-'} / ${r.rerank.latencyMs.p95 ?? '-'} ms`,
  ];
  if (r.completeCases.length) {
    lines.push(
      '',
      '## Multi-fact cases at 6',
      '',
      '| Method | Group | Cases | complete@6 | coverage@6 |',
      '|---|---|---|---|---|',
      ...METHODS.flatMap((method) =>
        GROUPS.map((group) => {
          const c = r.complete[method][group];
          return `| ${method} | ${group} | ${c.cases} | ${pct(c.complete6)} | ${pct(c.coverage6)} |`;
        })
      ),
      '',
      '## Missing facts',
      '',
      '| Case | Hybrid | Reranked |',
      '|---|---|---|',
      ...r.completeCases.map((c) =>
        `| ${label(c)} | ${cell(list(c.missing.hybrid))} | ${cell(list(c.missing.reranked))} |`
      ),
    );
  }
  const misses = r.cases.filter((c) => c.returned);
  if (misses.length) {
    lines.push('', '## Hybrid misses at 6: what came back');
    for (const c of misses) {
      lines.push('', `### ${label(c)}: ${c.ask}`, '', ...c.returned!.map((x) => `- ${x.source}: ${cell(x.text)}`));
    }
  }
  return lines.join('\n') + '\n';
}

// ─── The command ──────────────────────────────────────────────────────────────

export interface Baseline {
  cases:          CaseReport[];
  /** Absent from reports made before multi-fact cases. */
  completeCases?: CompleteReport[];
}

export function parseBaseline(text: string): Baseline {
  const { cases, completeCases } = (JSON.parse(text) ?? {}) as { cases?: unknown; completeCases?: unknown };
  const isRank = (rank: unknown) => rank === null || typeof rank === 'number';
  const valid = Array.isArray(cases) && cases.length > 0 && cases.every((c) =>
    typeof c?.name === 'string' && typeof c.lang === 'string' && isRank(c.ranks?.hybrid) &&
    (c.ranks.reranked === undefined || isRank(c.ranks.reranked))
  ) && (completeCases === undefined || (Array.isArray(completeCases) && completeCases.every((c) =>
    typeof c?.name === 'string' && typeof c.lang === 'string' && Array.isArray(c.missing?.reranked)
  )));
  if (!valid) throw new Error(`${BASELINE} does not have the shape of a report`);
  return { cases, completeCases } as Baseline;
}

/**
 * Measures the deployed search for every case and writes nothing. It throws when anything could
 * not be measured. A label that no chunk matches is refused, or with `orphans: 'measure'` counts
 * as a miss, which is what a load that removed the fact has to show.
 */
export async function measureRetrieval(
  deps: Deps, cases: RetrievalCase[] = CASES, complete: CompleteCase[] = COMPLETE_CASES,
  { orphans: onOrphans = 'refuse' }: { orphans?: 'refuse' | 'measure' } = {},
): Promise<Report> {
  if (!deps.openrouterKey) throw new Error(NO_KEY);
  const html = await deps.readText('index.html') ?? '';
  const endpoint = html.match(/window\.__CHAT_ENDPOINT__\s*=\s*'([^']+)'/)?.[1];
  const key = html.match(/window\.__CHAT_ANON_KEY__\s*=\s*'([^']+)'/)?.[1];
  if (!endpoint || !key) throw new Error('index.html has no chat endpoint or public key');
  const request = createClient(new URL(endpoint).origin, key, deps);

  const started = new Date(deps.now()).toISOString();
  const docs = await request('/rest/v1/documents?select=id,content,metadata') as Doc[];
  const eligible = (lang: string, expected: RegExp) =>
    docs.some((d) =>
      (d.metadata.lang === lang || d.metadata.source === 'cronix-stats.json') && expected.test(d.content)
    );
  const orphans = [
    ...cases.filter((c) => !eligible(c.lang, c.expected)).map(label),
    ...complete.flatMap((c) =>
      c.needs.filter((need) => !eligible(c.lang, need)).map((need) => `${label(c)} ${need}`)
    ),
  ];
  if (orphans.length && onOrphans === 'refuse') {
    throw new Error(`No eligible chunk matches the label of: ${orphans.join(', ')}`);
  }

  const reranker = createReranker(deps);
  const results: CaseReport[] = [];
  const completeResults: CompleteReport[] = [];
  const failures: string[] = [];
  const jobs = [
    ...cases.map((c, i) => ({
      c,
      run: async () => { results[i] = await measureCase(c, request, reranker.apply); },
    })),
    ...complete.map((c, i) => ({
      c,
      run: async () => { completeResults[i] = await measureCompleteCase(c, request, reranker.apply); },
    })),
  ];
  let next = 0;
  await Promise.all(Array.from({ length: CONCURRENCY }, async () => {
    while (next < jobs.length) {
      const job = jobs[next++];
      try {
        await job.run();
      } catch (err) {
        failures.push(`${label(job.c)}: ${(err as Error).message}`);
      }
    }
  }));
  if (failures.length) {
    throw new Error(['Invalid run, nothing was written. Cases that could not be measured:', ...failures].join('\n'));
  }

  const inGroup = (group: Group) => (c: { lang: string }) => group === 'all' || c.lang === group;
  const perGroup = <T>(value: (group: Group) => T) =>
    Object.fromEntries(GROUPS.map((group) => [group, value(group)])) as Record<Group, T>;
  const only = (yes: Method, no: Method) =>
    results.filter((r) => isHit(r.ranks[yes]) && !isHit(r.ranks[no])).map(label);
  return {
    date:       started,
    commit:     await deps.commit(),
    chunks:     docs.length,
    matchCount: RAG_MATCH_COUNT,
    metrics:    perMethod((m) => perGroup((g) => measure(results.filter(inGroup(g)).map((r) => r.ranks[m])))),
    paired:     { hybridOnly: only('hybrid', 'vector'), vectorOnly: only('vector', 'hybrid') },
    cases:      results,
    complete:      perMethod((m) => perGroup((g) => measureFacts(completeResults.filter(inGroup(g)), m))),
    completeCases: completeResults,
    rerank:        reranker.totals(),
  };
}

export interface Change {
  metric: 'hit@6' | 'complete@6';
  gained: boolean;
  name:   string;
}

/** What the re-ranked order found before and no longer does, and the reverse. */
export function changes(before: Baseline, after: Pick<Baseline, 'cases' | 'completeCases'>): Change[] {
  const found: Change[] = [];
  const compare = (metric: Change['metric'], was: boolean, is: boolean, name: string) => {
    if (was !== is) found.push({ metric, gained: is, name });
  };
  const same = (a: { name: string; lang: string }) => (b: { name: string; lang: string }) =>
    a.name === b.name && a.lang === b.lang;
  for (const now of after.cases) {
    const old = before.cases.find(same(now));
    if (!old) continue;
    // Before re-ranking, hybrid was the production order.
    const rank = old.ranks.reranked === undefined ? old.ranks.hybrid : old.ranks.reranked;
    compare('hit@6', isHit(rank), isHit(now.ranks.reranked), label(now));
  }
  for (const now of after.completeCases ?? []) {
    const old = before.completeCases?.find(same(now));
    if (old) compare('complete@6', !old.missing.reranked.length, !now.missing.reranked.length, label(now));
  }
  return found;
}

export const losses = (before: Baseline, after: Pick<Baseline, 'cases' | 'completeCases'>): Change[] =>
  changes(before, after).filter((change) => !change.gained);

async function evaluate(argv: string[], deps: Deps, cases: RetrievalCase[], complete: CompleteCase[]): Promise<number> {
  const { values } = parseArgs({ args: argv, options: { 'save-baseline': { type: 'boolean', default: false } } });
  const save = values['save-baseline'];
  if (!deps.openrouterKey) throw new Error(NO_KEY);
  const stored = save ? null : await deps.readText(BASELINE);
  const baseline = stored === null ? null : parseBaseline(stored);
  const report = await measureRetrieval(deps, cases, complete);

  const json = JSON.stringify(report, null, 2) + '\n';
  const markdown = renderMarkdown(report);
  const stem = `${REPORTS}/retrieval-${report.date.slice(0, 19).replaceAll(':', '-')}`;
  await deps.writeText(`${stem}.json`, json);
  await deps.writeText(`${stem}.md`, markdown);
  deps.log(`${markdown}\nReport: ${stem}.md and .json`);

  if (save) {
    await deps.writeText(BASELINE, json);
    deps.log(`Baseline saved: ${BASELINE}`);
  }
  if (!baseline) return 0;

  for (const { metric, gained, name } of changes(baseline, report)) {
    deps.log(`Against the baseline, reranked ${metric} ${gained ? 'gained' : 'lost'}: ${name}`);
  }
  return losses(baseline, report).length ? 1 : 0;
}

/** Returns the exit code: 0 fine, 1 a hit or a complete case was lost, 2 the run could not measure. */
export async function run(
  argv: string[], deps: Deps, cases: RetrievalCase[] = CASES, complete: CompleteCase[] = COMPLETE_CASES,
): Promise<number> {
  try {
    return await evaluate(argv, deps, cases, complete);
  } catch (err) {
    deps.log((err as Error).message);
    return 2;
  }
}

if (import.meta.main) {
  Deno.exit(await run(Deno.args, {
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
    openrouterKey: Deno.env.get('OPENROUTER_API_KEY') ?? '',
  }));
}
