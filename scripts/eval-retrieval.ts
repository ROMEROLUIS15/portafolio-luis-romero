/**
 * Evaluation of the retrieval step alone: for each labelled question, where does
 * the first chunk that answers it rank with vectors only, keywords only and the
 * production hybrid search. Read-only. Usage and exit codes: evals/README.md.
 *
 *   npm run eval:retrieval
 */

import { parseArgs } from 'node:util';
import { RAG_MATCH_COUNT } from '../supabase/functions/chat/lib.ts';
import { CASES, type RetrievalCase } from '../evals/retrieval-cases.ts';

const ALL_ROWS    = 100; // more than the eligible chunks: the RPC returns every one
const CONCURRENCY = 4;
const TIMEOUT_MS  = 15_000;
const RETRY_MS    = 1_000;
const BASELINE    = 'evals/retrieval-baseline.json';
const REPORTS     = 'evals/reports';
const METHODS     = ['vector', 'keywords', 'hybrid'] as const;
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

export interface Report {
  date:       string;
  commit:     string;
  chunks:     number;
  matchCount: number;
  metrics:    Record<Method, Record<Group, Metrics>>;
  paired:     { hybridOnly: string[]; vectorOnly: string[] };
  cases:      CaseReport[];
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
}

// ─── Ranking and metrics ──────────────────────────────────────────────────────

/** `all` holds every eligible row; `production` is the hybrid answer in its own order. */
export function rankMethods(all: Row[], production: Row[]): Record<Method, Row[]> {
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

async function measureCase(c: RetrievalCase, request: Client): Promise<CaseReport> {
  const { embedding } = await request('/functions/v1/embed', { input: c.ask }) as { embedding?: unknown };
  if (!Array.isArray(embedding) || embedding.length !== 384) throw new Error('embed returned no vector');
  const search = async (matchCount: number) => {
    const rows = await request('/rest/v1/rpc/match_documents_hybrid', {
      query_embedding: embedding,
      query_text:      c.ask,
      query_lang:      c.lang,
      match_count:     matchCount,
    });
    if (!Array.isArray(rows) || !rows.length) throw new Error('the search returned no rows');
    return rows as Row[];
  };
  // Two calls: the candidate pool of the hybrid search depends on match_count.
  const ranked = rankMethods(await search(ALL_ROWS), await search(RAG_MATCH_COUNT));
  const rankIn = (rows: Row[]) => {
    const index = rows.findIndex((r) => c.expected.test(r.content));
    return index < 0 ? null : index + 1;
  };
  const ranks = { vector: rankIn(ranked.vector), keywords: rankIn(ranked.keywords), hybrid: rankIn(ranked.hybrid) };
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
  ];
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

function parseBaseline(text: string): CaseReport[] {
  const cases = (JSON.parse(text) as { cases?: unknown } | null)?.cases;
  const valid = Array.isArray(cases) && cases.length > 0 && cases.every((c) =>
    typeof c?.name === 'string' && typeof c.lang === 'string' &&
    (c.ranks?.hybrid === null || typeof c.ranks?.hybrid === 'number')
  );
  if (!valid) throw new Error(`${BASELINE} does not have the shape of a report`);
  return cases as CaseReport[];
}

async function evaluate(argv: string[], deps: Deps, cases: RetrievalCase[]): Promise<number> {
  const { values } = parseArgs({ args: argv, options: { 'save-baseline': { type: 'boolean', default: false } } });
  const save = values['save-baseline'];
  const stored = save ? null : await deps.readText(BASELINE);
  const baseline = stored === null ? null : parseBaseline(stored);

  const html = await deps.readText('index.html') ?? '';
  const endpoint = html.match(/window\.__CHAT_ENDPOINT__\s*=\s*'([^']+)'/)?.[1];
  const key = html.match(/window\.__CHAT_ANON_KEY__\s*=\s*'([^']+)'/)?.[1];
  if (!endpoint || !key) throw new Error('index.html has no chat endpoint or public key');
  const request = createClient(new URL(endpoint).origin, key, deps);

  const started = new Date(deps.now()).toISOString();
  const docs = await request('/rest/v1/documents?select=id,content,metadata') as Doc[];
  const orphans = cases.filter((c) =>
    !docs.some((d) =>
      (d.metadata.lang === c.lang || d.metadata.source === 'cronix-stats.json') && c.expected.test(d.content)
    )
  );
  if (orphans.length) {
    deps.log(`No eligible chunk matches the label of: ${orphans.map(label).join(', ')}`);
    return 2;
  }

  const results: CaseReport[] = [];
  const failures: string[] = [];
  let next = 0;
  await Promise.all(Array.from({ length: CONCURRENCY }, async () => {
    while (next < cases.length) {
      const i = next++;
      try {
        results[i] = await measureCase(cases[i], request);
      } catch (err) {
        failures.push(`${label(cases[i])}: ${(err as Error).message}`);
      }
    }
  }));
  if (failures.length) {
    deps.log(['Invalid run, nothing was written. Cases that could not be measured:', ...failures].join('\n'));
    return 2;
  }

  const metricsOf = (method: Method) =>
    Object.fromEntries(GROUPS.map((group) => [
      group,
      measure(results.filter((r) => group === 'all' || r.lang === group).map((r) => r.ranks[method])),
    ])) as Record<Group, Metrics>;
  const only = (yes: Method, no: Method) =>
    results.filter((r) => isHit(r.ranks[yes]) && !isHit(r.ranks[no])).map(label);
  const report: Report = {
    date:       started,
    commit:     await deps.commit(),
    chunks:     docs.length,
    matchCount: RAG_MATCH_COUNT,
    metrics:    Object.fromEntries(METHODS.map((m) => [m, metricsOf(m)])) as Report['metrics'],
    paired:     { hybridOnly: only('hybrid', 'vector'), vectorOnly: only('vector', 'hybrid') },
    cases:      results,
  };

  const json = JSON.stringify(report, null, 2) + '\n';
  const markdown = renderMarkdown(report);
  const stem = `${REPORTS}/retrieval-${started.slice(0, 19).replaceAll(':', '-')}`;
  await deps.writeText(`${stem}.json`, json);
  await deps.writeText(`${stem}.md`, markdown);
  deps.log(`${markdown}\nReport: ${stem}.md and .json`);

  if (save) {
    await deps.writeText(BASELINE, json);
    deps.log(`Baseline saved: ${BASELINE}`);
  }
  if (!baseline) return 0;

  let lost = false;
  for (const now of results) {
    const before = baseline.find((b) => b.name === now.name && b.lang === now.lang);
    if (!before || isHit(before.ranks.hybrid) === isHit(now.ranks.hybrid)) continue;
    lost ||= !isHit(now.ranks.hybrid);
    deps.log(`Against the baseline, hybrid hit@6 ${isHit(now.ranks.hybrid) ? 'gained' : 'lost'}: ${label(now)}`);
  }
  return lost ? 1 : 0;
}

/** Returns the exit code: 0 fine, 1 a hit was lost, 2 the run could not measure. */
export async function run(argv: string[], deps: Deps, cases: RetrievalCase[] = CASES): Promise<number> {
  try {
    return await evaluate(argv, deps, cases);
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
  }));
}
