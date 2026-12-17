import { buildProfileMetricsSnapshot } from '../../scripts/profile-metrics.mjs';

export const PROFILE_METRICS_SOURCE = 'profile-metrics.json';

export const PROFILE_METRIC_LABELS = {
  en: {
    'cronix.tests_passed': 'Cronix unit and repository tests passed',
    'portfolio.rag_smoke_cases_passed': 'Portfolio RAG smoke cases passed (offline)',
  },
  es: {
    'cronix.tests_passed': 'Pruebas unitarias y de repositorio aprobadas de Cronix',
    'portfolio.rag_smoke_cases_passed': 'Casos aprobados de la prueba básica del RAG (sin conexión)',
  },
};

export function readProfileMetricsSnapshot(input) {
  if (input?.version !== 'v1' || !Array.isArray(input.metrics)) {
    throw new TypeError('Invalid profile metrics artifact');
  }
  if (input.metrics.length === 0 && input.publishedAt === null) {
    return { version: 'v1', publishedAt: null, metrics: [] };
  }
  if (input.metrics.length !== 2) throw new TypeError('Expected a complete pilot snapshot');

  const snapshot = buildProfileMetricsSnapshot({
    publishedAt: input.publishedAt, observations: [], previous: input,
  });
  const statuses = new Map(input.metrics.map(({ key, status }) => [key, status]));
  return { ...snapshot, metrics: snapshot.metrics.map(metric => ({
    ...metric, status: statuses.get(metric.key),
  })) };
}
