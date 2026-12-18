import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';

import { readProfileMetricsSnapshot } from '../assets/js/profile-metrics-data.mjs';

const readJson = path => JSON.parse(readFileSync(new URL(path, import.meta.url), 'utf8'));
const input = readJson('../tests/fixtures/profile-metrics-consumers.json');
const empty = { version: 'v1', publishedAt: null, metrics: [] };

test('keeps dates and statuses without transferring undeclared artifact fields', () => {
  const withExtra = { ...input, raw: 'ignored', metrics: input.metrics.map(metric => ({
    ...metric, privateLink: 'ignored',
  })) };
  assert.deepEqual(readProfileMetricsSnapshot(withExtra), input);
});

test('admits the empty unpublished artifact without inventing a publication date', () => {
  assert.deepEqual(readProfileMetricsSnapshot(empty), empty);
});

test('keeps the committed public artifact canonical and readable', () => {
  const publicSnapshot = readJson('../profile-metrics.json');
  assert.deepEqual(readProfileMetricsSnapshot(publicSnapshot), publicSnapshot);
});

test('rejects malformed, partial, duplicated or undated published artifacts', () => {
  for (const candidate of [
    { ...input, version: 'v2' },
    { ...input, metrics: input.metrics.slice(0, 1) },
    { ...input, metrics: [input.metrics[0], input.metrics[0]] },
    { ...input, publishedAt: null },
    { ...input, metrics: [{ ...input.metrics[0], status: 'untrusted' }, input.metrics[1]] },
    { ...empty, version: 'v2' },
    { ...empty, publishedAt: input.publishedAt },
  ]) assert.throws(() => readProfileMetricsSnapshot(candidate), TypeError);
});
