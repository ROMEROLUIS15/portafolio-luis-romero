import assert from 'node:assert/strict';
import { test } from 'node:test';
import { buildProfileMetricsSnapshot } from './profile-metrics.mjs';

const publishedAt = '2026-12-17T12:00:00.000Z';
const cronix = Object.freeze({
  key: 'cronix.tests_passed', value: 42, environment: 'ci',
  measuredAt: '2026-12-17T11:00:00.000Z', revision: 'a'.repeat(40), evidenceId: 'run-42',
});
const smoke = Object.freeze({
  ...cronix, key: 'portfolio.rag_smoke_cases_passed', value: 0,
  environment: 'local-offline', evidenceId: 'smoke-1',
});
const build = (observations, options = {}) =>
  buildProfileMetricsSnapshot({ publishedAt, observations, ...options });

test('publishes only approved counts and fixed sample context', () => {
  assert.deepEqual(build([{ ...smoke, rawReport: 'https://example.invalid/private' }, cronix]), {
    version: 'v1',
    publishedAt,
    metrics: [
      { ...cronix, unit: 'tests', sample: 'cronix-ci-test-suite', status: 'verified' },
      { ...smoke, unit: 'cases', sample: 'portfolio-local-rag-smoke-suite', status: 'verified' },
    ],
  });
});

test('preserves omitted evidence as stale without inventing missing metrics', () => {
  const previous = build([cronix]);
  const next = build([], { previous, publishedAt: '2026-12-18T12:00:00.000Z' });
  assert.deepEqual(next.metrics, [{ ...previous.metrics[0], status: 'stale' }]);
  assert.equal(previous.metrics[0].status, 'verified');
  assert.deepEqual(build([]).metrics, []);
  const newer = { ...cronix, value: 43, measuredAt: '2026-12-18T11:00:00.000Z' };
  const refreshed = build([newer], { previous: next, publishedAt: next.publishedAt });
  assert.deepEqual(refreshed.metrics, [{ ...previous.metrics[0], ...newer }]);
});

test('rejects malformed, mislabelled, duplicate or non-canonical new evidence', () => {
  for (const invalid of [
    null, { ...cronix, key: 'unknown' }, { ...cronix, key: 'constructor' },
    { ...smoke, environment: 'production' },
    ...[-1, 1.5, Infinity, 2 ** 53, '42'].map((value) => ({ ...cronix, value })),
    { ...cronix, revision: 'a'.repeat(7) }, { ...cronix, revision: 'A'.repeat(40) },
    ...['https://example.invalid', '../report', 'token\n', 'a'.repeat(65)]
      .map((evidenceId) => ({ ...cronix, evidenceId })),
    ...['2026-12-17T11:00:00Z', '2026-11-31T11:00:00.000Z', '2026-12-17T12:01:00.000Z']
      .map((measuredAt) => ({ ...cronix, measuredAt })),
  ]) {
    assert.throws(() => build([invalid]), TypeError);
  }
  assert.throws(() => build([cronix, cronix]), /duplicate/i);
  assert.throws(() => build(null), TypeError);
  assert.throws(() => build([], { publishedAt: '2026-12-17T12:00:00Z' }), TypeError);
});

test('rejects regressing publication and evidence that is not newer', () => {
  const previous = build([cronix]);
  for (const measuredAt of ['2026-12-17T10:59:00.000Z', cronix.measuredAt]) {
    assert.throws(() => build([{ ...cronix, value: 1, measuredAt }], { previous }), /newer/);
  }
  assert.throws(() => build([], { previous, publishedAt: cronix.measuredAt }), /publication/);
  assert.equal(previous.metrics[0].value, 42);
});

test('validates prior snapshots independently and projects retained evidence again', () => {
  const previous = build([cronix]);
  const [metric] = previous.metrics;
  for (const invalid of [
    null, {}, { ...previous, version: 'v0' }, { ...previous, metrics: [metric, metric] },
    ...[
      { key: 'unknown' }, { value: -1 }, { sample: 'other' }, { unit: 'cases' },
      { status: 'failed' }, { measuredAt: '2026-12-17T12:01:00.000Z' },
    ].map((patch) => ({ ...previous, metrics: [{ ...metric, ...patch }] })),
  ]) {
    assert.throws(() => build([smoke], { previous: invalid }), TypeError);
  }
  assert.deepEqual(build([], {
    previous: { ...previous, rawReport: 'private', metrics: [{ ...metric, rawReport: 'private' }] },
  }).metrics, [{ ...metric, status: 'stale' }]);
});
