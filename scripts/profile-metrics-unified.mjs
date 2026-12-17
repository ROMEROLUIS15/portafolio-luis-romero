import { readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';

import { buildProfileMetricsSnapshot } from './profile-metrics.mjs';

function readSourceMetric(snapshot, expectedKey, publishedAt) {
  if (!Array.isArray(snapshot?.metrics) || snapshot.metrics.length !== 1) {
    throw new TypeError('Expected exactly one metric in the source snapshot');
  }
  const [metric] = snapshot.metrics;
  if (metric?.key !== expectedKey || metric.status !== 'verified') {
    throw new TypeError('Expected the verified metric for this source');
  }

  // The previous-snapshot path checks the native envelope and fixed metric context.
  return buildProfileMetricsSnapshot({
    previous: snapshot,
    publishedAt,
    observations: [],
  }).metrics[0];
}

export function buildUnifiedProfileMetricsSnapshot({ ragSnapshot, cronixSnapshot, publishedAt }) {
  return buildProfileMetricsSnapshot({
    publishedAt,
    observations: [
      readSourceMetric(ragSnapshot, 'portfolio.rag_smoke_cases_passed', publishedAt),
      readSourceMetric(cronixSnapshot, 'cronix.tests_passed', publishedAt),
    ],
  });
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    const paths = process.argv.slice(2);
    if (paths.length !== 2) throw new TypeError('Expected two snapshot paths');
    const [ragSnapshot, cronixSnapshot] = paths.map(path => JSON.parse(readFileSync(path, 'utf8')));
    const snapshot = buildUnifiedProfileMetricsSnapshot({
      ragSnapshot,
      cronixSnapshot,
      publishedAt: new Date().toISOString(),
    });
    console.log(JSON.stringify(snapshot));
  } catch {
    console.error('Could not assemble local profile metrics.');
    process.exitCode = 1;
  }
}
