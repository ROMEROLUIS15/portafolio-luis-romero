import { assert, assertEquals, assertStringIncludes } from 'https://deno.land/std@0.224.0/assert/mod.ts';
import type { Report } from './eval-retrieval.ts';
import { guardedLoad, type LoadDeps, type StoredRow } from './load-source.ts';

const VECTOR = Array<number>(384).fill(1);
const row = (content: string, source = 'profile-chat') => ({ content, metadata: { source, lang: 'es' } });
const stored = (content: string, source = 'profile-chat'): StoredRow => ({ ...row(content, source), embedding: VECTOR });

const figures = (hit: number) => ({ cases: 1, hit1: hit, hit3: hit, hit6: hit, mrr6: hit });
/** The re-ranked rank of one case and whether one multi-fact case is complete. */
function report(rank: number | null, complete = true): Report {
  return {
    date: '2026-12-29T00:00:00.000Z', chunks: 3,
    cases: [{ name: 'alpha', lang: 'es', ranks: { reranked: rank } }],
    completeCases: [{ name: 'both', lang: 'es', missing: { reranked: complete ? [] : ['/x/'] } }],
    metrics: { reranked: { all: figures(rank === null ? 0 : 1) } },
    complete: { reranked: { all: { cases: 1, complete6: complete ? 1 : 0, coverage6: 1 } } },
  } as unknown as Report;
}

interface Options {
  /** One entry per measurement: a report, or an error to throw. */
  measures?: (Report | Error)[];
  embed?: (text: string) => Promise<number[]>;
  replace?: (source: string, rows: StoredRow[]) => Promise<void>;
  cacheError?: string;
}

function harness(options: Options = {}) {
  const documents = new Map<string, StoredRow[]>([['profile-chat', [stored('old es'), stored('old en')]]]);
  const backups = new Map<string, string>();
  const events: string[] = [];
  const output: string[] = [];
  const records: unknown[] = [];
  const measures = [...options.measures ?? [report(1), report(1)]];
  const deps: LoadDeps = {
    embed: options.embed ?? ((text) => { events.push(`embed ${text}`); return Promise.resolve(VECTOR); }),
    read: (source) => Promise.resolve(documents.get(source) ?? []),
    isEmpty: () => Promise.resolve([...documents.values()].every((rows) => !rows.length)),
    replace: async (source, rows) => {
      events.push(`replace ${source} ${rows.map((r) => r.content).join(',')}`);
      await options.replace?.(source, rows);
      documents.set(source, rows);
    },
    writeBackup: (path, text) => { events.push('backup'); backups.set(path, text); return Promise.resolve(); },
    measure: () => {
      events.push('measure');
      const next = measures.shift() ?? new Error('unexpected measurement');
      return next instanceof Error ? Promise.reject(next) : Promise.resolve(next);
    },
    record: (source, evaluation) => { records.push([source, evaluation]); return Promise.resolve('0123456789ab'); },
    clearCache: (source) => { events.push(`clear ${source}`); return Promise.resolve(options.cacheError ?? null); },
    now: () => Date.parse('2026-12-29T10:20:30Z'),
    log: (line) => { output.push(line); },
  };
  const load = { source: 'profile-chat', rows: [row('new es'), row('new en')] };
  const contents = () => documents.get('profile-chat')!.map((r) => r.content);
  return { deps, load, documents, backups, events, records, output, contents, text: () => output.join('\n') };
}

Deno.test('load — embeds everything, backs up, measures, replaces, measures again and records', async () => {
  const h = harness();
  assertEquals(await guardedLoad([h.load], h.deps), 0);
  assertEquals(h.events, ['embed new es', 'embed new en', 'backup', 'measure',
    'replace profile-chat new es,new en', 'measure', 'clear profile-chat']);
  const [[path, text]] = [...h.backups];
  assertEquals(path, 'evals/reports/backups/profile-chat-2026-12-29T10-20-30.json');
  assertEquals(JSON.parse(text).map((r: StoredRow) => r.content), ['old es', 'old en']);
  assertEquals(h.records.length, 1);
  const [source, evaluation] = h.records[0] as [string, Record<string, unknown>];
  assertEquals([source, evaluation.hit6, evaluation.complete6], ['profile-chat', 1, 1]);
  // Every question keeps its own result, not only the averages.
  assertEquals(evaluation.cases, [{ name: 'alpha', lang: 'es', rank: 1 }]);
  assertEquals(evaluation.completeCases, [{ name: 'both', lang: 'es', missing: [] }]);
  assertStringIncludes(h.text(), 'hit@6');
  assertStringIncludes(h.text(), '0123456789ab');
});

