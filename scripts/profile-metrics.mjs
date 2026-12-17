const metricDefinitions = new Map([
  ['cronix.tests_passed', { environment: 'ci', unit: 'tests', sample: 'cronix-ci-test-suite' }],
  ['portfolio.rag_smoke_cases_passed', {
    environment: 'local-offline', unit: 'cases', sample: 'portfolio-local-rag-smoke-suite',
  }],
]);

function timestamp(value) {
  const time = typeof value === 'string' ? Date.parse(value) : NaN;
  if (!Number.isFinite(time) || new Date(time).toISOString() !== value) {
    throw new TypeError('Expected a canonical UTC timestamp with milliseconds');
  }
  return time;
}

function readMetrics(entries, publicationTime, isPrevious = false) {
  if (!Array.isArray(entries)) throw new TypeError('Expected a list of metric observations');
  const metrics = new Map();

  for (const entry of entries) {
    const { key, value, environment, measuredAt, revision, evidenceId } = entry ?? {};
    const definition = metricDefinitions.get(key);
    if (!definition || environment !== definition.environment ||
        !Number.isSafeInteger(value) || value < 0 ||
        typeof revision !== 'string' || !/^[a-f0-9]{40}$/.test(revision) ||
        typeof evidenceId !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/.test(evidenceId) ||
        timestamp(measuredAt) > publicationTime) {
      throw new TypeError('Invalid pilot metric evidence');
    }
    if (metrics.has(key)) throw new TypeError('Duplicate pilot metric key');
    if (isPrevious && (entry.unit !== definition.unit || entry.sample !== definition.sample ||
        (entry.status !== 'verified' && entry.status !== 'stale'))) {
      throw new TypeError('Invalid previous pilot metric');
    }

    metrics.set(key, {
      key, value, ...definition, measuredAt, revision, evidenceId,
      status: isPrevious ? 'stale' : 'verified',
    });
  }
  return metrics;
}

export function buildProfileMetricsSnapshot({ publishedAt, observations, previous }) {
  const publicationTime = timestamp(publishedAt);
  let retained = new Map();
  if (previous !== undefined) {
    if (previous?.version !== 'v1') throw new TypeError('Invalid previous snapshot version');
    const previousPublicationTime = timestamp(previous.publishedAt);
    if (previousPublicationTime > publicationTime) {
      throw new TypeError('Previous snapshot publication time is later than the new one');
    }
    retained = readMetrics(previous.metrics, previousPublicationTime, true);
  }

  for (const [key, metric] of readMetrics(observations, publicationTime)) {
    const prior = retained.get(key);
    if (prior && timestamp(metric.measuredAt) <= timestamp(prior.measuredAt)) {
      throw new TypeError('Replacement evidence must be newer than the previous observation');
    }
    retained.set(key, metric);
  }

  const metrics = [];
  for (const key of metricDefinitions.keys()) {
    if (retained.has(key)) metrics.push(retained.get(key));
  }
  return { version: 'v1', publishedAt, metrics };
}
