import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';

import { readProfileMetricsSnapshot } from '../assets/js/profile-metrics-data.mjs';
import { profileMetricsDocuments } from './profile-metrics-content.mjs';

const usage = 'Usage: npm run --silent metrics:publish:dry-run -- <candidate-json> <current-public-snapshot-json> [<embeddings-json>]';

function hashJson(value) {
  return createHash('sha256').update(JSON.stringify(value), 'utf8').digest('hex');
}

function checkAdvancement(candidate, baseline) {
  if (baseline.metrics.length === 0) return;
  if (Date.parse(candidate.publishedAt) <= Date.parse(baseline.publishedAt)) {
    throw new TypeError('Candidate publication timestamp must be newer');
  }

  const previousByKey = new Map(baseline.metrics.map(metric => [metric.key, metric]));
  let advanced = false;
  for (const { status: _status, ...observation } of candidate.metrics) {
    const { status: _previousStatus, ...previous } = previousByKey.get(observation.key);
    const time = Date.parse(observation.measuredAt);
    const previousTime = Date.parse(previous.measuredAt);
    if (time === previousTime && JSON.stringify(observation) === JSON.stringify(previous)) continue;
    if (time <= previousTime || observation.evidenceId === previous.evidenceId) {
      throw new TypeError('Expected new evidence or an unchanged observation');
    }
    advanced = true;
  }
  if (!advanced) throw new TypeError('Expected at least one advancing observation');
}

function hasExactKeys(input, keys) {
  return input !== null && typeof input === 'object' && !Array.isArray(input) &&
    Object.keys(input).length === keys.length && keys.every(key => Object.hasOwn(input, key));
}

function readVector(input) {
  if (!Array.isArray(input) || input.length !== 384) {
    throw new TypeError('Expected a 384-dimensional embedding');
  }
  const embedding = Array.from(input, value => {
    const float32 = typeof value === 'number' ? Math.fround(value) : NaN;
    if (!Number.isFinite(float32)) throw new TypeError('Expected a finite float32 embedding');
    return float32;
  });
  if (!embedding.some(value => value !== 0)) throw new TypeError('Expected a nonzero embedding');
  return embedding;
}

function buildRpcPayload(chunks, input) {
  if (!hasExactKeys(input, ['embeddings']) || !Array.isArray(input.embeddings) ||
      input.embeddings.length !== chunks.length) {
    throw new TypeError('Expected one embedding per publication chunk');
  }

  const unbound = new Set(chunks.map(chunk => chunk.chunkSha256));
  const vectors = new Map();
  for (const entry of input.embeddings) {
    if (!hasExactKeys(entry, ['chunkSha256', 'embedding']) || !unbound.delete(entry.chunkSha256)) {
      throw new TypeError('Expected a unique canonical chunk hash');
    }
    vectors.set(entry.chunkSha256, readVector(entry.embedding));
  }
  return {
    chunks: chunks.map(({ chunkSha256, ...chunk }) => ({
      ...chunk, embedding: vectors.get(chunkSha256),
    })),
  };
}

export function planProfileMetricsPublication({ candidate, baseline, embeddings }) {
  const publicSnapshot = readProfileMetricsSnapshot(candidate);
  if (publicSnapshot.metrics.length !== 2 || publicSnapshot.metrics.some(metric => metric.status !== 'verified')) {
    throw new TypeError('Expected both verified pilot observations');
  }
  const currentSnapshot = readProfileMetricsSnapshot(baseline);
  checkAdvancement(publicSnapshot, currentSnapshot);

  const chunks = ['en', 'es'].flatMap(lang => profileMetricsDocuments(publicSnapshot, lang))
    .map(chunk => ({ ...chunk, chunkSha256: hashJson([chunk.source, chunk.lang, chunk.content]) }));
  const rpcPayload = embeddings === undefined ? null : buildRpcPayload(chunks, embeddings);

  return {
    state: rpcPayload === null ? 'dry-run-awaiting-embeddings' : 'dry-run-payload-planned',
    candidatePublishedAt: publicSnapshot.publishedAt,
    webPublishedAt: null,
    publicSnapshot,
    baselineSource: 'supplied-local-snapshot',
    baselineSha256: hashJson(currentSnapshot),
    hostedBaselineVerified: false,
    hostedBackupVerified: false,
    rollback: currentSnapshot.metrics.length === 0
      ? 'blocked-until-authorized-source-specific-recovery'
      : 'hosted-backup-preflight-required',
    chunks,
    embeddingOriginVerified: false,
    rpcPayload,
  };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const paths = process.argv.slice(2);
  if (paths.length === 1 && paths[0] === '--help') {
    console.log(usage);
  } else {
    try {
      if (paths.length < 2 || paths.length > 3 || paths.some(path => path.startsWith('-'))) {
        throw new TypeError('Expected snapshot paths and an optional embeddings path');
      }
      const [candidate, baseline, embeddings] = paths.map(path => JSON.parse(readFileSync(path, 'utf8')));
      console.log(JSON.stringify(planProfileMetricsPublication({ candidate, baseline, embeddings })));
    } catch {
      console.error('Could not plan local profile metrics publication.');
      process.exitCode = 1;
    }
  }
}
