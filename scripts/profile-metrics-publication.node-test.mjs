import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import { readProfileMetricsSnapshot } from '../assets/js/profile-metrics-data.mjs';
import { profileMetricsDocuments } from './profile-metrics-content.mjs';
import { planProfileMetricsPublication } from './profile-metrics-publication.mjs';

const baseline = JSON.parse(readFileSync(new URL('../tests/fixtures/profile-metrics-consumers.json', import.meta.url)));
const empty = { version: 'v1', publishedAt: null, metrics: [] };
const candidate = {
  ...baseline,
  publishedAt: '2026-01-19T00:00:00.000Z',
  metrics: [
    { ...baseline.metrics[0], measuredAt: '2026-01-17T10:11:00.000Z', evidenceId: 'gha-100-201' },
    { ...baseline.metrics[1], status: 'verified' },
  ],
};
const plan = (snapshot = candidate, current = baseline, embeddings) =>
  planProfileMetricsPublication({ candidate: snapshot, baseline: current, embeddings });
const hash = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');

test('plans canonical web and bilingual RAG artifacts without implying publication or hosted proof', () => {
  const raw = { ...candidate, extra: true, metrics: [...candidate.metrics].reverse() };
  const result = plan(raw);
  assert.deepEqual(result.publicSnapshot, candidate);
  assert.equal(result.candidatePublishedAt, candidate.publishedAt);
  assert.equal(result.webPublishedAt, null);
  assert.equal(result.baselineSha256, hash(readProfileMetricsSnapshot(baseline)));
  assert.equal(plan(candidate, { ...baseline, metrics: [...baseline.metrics].reverse() }).baselineSha256, result.baselineSha256);
  assert.deepEqual(result.chunks, ['en', 'es'].flatMap(lang => profileMetricsDocuments(candidate, lang))
    .map(chunk => ({ ...chunk, chunkSha256: hash([chunk.source, chunk.lang, chunk.content]) })));
  assert.equal(new Set(result.chunks.map(chunk => chunk.chunkSha256)).size, 4);
  assert.equal(result.state, 'dry-run-awaiting-embeddings');
  assert.equal(result.rpcPayload, null);
  assert.equal(result.hostedBaselineVerified, false);
  assert.equal(result.hostedBackupVerified, false);
  assert.equal(result.rollback, 'hosted-backup-preflight-required');
  assert.equal(plan(candidate, empty).rollback, 'blocked-until-authorized-source-specific-recovery');
});

test('rejects invalid, repeated, older, and conflicting observations and requires actual advancement', () => {
  const withCronix = fields => ({ ...candidate, metrics: [{ ...candidate.metrics[0], ...fields }, candidate.metrics[1]] });
  for (const invalid of [
    empty,
    { ...candidate, publishedAt: baseline.publishedAt },
    { ...candidate, metrics: [{ ...baseline.metrics[0] }, candidate.metrics[1]] },
    { ...candidate, metrics: [candidate.metrics[0], candidate.metrics[0]] },
    withCronix({ status: 'stale' }),
    withCronix({ value: -1 }),
    withCronix({ measuredAt: '2026-01-13T10:11:00.000Z' }),
    withCronix({ measuredAt: baseline.metrics[0].measuredAt }),
    withCronix({ evidenceId: baseline.metrics[0].evidenceId }),
  ]) assert.throws(() => plan(invalid), TypeError);
  assert.throws(() => plan(candidate, { ...baseline, metrics: [baseline.metrics[0]] }), TypeError);
});

test('binds usable float32 vectors to exact chunk hashes and orders the RPC payload canonically', () => {
  const { chunks } = plan();
  const vector = value => Array(384).fill(value);
  const embeddings = chunks.map(({ chunkSha256 }, index) => ({
    chunkSha256, embedding: vector(index + 0.1),
  })).reverse();
  const result = plan(candidate, baseline, { embeddings });
  assert.equal(result.state, 'dry-run-payload-planned');
  assert.equal(result.embeddingOriginVerified, false);
  assert.deepEqual(result.rpcPayload, { chunks: chunks.map(({ source, lang, content }, index) => ({
    source, lang, content, embedding: vector(Math.fround(index + 0.1)),
  })) });
  const replaceFirst = fields => [{ ...embeddings[0], ...fields }, ...embeddings.slice(1)];
  for (const invalid of [
    null,
    { embeddings, extra: true },
    { embeddings: embeddings.slice(1) },
    { embeddings: replaceFirst({ chunkSha256: '0'.repeat(64) }) },
    { embeddings: replaceFirst({ chunkSha256: embeddings[1].chunkSha256 }) },
    { embeddings: replaceFirst({ extra: true }) },
    ...[vector(0), vector(1e-50), vector(1e39), vector(Infinity), vector('1'), [1]]
      .map(embedding => ({ embeddings: replaceFirst({ embedding }) })),
  ]) assert.throws(() => plan(candidate, baseline, invalid), TypeError);
  const edited = { ...candidate, metrics: [{ ...candidate.metrics[0], value: 99 }, candidate.metrics[1]] };
  assert.throws(() => plan(edited, baseline, { embeddings }), TypeError);
});

test('CLI emits a JSON plan or a generic failure with no stdout, and offers help without inputs', () => {
  const script = fileURLToPath(new URL('./profile-metrics-publication.mjs', import.meta.url));
  const run = (...args) => {
    const result = spawnSync(process.execPath, [script, ...args], { encoding: 'utf8' });
    assert.ifError(result.error);
    return result;
  };
  const temp = mkdtempSync(join(tmpdir(), 'profile-metrics-publication-'));
  try {
    const candidatePath = join(temp, 'candidate.json');
    const baselinePath = join(temp, 'baseline.json');
    writeFileSync(candidatePath, JSON.stringify(candidate));
    writeFileSync(baselinePath, JSON.stringify(baseline));
    const good = run(candidatePath, baselinePath);
    assert.equal(good.status, 0);
    assert.equal(good.stderr, '');
    assert.deepEqual(JSON.parse(good.stdout), plan());
    const help = run('--help');
    assert.equal(help.status, 0);
    assert.equal(help.stderr, '');
    assert.match(help.stdout, /metrics:publish:dry-run/);
    for (const args of [[], [candidatePath, baselinePath, '--apply'], ['private-missing.json', baselinePath]]) {
      const bad = run(...args);
      assert.equal(bad.status, 1);
      assert.equal(bad.stdout, '');
      assert.equal(bad.stderr, 'Could not plan local profile metrics publication.\n');
    }
    assert.equal(readFileSync(candidatePath, 'utf8'), JSON.stringify(candidate));
    assert.equal(readFileSync(baselinePath, 'utf8'), JSON.stringify(baseline));
  } finally {
    rmSync(temp, { recursive: true });
  }
});
