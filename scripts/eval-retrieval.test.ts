import { assert, assertEquals, assertNotMatch, assertStringIncludes } from 'https://deno.land/std@0.224.0/assert/mod.ts';
import { CASES, COMPLETE_CASES, type CompleteCase, type RetrievalCase } from '../evals/retrieval-cases.ts';
import { type Deps, measure, rankMethods, type Report, type Row, run } from './eval-retrieval.ts';

const KEY = 'sb_publishable_synthetic_key';
const RERANK_KEY = 'sk-or-synthetic-key';
const RERANK_PATH = '/api/v1/rerank';
const NONE: CompleteCase[] = [];
const BASELINE = 'evals/retrieval-baseline.json';
const INDEX = `<script>
  window.__CHAT_ENDPOINT__ = 'https://project.fixture.invalid/functions/v1/chat';
  window.__CHAT_ANON_KEY__ = '${KEY}';
</script>`;

const row = (id: number, content: string, similarity: number, fts_rank = 0): Row =>
  ({ id, content, source: 'cv.md', lang: 'en', similarity, fts_rank });

Deno.test('rankings — vector by similarity, keywords only with a match, ties by id, hybrid as returned', () => {
  const all = [row(3, 'c', 0.8, 0.5), row(2, 'b', 0.8, 0.5), row(1, 'a', 0.7, 0.9), row(4, 'd', 0.9, 0)];
  const production = [row(2, 'b', 0.8, 0.5), row(4, 'd', 0.9)];
  const ranked = rankMethods(all, production);
  assertEquals(ranked.vector.map((r) => r.id), [4, 2, 3, 1]);
  assertEquals(ranked.keywords.map((r) => r.id), [1, 2, 3]);
  assertEquals(ranked.hybrid.map((r) => r.id), [2, 4]);
});

Deno.test('metrics — hit@k and MRR@6 on a hand-computed example', () => {
  // Ranks 1, 3, 7 (beyond every k) and absent.
  const m = measure([1, 3, 7, null]);
  assertEquals([m.cases, m.hit1, m.hit3, m.hit6], [4, 0.25, 0.5, 0.5]);
  assertEquals(m.mrr6, (1 + 1 / 3) / 4);
});

Deno.test('cases — 20 topics in two languages with unique names', () => {
  assertEquals(CASES.length, 40);
  assertEquals(new Set(CASES.map((c) => `${c.name} ${c.lang}`)).size, 40);
  assertEquals(CASES.filter((c) => c.lang === 'es').length, 20);
});

// ─── The whole command, with a fake project and file system ───────────────────

const TWO: RetrievalCase[] = [
  { name: 'alpha', lang: 'en', ask: 'alpha?', expected: /ALPHA/ },
  { name: 'beta', lang: 'es', ask: 'beta?', expected: /BETA/ },
];
const DOCS = [
  { id: 1, content: '## Heading\nALPHA fact', metadata: { source: 'cv.md', lang: 'en' } },
  { id: 2, content: '## Encabezado\nBETA fact', metadata: { source: 'cv.md', lang: 'es' } },
  { id: 3, content: '## Other\nunrelated text', metadata: { source: 'other.md', lang: 'es' } },
];
const ALPHA = row(1, DOCS[0].content, 0.9, 0.4);
const BETA = { ...row(2, DOCS[1].content, 0.8, 0.3), lang: 'es' };
const OTHER = { ...row(3, DOCS[2].content, 0.7), lang: 'es', source: 'other.md' };

interface Options {
  /** Hybrid rows of a case at 6; by default the right chunk comes first. */
  hybrid?: (lang: string) => Row[];
  /** The wider pool handed to the re-ranker; the same rows by default. */
  rows18?: (lang: string) => Row[];
  /** Indexes best first; by default the order received. */
  order?:  (documents: string[]) => number[];
  /** A response that replaces the normal one, or nothing to keep it. */
  fail?:   (path: string, body: Record<string, unknown>) => Response | undefined;
}