for (const [what, after] of [['hit@6', report(null)], ['complete@6', report(1, false)]] as const) {
  Deno.test(`load — a lost ${what} restores exactly the old rows and records what was lost`, async () => {
    const h = harness({ measures: [report(1), after] });
    const before = structuredClone(h.documents.get('profile-chat'));
    assertEquals(await guardedLoad([h.load], h.deps), 1);
    assertEquals(h.documents.get('profile-chat'), before);
    assertEquals(h.events.slice(-2), ['replace profile-chat old es,old en', 'clear profile-chat']);
    assertEquals(h.records.length, 1);
    const [source, row] = h.records[0] as [string, Record<string, unknown>];
    assertEquals([source, row.restored, row.lost], ['profile-chat', true,
      [{ metric: what, name: what === 'hit@6' ? 'alpha (es)' : 'both (es)' }]]);
    assertEquals([row.cases, row.completeCases], [
      [{ name: 'alpha', lang: 'es', rank: what === 'hit@6' ? null : 1 }],
      [{ name: 'both', lang: 'es', missing: what === 'hit@6' ? [] : ['/x/'] }],
    ]);
    assertStringIncludes(h.text(), `lost ${what}`);
  });
}

Deno.test('load — a case already lost before the load is not a loss', async () => {
  const h = harness({ measures: [report(null, false), report(null, false)] });
  assertEquals(await guardedLoad([h.load], h.deps), 0);
  assertEquals(h.contents(), ['new es', 'new en']);
});

Deno.test('load — the second measurement is retried once, then the old rows come back', async () => {
  const once = harness({ measures: [report(1), new Error('rerank: timeout'), report(1)] });
  assertEquals(await guardedLoad([once.load], once.deps), 0);
  assertEquals(once.contents(), ['new es', 'new en']);

  const twice = harness({ measures: [report(1), new Error('rerank: timeout'), new Error('rerank: timeout')] });
  assertEquals(await guardedLoad([twice.load], twice.deps), 1);
  assertEquals(twice.contents(), ['old es', 'old en']);
  assertStringIncludes(twice.text(), 'rerank: timeout');
});

Deno.test('load — a failed embedding changes nothing', async () => {
  let calls = 0;
  const h = harness({ embed: () => ++calls === 2 ? Promise.reject(new Error('embed HTTP 546')) : Promise.resolve(VECTOR) });
  assertEquals(await guardedLoad([h.load], h.deps), 2);
  assertEquals([h.events, h.records], [[], []]);
  assertStringIncludes(h.text(), 'embed HTTP 546');
  const short = harness({ embed: () => Promise.resolve([1]) });
  assertEquals(await guardedLoad([short.load], short.deps), 2);
  assertEquals(short.events, []);
});

Deno.test('load — texts are embedded one at a time', async () => {
  let active = 0;
  let peak = 0;
  const h = harness({ embed: async () => {
    peak = Math.max(peak, ++active);
    await new Promise((resolve) => setTimeout(resolve, 1));
    active--;
    return VECTOR;
  } });
  await guardedLoad([h.load], h.deps);
  assertEquals(peak, 1);
});

Deno.test('load — without a first measurement nothing is loaded', async () => {
  const h = harness({ measures: [new Error('OPENROUTER_API_KEY is not set')] });
  assertEquals(await guardedLoad([h.load], h.deps), 2);
  assertEquals(h.contents(), ['old es', 'old en']);
  assert(!h.events.some((e) => e.startsWith('replace')));
});

Deno.test('load — an empty store has nothing to compare, so the first load is not measured', async () => {
  const h = harness({ measures: [] });
  h.documents.clear();
  assertEquals(await guardedLoad([h.load], h.deps), 0);
  assertEquals(h.contents(), ['new es', 'new en']);
  assert(!h.events.includes('measure'));
  assertEquals(h.records, [['profile-chat', null]]);
  assertStringIncludes(h.text(), 'no texts yet');
});

Deno.test('load — a failed automatic load leaves a row saying so', async () => {
  const h = harness({ replace: () => Promise.reject(new Error('synthetic write')) });
  const source = 'cronix-stats.json';
  assertEquals(await guardedLoad([{ source, rows: [row('n', source)] }], h.deps, { noEval: true }), 1);
  assertEquals(h.records, [[source, { restored: false, failed: 'synthetic write' }]]);
});

