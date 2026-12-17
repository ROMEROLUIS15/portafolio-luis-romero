import { PROFILE_METRIC_LABELS, PROFILE_METRICS_SOURCE, readProfileMetricsSnapshot } from '../assets/js/profile-metrics-data.mjs';

/** @param {unknown} snapshot @param {string} lang */
export function profileMetricsDocuments(snapshot, lang) {
  if (lang !== 'en' && lang !== 'es') throw new TypeError('Unsupported profile metrics language');
  const { metrics } = readProfileMetricsSnapshot(snapshot);

  return metrics.map(metric => {
    const label = PROFILE_METRIC_LABELS[lang][metric.key];
    const stale = metric.status === 'stale';
    const context = lang === 'en'
      ? `Environment: ${metric.environment}; status: ${stale ? 'stale (last verified measurement)' : 'verified'}; measured at (UTC): ${metric.measuredAt}; revision: ${metric.revision}; evidence: ${metric.evidenceId}.`
      : `Entorno: ${metric.environment}; estado: ${stale ? 'desactualizado (última medición verificada)' : 'verificado'}; fecha de medición (UTC): ${metric.measuredAt}; revisión: ${metric.revision}; evidencia: ${metric.evidenceId}.`;

    return { source: PROFILE_METRICS_SOURCE, lang, content: `${label}: ${metric.value}. ${context}` };
  });
}