function harness(options: Options = {}) {
  const calls: { path: string; headers: Headers; body: Record<string, unknown> }[] = [];
  const files = new Map<string, string>([['index.html', INDEX]]);
  const output: string[] = [];
  const pool = (lang: string) => lang === 'en' ? [ALPHA] : [BETA, OTHER];
  const deps: Deps = {
    fetch: (async (input, init) => {
      const request = new Request(input, init);
      const { pathname } = new URL(request.url);
      const body = request.method === 'POST' ? await request.json() : {};
      calls.push({ path: pathname, headers: request.headers, body });
      const failure = options.fail?.(pathname, body);
      if (failure) return failure;
      if (pathname === '/rest/v1/documents') return Response.json(DOCS);
      if (pathname === '/functions/v1/embed') return Response.json({ embedding: Array(384).fill(0.1) });
      const lang = body.query_lang as string;
      if (pathname === RERANK_PATH) {
        const documents = body.documents as string[];
        const order = options.order?.(documents) ?? documents.map((_, i) => i);
        return Response.json({
          results: order.map((index, position) => ({ index, relevance_score: 1 - position / 100 })),
          usage: { total_tokens: 100, cost: 0.0002 },
        });
      }
      const rows = body.match_count === 6 ? options.hybrid : body.match_count === 40 ? options.rows18 : undefined;
      return Response.json((rows ?? pool)(lang));
    }) as typeof fetch,
    openrouterKey: RERANK_KEY,
    now: () => Date.parse('2026-12-23T10:00:00Z'),
    sleep: async () => {},
    log: (line) => { output.push(line); },
    readText: async (path) => files.get(path) ?? null,
    writeText: async (path, text) => { files.set(path, text); },
    commit: async () => 'abc1234',
  };
  const written = () => [...files.keys()].filter((p) => p !== 'index.html');
  const report = () =>
    JSON.parse(files.get(written().find((p) => p.startsWith('evals/reports/') && p.endsWith('.json'))!)!) as Report;
  const paths = (path: string) => calls.filter((c) => c.path === path);
  return { deps, calls, files, output, written, report, paths };
}

Deno.test('run — one embedding and three searches per case, with the public key, and no secrets reported', async () => {
  const h = harness();
  assertEquals(await run([], h.deps, TWO, NONE), 0);
  assertEquals(h.paths('/functions/v1/embed').map((c) => c.body.input).sort(), ['alpha?', 'beta?']);
  assertEquals(h.paths('/rest/v1/rpc/match_documents_hybrid').map((c) => c.body.match_count).sort(), [100, 100, 40, 40, 6, 6]);
  for (const { headers } of h.calls.filter((c) => c.path !== RERANK_PATH)) {
    assertEquals(headers.get('apikey'), KEY);
    assertEquals(headers.get('authorization'), `Bearer ${KEY}`);
  }
  const report = h.report();
  assertEquals([report.commit, report.chunks, report.cases.length], ['abc1234', 3, 2]);
  assertEquals(report.cases[0].ranks, { vector: 1, keywords: 1, hybrid: 1, reranked: 1 });
  assertEquals(report.metrics.hybrid.all.hit1, 1);
  assertEquals(report.metrics.vector.es.cases, 1);
  assertEquals(h.written().length, 2);
  for (const text of [...h.written().map((p) => h.files.get(p)!), ...h.output]) {
    assertNotMatch(text, new RegExp(KEY));
    assertNotMatch(text, new RegExp(RERANK_KEY));
    assertNotMatch(text, /apikey|authorization/i);
  }
});

Deno.test('run — a hybrid miss is listed with what came back, and paired against vector', async () => {
  const h = harness({ hybrid: (lang) => lang === 'es' ? [OTHER] : [ALPHA] });
  assertEquals(await run([], h.deps, TWO, NONE), 0);
  const report = h.report();
  assertEquals(report.cases[1].ranks, { vector: 1, keywords: 1, hybrid: null, reranked: 1 });
  assertEquals(report.cases[1].returned, [{ source: 'other.md', text: 'unrelated text' }]);
  assertEquals(report.paired, { hybridOnly: [], vectorOnly: ['beta (es)'] });
  const markdown = h.files.get(h.written().find((p) => p.endsWith('.md'))!)!;
  assertStringIncludes(markdown, 'hit@6');
  assertStringIncludes(markdown, 'other.md');
  assertStringIncludes(markdown, '| beta (es) | 1 | 1 | - |');
});

Deno.test('run — a label with no eligible chunk exits 2 before embedding', async () => {
  const h = harness();
  // ALPHA only exists in English.
  const cases: RetrievalCase[] = [{ name: 'alpha', lang: 'es', ask: 'alfa?', expected: /ALPHA/ }];
  assertEquals(await run([], h.deps, cases, NONE), 2);
  assertEquals(h.paths('/functions/v1/embed').length, 0);
  assertStringIncludes(h.output.join('\n'), 'alpha (es)');
});

Deno.test('run — a request that keeps failing invalidates the run instead of counting a miss', async () => {
  const h = harness({
    fail: (path, body) => path.endsWith('/embed') && body.input === 'beta?' ? new Response('', { status: 503 }) : undefined,
  });
  assertEquals(await run(['--save-baseline'], h.deps, TWO, NONE), 2);
  assertEquals(h.paths('/functions/v1/embed').filter((c) => c.body.input === 'beta?').length, 2);
  assertEquals(h.written(), []);
  assertStringIncludes(h.output.join('\n'), 'beta (es)');
});

