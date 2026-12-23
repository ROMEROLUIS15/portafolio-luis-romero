import { assertEquals, assertRejects } from 'https://deno.land/std@0.224.0/assert/mod.ts';
import { ingestProfileMetrics } from './profile-metrics-ingest.ts';
import { profileMetricsDocuments } from './profile-metrics-content.mjs';

const observation = {
  key: 'cronix.tests_passed',
  value: 2104,
  environment: 'ci',
  unit: 'tests',
  sample: 'cronix-ci-test-suite',
  measuredAt: '2026-12-16T20:52:14.000Z',
  revision: 'a'.repeat(40),
  evidenceId: 'gha-1-2',
  status: 'verified',
};
const smoke = {
  ...observation,
  key: 'portfolio.rag_smoke_cases_passed',
  value: 2,
  environment: 'local-offline',
  unit: 'cases',
  sample: 'portfolio-local-rag-smoke-suite',
};
const snapshot = { version: 'v1', publishedAt: '2026-12-18T03:02:42.073Z', metrics: [observation, smoke] };
const fixture = JSON.stringify(snapshot);
const vector = Array<number>(384).fill(1);
const read = (raw: string) => () => Promise.resolve(raw);

Deno.test('ingestProfileMetrics — replaces both languages in one RPC after embedding', async () => {
  const documents = ['en', 'es'].flatMap((lang) => profileMetricsDocuments(snapshot, lang));
  const embedded: string[] = [];
  let calls = 0;
  await ingestProfileMetrics(
    './profile-metrics.json',
    (content) => {
      embedded.push(content);
      return Promise.resolve(vector);
    },
    (name, args) => {
      calls++;
      assertEquals(embedded, documents.map((document) => document.content));
      assertEquals(name, 'replace_profile_metrics');
      assertEquals(args, { chunks: documents.map((document) => ({ ...document, embedding: vector })) });
      return Promise.resolve({ error: null });
    },
    read(fixture),
  );
  assertEquals(calls, 1);
});

for (const [description, raw, embedding, expected] of [
  ['invalid JSON', '{', vector, 'Failed to parse'],
  ['an invalid snapshot', '{"version":"v0"}', vector, 'Invalid profile metrics'],
  ['an empty snapshot', '{"version":"v1","publishedAt":null,"metrics":[]}', vector, 'No chunks'],
  ['an invalid embedding', fixture, [1], 'Invalid embedding'],
] as const) {
  Deno.test(`ingestProfileMetrics — ${description} leaves the source untouched`, async () => {
    let calls = 0;
    await assertRejects(
      () => ingestProfileMetrics(
        './profile-metrics.json',
        () => Promise.resolve([...embedding]),
        () => {
          calls++;
          return Promise.resolve({ error: null });
        },
        read(raw),
      ),
      Error,
      expected,
    );
    assertEquals(calls, 0);
  });
}

Deno.test('ingestProfileMetrics — propagates an RPC failure', async () => {
  await assertRejects(
    () => ingestProfileMetrics(
      './profile-metrics.json',
      () => Promise.resolve(vector),
      () => Promise.resolve({ error: { message: 'database unavailable' } }),
      read(fixture),
    ),
    Error,
    'database unavailable',
  );
});
