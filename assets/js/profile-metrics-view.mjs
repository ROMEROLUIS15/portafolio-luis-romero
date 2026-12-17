import {
  PROFILE_METRICS_SOURCE,
  PROFILE_METRIC_LABELS,
  readProfileMetricsSnapshot,
} from './profile-metrics-data.mjs';

const snapshotUrl = new URL(`../../${PROFILE_METRICS_SOURCE}`, import.meta.url);
const copy = {
  en: { date: 'Measured (UTC)', evidence: 'Evidence', stale: 'Stale' },
  es: { date: 'Fecha de medición (UTC)', evidence: 'Evidencia', stale: 'Desactualizada' },
};

function renderMetric(page, metric, language) {
  const labels = copy[language];
  const item = page.createElement('li');
  item.className = 'metric-card';
  item.dataset.metricKey = metric.key;

  const label = page.createElement('strong');
  label.textContent = PROFILE_METRIC_LABELS[language][metric.key];

  const value = page.createElement('data');
  value.className = 'metric-value';
  value.value = String(metric.value);
  value.textContent = new Intl.NumberFormat(language).format(metric.value);

  const details = page.createElement('p');
  details.style.overflowWrap = 'anywhere';
  const time = page.createElement('time');
  time.dateTime = metric.measuredAt;
  time.textContent = metric.measuredAt;
  details.append(`${labels.date}: `, time);

  const source = page.createElement('p');
  source.style.overflowWrap = 'anywhere';
  const evidence = page.createElement('code');
  evidence.textContent = metric.evidenceId;
  evidence.title = metric.revision;
  source.append(`${labels.evidence}: `, evidence);

  item.append(label, value, details, source);
  if (metric.status === 'stale') {
    const status = page.createElement('p');
    status.textContent = labels.stale;
    item.append(status);
  }
  return item;
}

export async function mountProfileMetrics(page = document, fetchSnapshot = globalThis.fetch) {
  const region = page.querySelector('[data-profile-metrics]');
  const list = region?.querySelector('[data-profile-metrics-items]');
  if (!list) return;

  region.hidden = true;
  list.replaceChildren();
  try {
    const response = await fetchSnapshot(snapshotUrl);
    if (!response.ok) return;
    const { metrics } = readProfileMetricsSnapshot(await response.json());
    if (metrics.length === 0) return;

    const language = page.documentElement.lang === 'es' ? 'es' : 'en';
    list.replaceChildren(...metrics.map(metric => renderMetric(page, metric, language)));
    region.hidden = false;
  } catch {
    // Missing or invalid evidence must not show a number or a replacement date.
  }
}

if (typeof document !== 'undefined') void mountProfileMetrics();