Deno.test('load — a failed restore prints the backup path and exits non-zero', async () => {
  let replaced = 0;
  const h = harness({
    measures: [report(1), report(null)],
    replace: () => ++replaced === 2 ? Promise.reject(new Error('connection lost')) : Promise.resolve(),
  });
  assertEquals(await guardedLoad([h.load], h.deps), 1);
  assertStringIncludes(h.text(), 'RESTORE FAILED');
  assertStringIncludes(h.text(), 'evals/reports/backups/profile-chat-2026-12-29T10-20-30.json');
});

Deno.test('load — two sources are one load: a failed second write restores both', async () => {
  const h = harness({
    replace: (source, rows) => source === 'other' && rows.length ? Promise.reject(new Error('rejected')) : Promise.resolve(),
  });
  const other = { source: 'other', rows: [row('brand new', 'other')] };
  assertEquals(await guardedLoad([h.load, other], h.deps), 1);
  assertEquals(h.contents(), ['old es', 'old en']);
  // A source that did not exist goes back to having no rows.
  assertEquals(h.documents.get('other'), []);
});

Deno.test('load — a source with its own write uses it, and is restored like any other', async () => {
  const h = harness({ measures: [report(1), report(null)] });
  const written: StoredRow[][] = [];
  const own = { ...h.load, write: (rows: StoredRow[]) => { written.push(rows); return Promise.resolve(); } };
  assertEquals(await guardedLoad([own], h.deps), 1);
  assertEquals(written[0].map((r) => [r.content, r.embedding.length]), [['new es', 384], ['new en', 384]]);
  assertEquals(h.events.filter((e) => e.startsWith('replace')), ['replace profile-chat old es,old en']);
});

Deno.test('load — --no-eval is refused for anything but the automated figures', async () => {
  const h = harness();
  assertEquals(await guardedLoad([h.load], h.deps, { noEval: true }), 2);
  assertEquals([h.events, h.records], [[], []]);
  assertStringIncludes(h.text(), '--no-eval');

  for (const source of ['cronix-stats.json', 'profile-metrics.json']) {
    const figure = harness({ measures: [] });
    assertEquals(await guardedLoad([{ source, rows: [row('n', source)] }], figure.deps, { noEval: true }), 0);
    assertEquals(figure.events, ['embed n', `replace ${source} n`, `clear ${source}`]);
    assertEquals(figure.records, [[source, null]]);
  }
});

Deno.test('load — a cache or version failure after the load is reported', async () => {
  const cache = harness({ cacheError: 'denied' });
  assertEquals(await guardedLoad([cache.load], cache.deps), 1);
  assertStringIncludes(cache.text(), 'denied');
  const version = harness();
  version.deps.record = () => Promise.reject(new Error('missing function'));
  assertEquals(await guardedLoad([version.load], version.deps), 1);
  assertStringIncludes(version.text(), 'missing function');
  assertEquals(version.contents(), ['new es', 'new en']);
});

Deno.test('load — a restore that cannot be recorded is still a restore, with its exit code', async () => {
  const h = harness({ measures: [report(1), report(null)] });
  h.deps.record = () => Promise.reject(new Error('missing function'));
  assertEquals(await guardedLoad([h.load], h.deps), 1);
  assertEquals(h.contents(), ['old es', 'old en']);
  assertStringIncludes(h.text(), 'Restored the previous 2 rows');
  assertStringIncludes(h.text(), 'missing function');
  assertStringIncludes(h.text(), 'not kept');
});

Deno.test('load — a restore after a failed write or measurement is recorded, also an incomplete one', async () => {
  const unmeasured = harness({ measures: [report(1), new Error('rerank: timeout'), new Error('rerank: timeout')] });
  await guardedLoad([unmeasured.load], unmeasured.deps);
  assertEquals(unmeasured.records, [['profile-chat', { restored: true, failed: 'rerank: timeout' }]]);

  const broken = harness({ replace: () => Promise.reject(new Error('rejected')) });
  await guardedLoad([broken.load], broken.deps);
  assertEquals(broken.records, [['profile-chat', { restored: false, failed: 'rejected' }]]);
});

Deno.test('load — the incomplete questions are named on screen', async () => {
  const h = harness({ measures: [report(null, false), report(null, false)] });
  await guardedLoad([h.load], h.deps);
  assertStringIncludes(h.text(), 'Not among the first 6: alpha (es)');
  assertStringIncludes(h.text(), 'Missing facts: both (es) /x/');
});