Deno.test('run — one retry recovers a 429 or a network error, a 400 is not retried', async () => {
  let failures = 1;
  const limited = harness({ fail: () => failures-- > 0 ? new Response('', { status: 429 }) : undefined });
  assertEquals(await run([], limited.deps, TWO, NONE), 0);
  let drops = 1;
  const dropped = harness({
    fail: () => {
      if (drops-- > 0) throw new TypeError('connection reset');
      return undefined;
    },
  });
  assertEquals(await run([], dropped.deps, TWO, NONE), 0);
  const bad = harness({ fail: () => new Response('', { status: 400 }) });
  assertEquals(await run([], bad.deps, TWO, NONE), 2);
  assertEquals(bad.calls.length, 1);
});

Deno.test('run — the saved baseline flags a lost hit with 1 and a gained one with 0', async () => {
  const first = harness();
  assertEquals(await run(['--save-baseline'], first.deps, TWO, NONE), 0);
  const saved = first.files.get(BASELINE)!;

  const lost = harness({ rows18: (lang) => lang === 'es' ? [OTHER] : [ALPHA] });
  lost.files.set(BASELINE, saved);
  assertEquals(await run([], lost.deps, TWO, NONE), 1);
  assertStringIncludes(lost.output.join('\n'), 'lost: beta (es)');

  assertEquals(await run(['--save-baseline'], lost.deps, TWO, NONE), 0);
  const gained = harness();
  gained.files.set(BASELINE, lost.files.get(BASELINE)!);
  assertEquals(await run([], gained.deps, TWO, NONE), 0);
  assertStringIncludes(gained.output.join('\n'), 'gained: beta (es)');
});

Deno.test('run — an unreadable or misshapen baseline exits 2 with no requests', async () => {
  for (const text of ['{ nope', '{"cases":[]}', '{"cases":[{"name":"alpha","lang":"en"}]}', 'null']) {
    const h = harness();
    h.files.set(BASELINE, text);
    assertEquals(await run([], h.deps, TWO, NONE), 2, text);
    assertEquals(h.calls.length, 0, text);
  }
  const unreadable = harness();
  unreadable.deps.readText = async () => { throw new Error('permission denied'); };
  assertEquals(await run([], unreadable.deps, TWO, NONE), 2);
  assertEquals(unreadable.calls.length, 0);
});

Deno.test('run — an unexpected exception exits 2', async () => {
  const h = harness();
  h.deps.commit = async () => { throw new Error('boom'); };
  assertEquals(await run([], h.deps, TWO, NONE), 2);
  assert(h.output.join('\n').includes('boom'));
});

Deno.test('run — at most four cases are measured at a time', async () => {
  let active = 0;
  let peak = 0;
  const h = harness();
  const inner = h.deps.fetch;
  h.deps.fetch = (async (input, init) => {
    peak = Math.max(peak, ++active);
    await new Promise((resolve) => setTimeout(resolve, 1));
    active--;
    return await inner(input, init);
  }) as typeof fetch;
  const many = Array.from({ length: 12 }, (_, i) => ({ ...TWO[0], name: `alpha-${i}` }));
  assertEquals(await run([], h.deps, many, NONE), 0);
  assert(peak <= 4, `peak ${peak}`);
});

// ─── Re-ranking and multi-fact cases ──────────────────────────────────────────

const FACTS: CompleteCase[] = [
  { name: 'both', lang: 'es', ask: 'ambos?', needs: [/BETA/, /unrelated/] },
];
/** Puts the BETA chunk last, so a pool cut at 6 by the re-ranker can lose it. */
const betaLast = (documents: string[]) =>
  documents.map((_, i) => i).sort((a, b) => Number(documents[a].includes('BETA')) - Number(documents[b].includes('BETA')));
const filler = Array.from({ length: 6 }, (_, i) => ({ ...OTHER, id: 10 + i }));

Deno.test('cases — 24 multi-fact questions in two languages with unique names', () => {
  assertEquals(COMPLETE_CASES.length, 24);
  assertEquals(new Set(COMPLETE_CASES.map((c) => `${c.name} ${c.lang}`)).size, 24);
  assertEquals(COMPLETE_CASES.filter((c) => c.lang === 'es').length, 10);
  assert(COMPLETE_CASES.every((c) => c.needs.length > 1));
});

