import { readFileSync } from 'node:fs';
import { describe, expect, it, vi } from 'vitest';

const entrypoints = [
  { path: 'index.html', lang: 'en', script: 'assets/js/profile-metrics-view.mjs', stale: 'Stale' },
  { path: 'spanish/index.html', lang: 'es', script: '../assets/js/profile-metrics-view.mjs', stale: 'Desactualizada' },
];

function readPage(path) {
  return new DOMParser().parseFromString(readFileSync(path, 'utf8'), 'text/html');
}

function makeRegion() {
  const region = document.createElement('section');
  region.hidden = true;
  region.append(document.createElement('ul'));
  region.firstElementChild.dataset.profileMetricsItems = '';
  return region;
}

describe('profile metrics view', () => {
  it('mounts the same local module and an initially hidden region on both pages', () => {
    for (const { path, lang, script } of entrypoints) {
      const page = readPage(path);
      expect(page.documentElement.lang).toBe(lang);
      expect(page.querySelector(`script[type="module"][src="${script}"]`)).not.toBeNull();
      expect(page.querySelector('[data-profile-metrics]')).toMatchObject({ hidden: true });
    }
  });

  it('renders the same scoped measurements, evidence and UTC dates in both languages', async () => {
    const { mountProfileMetrics } = await import('./profile-metrics-view.mjs');
    const snapshot = JSON.parse(readFileSync('tests/fixtures/profile-metrics-consumers.json', 'utf8'));
    const urls = [];
    const labels = {};
    for (const { path, lang, stale } of entrypoints) {
      const page = readPage(path);
      const region = page.querySelector('[data-profile-metrics]');
      const fetchSnapshot = vi.fn(async () => ({ ok: true, json: async () => snapshot }));
      await mountProfileMetrics(page, fetchSnapshot);

      expect(region.hidden).toBe(false);
      expect(fetchSnapshot).toHaveBeenCalledTimes(1);
      urls.push(fetchSnapshot.mock.calls[0][0].href);
      const items = [...region.querySelectorAll('li')];
      expect(items).toHaveLength(snapshot.metrics.length);
      labels[lang] = [];
      for (const metric of snapshot.metrics) {
        const item = items.find(row => row.dataset.metricKey === metric.key);
        const label = item.querySelector('strong').textContent;
        expect(label).toContain(metric.key === 'cronix.tests_passed' ? 'Cronix' : 'RAG');
        labels[lang].push(label);
        expect(item.querySelector('data').value).toBe(String(metric.value));
        expect(item.querySelector('time').dateTime).toBe(metric.measuredAt);
        expect(item.querySelector('time').textContent).toContain(metric.measuredAt);
        expect(item.textContent).toContain(metric.evidenceId);
        expect(item.textContent.includes(stale)).toBe(metric.status === 'stale');
      }
    }
    expect(labels.en[0]).not.toBe(labels.es[0]);
    expect(labels.en[1]).not.toBe(labels.es[1]);
    expect(urls[0]).toBe(urls[1]);
    expect(urls[0]).toMatch(/\/profile-metrics\.json$/);
  });

  it.each(['empty', 'invalid', 'http error', 'network failure'])('stays hidden for %s', async reason => {
    const { mountProfileMetrics } = await import('./profile-metrics-view.mjs');
    const region = makeRegion();
    region.dataset.profileMetrics = '';
    const page = document.implementation.createHTMLDocument();
    page.body.append(region);
    const fetchSnapshot = vi.fn(async () => {
      if (reason === 'network failure') throw new Error('offline');
      return {
        ok: reason !== 'http error',
        json: async () => reason === 'empty' ? { version: 'v1', publishedAt: null, metrics: [] } : {},
      };
    });
    await mountProfileMetrics(page, fetchSnapshot);
    expect(fetchSnapshot).toHaveBeenCalledTimes(1);
    expect(region.hidden).toBe(true);
    expect(region.textContent).toBe('');
  });
});
