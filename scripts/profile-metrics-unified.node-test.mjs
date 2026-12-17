import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import { buildProfileMetricsSnapshot } from './profile-metrics.mjs';
import { buildUnifiedProfileMetricsSnapshot } from './profile-metrics-unified.mjs';

const ragPublishedAt = '2026-01-01T02:00:00.000Z';
const cronixPublishedAt = '2026-01-01T03:00:00.000Z';
const publishedAt = '2026-01-01T04:00:00.000Z';
const privateText = 'synthetic-private-input';

function inputs() {
  return {
    publishedAt,
    ragSnapshot: buildProfileMetricsSnapshot({
      publishedAt: ragPublishedAt,
      observations: [{
        key: 'portfolio.rag_smoke_cases_passed',
        value: 2,
        environment: 'local-offline',
        measuredAt: '2026-01-01T01:00:00.000Z',
        revision: 'a'.repeat(40),
        evidenceId: 'synthetic-rag',
      }],
    }),
    cronixSnapshot: buildProfileMetricsSnapshot({
      publishedAt: cronixPublishedAt,
      observations: [{
        key: 'cronix.tests_passed',
        value: 5,
        environment: 'ci',
        measuredAt: '2026-01-01T02:00:00.000Z',
        revision: 'b'.repeat(40),
        evidenceId: 'synthetic-cronix',
      }],
    }),
  };
}

test('assembles the complete candidate in builder order with original measurements', () => {
  const input = inputs();
  const expected = {
    version: 'v1',
    publishedAt,
    metrics: [input.cronixSnapshot.metrics[0], input.ragSnapshot.metrics[0]].map(metric => ({ ...metric })),
  };
  input.ragSnapshot.rawReport = privateText;
  input.cronixSnapshot.metrics[0].rawLog = privateText;
  const original = structuredClone(input);

  assert.deepEqual(buildUnifiedProfileMetricsSnapshot(input), expected);
  assert.deepEqual(input, original);
});

test('rejects missing, misordered, malformed, mixed or repeated source snapshots', () => {
  const invalid = [
    input => { delete input.ragSnapshot; },
    input => { delete input.cronixSnapshot; },
    input => { input.ragSnapshot = 'v1'; },
    input => { input.ragSnapshot.version = 'v2'; },
    input => { input.ragSnapshot.metrics = null; },
    input => { input.ragSnapshot.metrics = [null]; },
    input => { input.cronixSnapshot.metrics = []; },
    input => { input.ragSnapshot.metrics.push(input.ragSnapshot.metrics[0]); },
    input => { input.ragSnapshot.metrics.push(input.cronixSnapshot.metrics[0]); },
    input => { [input.ragSnapshot, input.cronixSnapshot] = [input.cronixSnapshot, input.ragSnapshot]; },
  ];
  for (const corrupt of invalid) {
    const input = inputs();
    corrupt(input);
    assert.throws(() => buildUnifiedProfileMetricsSnapshot(input), TypeError, corrupt.toString());
  }
});

test('rejects observations that are not verified or fail the native evidence rules', () => {
  const invalid = {
    status: ['stale', undefined],
    unit: ['cases', undefined],
    sample: ['unscoped', undefined],
    environment: ['local-offline'],
    value: [-1, 1.5, '5'],
    revision: ['abc', undefined],
    evidenceId: ['not a safe reference', undefined],
    measuredAt: ['2026-01-01T03:30:00.000Z', '2026-01-01T02:00:00Z', undefined],
  };
  for (const [field, values] of Object.entries(invalid)) {
    for (const value of values) {
      const input = inputs();
      input.cronixSnapshot.metrics[0][field] = value;
      assert.throws(() => buildUnifiedProfileMetricsSnapshot(input), TypeError, `${field}=${value}`);
    }
  }
});

test('requires canonical source publications no later than assembly', () => {
  for (const invalid of [undefined, '2026-01-01T02:00:00Z', '2026-01-01T04:00:00.001Z']) {
    const input = inputs();
    input.ragSnapshot.publishedAt = invalid;
    assert.throws(() => buildUnifiedProfileMetricsSnapshot(input), TypeError);
  }
  assert.throws(() => buildUnifiedProfileMetricsSnapshot({ ...inputs(), publishedAt: '' }), TypeError);
  assert.equal(
    buildUnifiedProfileMetricsSnapshot({ ...inputs(), publishedAt: cronixPublishedAt }).publishedAt,
    cronixPublishedAt,
  );
});

test('CLI emits only a complete JSON candidate or exits with a generic error and no stdout', () => {
  const temp = mkdtempSync(join(tmpdir(), 'profile-metrics-unified-test-'));
  try {
    const { ragSnapshot, cronixSnapshot } = inputs();
    const ragPath = join(temp, 'rag.json');
    const cronixPath = join(temp, 'cronix.json');
    const badPath = join(temp, `${privateText}.json`);
    writeFileSync(ragPath, JSON.stringify(ragSnapshot));
    writeFileSync(cronixPath, JSON.stringify(cronixSnapshot));
    writeFileSync(badPath, privateText);

    const run = (...paths) => spawnSync('npm', [
      'run', '--silent', 'metrics:unify:local', '--', ...paths,
    ], { cwd: new URL('../', import.meta.url), encoding: 'utf8' });
    const good = run(ragPath, cronixPath);
    assert.ifError(good.error);
    assert.equal(good.status, 0);
    assert.equal(good.stderr, '');
    const result = JSON.parse(good.stdout);
    assert.equal(new Date(result.publishedAt).toISOString(), result.publishedAt);
    assert.deepEqual(result, {
      version: 'v1',
      publishedAt: result.publishedAt,
      metrics: [cronixSnapshot.metrics[0], ragSnapshot.metrics[0]],
    });

    for (const paths of [[ragPath], [ragPath, badPath], [ragPath, `${badPath}.missing`],
      [cronixPath, ragPath], [ragPath, cronixPath, badPath]]) {
      const bad = run(...paths);
      assert.ifError(bad.error);
      assert.equal(bad.status, 1);
      assert.equal(bad.stdout, '');
      assert.equal(bad.stderr, 'Could not assemble local profile metrics.\n');
    }
  } finally {
    rmSync(temp, { recursive: true, force: true });
  }
});