Deno.test('run — the hybrid pool goes through the re-ranker, and its cost and latency are reported', async () => {
  const h = harness({ rows18: (lang) => lang === 'es' ? [OTHER, BETA] : [ALPHA], order: () => [1, 0] });
  assertEquals(await run([], h.deps, TWO, NONE), 0);
  // A pool of one is not re-ranked, as in production.
  assertEquals(h.paths(RERANK_PATH).map((c) => [c.body.model, c.body.query, c.body.documents]),
    [['mongodb/rerank-3', 'beta?', [OTHER.content, BETA.content]]]);
  assertEquals(h.paths(RERANK_PATH)[0].headers.get('authorization'), `Bearer ${RERANK_KEY}`);
  const report = h.report();
  assertEquals(report.cases[1].ranks.reranked, 1);
  assertEquals([report.rerank.calls, report.rerank.costUsd], [1, 0.0002]);
  assert(Number.isInteger(report.rerank.latencyMs.p50) && Number.isInteger(report.rerank.latencyMs.p95));
});

Deno.test('run — complete@6 and coverage@6, with the facts each method misses', async () => {
  const h = harness({ hybrid: () => [BETA, OTHER], rows18: () => [BETA, ...filler], order: betaLast });
  assertEquals(await run([], h.deps, [], FACTS), 0);
  const report = h.report();
  assertEquals(report.complete.hybrid.all, { cases: 1, complete6: 1, coverage6: 1 });
  assertEquals(report.complete.reranked.es, { cases: 1, complete6: 0, coverage6: 0.5 });
  assertEquals(report.complete.reranked.en, { cases: 0, complete6: 0, coverage6: 0 });
  assertEquals(report.completeCases[0].missing.hybrid, []);
  assertEquals(report.completeCases[0].missing.reranked, ['/BETA/']);
  const markdown = h.files.get(h.written().find((p) => p.endsWith('.md'))!)!;
  assertStringIncludes(markdown, 'complete@6');
  assertStringIncludes(markdown, '| both (es) | none | /BETA/ |');
});

Deno.test('run — a fact with no eligible chunk exits 2 before embedding', async () => {
  const h = harness();
  const facts: CompleteCase[] = [{ name: 'both', lang: 'es', ask: '?', needs: [/BETA/, /ALPHA/] }];
  assertEquals(await run([], h.deps, [], facts), 2);
  assertEquals(h.paths('/functions/v1/embed').length, 0);
  assertStringIncludes(h.output.join('\n'), 'both (es) /ALPHA/');
});

Deno.test('run — without the re-ranker key it exits 2 before any request', async () => {
  const h = harness();
  h.deps.openrouterKey = '';
  assertEquals(await run([], h.deps, TWO, NONE), 2);
  assertEquals([h.calls.length, h.written().length], [0, 0]);
  assertStringIncludes(h.output.join('\n'), 'OPENROUTER_API_KEY');
});

Deno.test('run — a re-ranker failure is retried once, and never counts as a re-ranked result', async () => {
  let failures = 1;
  const once = harness({ fail: (path) => path === RERANK_PATH && failures-- > 0
    ? new Response('', { status: 429 }) : undefined });
  assertEquals(await run([], once.deps, TWO, NONE), 0);
  assertEquals(once.paths(RERANK_PATH).length, 2);
  const always = harness({ fail: (path) => path === RERANK_PATH ? new Response('', { status: 500 }) : undefined });
  assertEquals(await run(['--save-baseline'], always.deps, TWO, NONE), 2);
  assertEquals(always.paths(RERANK_PATH).length, 2);
  assertEquals(always.written(), []);
  assertStringIncludes(always.output.join('\n'), 'beta (es): rerank: http_error 500');
});

Deno.test('run — a lost complete@6 exits 1', async () => {
  const options = { hybrid: () => [BETA, OTHER], rows18: () => [BETA, ...filler] };
  const first = harness(options);
  assertEquals(await run(['--save-baseline'], first.deps, TWO, FACTS), 0);
  const lost = harness({ ...options, order: betaLast });
  lost.files.set(BASELINE, first.files.get(BASELINE)!);
  assertEquals(await run([], lost.deps, TWO, FACTS), 1);
  assertStringIncludes(lost.output.join('\n'), 'reranked complete@6 lost: both (es)');
});

Deno.test('run — a baseline from before re-ranking compares hybrid ranks and skips the complete part', async () => {
  const old = JSON.stringify({ cases: [{ name: 'beta', lang: 'es', ranks: { vector: 1, keywords: 1, hybrid: 1 } }] });
  const same = harness();
  same.files.set(BASELINE, old);
  assertEquals(await run([], same.deps, TWO, FACTS), 0);
  const lost = harness({ rows18: (lang) => lang === 'es' ? [OTHER] : [ALPHA] });
  lost.files.set(BASELINE, old);
  assertEquals(await run([], lost.deps, TWO, NONE), 1);
  assertStringIncludes(lost.output.join('\n'), 'reranked hit@6 lost: beta (es)');
});
