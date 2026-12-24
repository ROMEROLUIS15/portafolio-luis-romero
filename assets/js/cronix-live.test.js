import { readFileSync } from 'node:fs';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const source = readFileSync('assets/js/cronix-live.js', 'utf8');
const terminalSource = readFileSync('assets/js/terminal.js', 'utf8');
const pages = [['en', 'index.html'], ['es', 'spanish/index.html']];
const stats = {
  appointments_total: 300, tests_total: 2104,
  rls_policies: 61, rls_tables: 33, edge_functions: 12, pgtap_asserts: 206,
  anti_hallucination_layers: 6, anti_hallucination_mechanisms: 13,
  last_updated: '2026-12-23T00:00:00Z',
  changelog: [{ date: '2026-12-23', type: 'feat', msg: 'A change' }],
};

// The script registers on DOMContentLoaded; capture that handler so each case
// runs only its own copy.
async function render(page, lang, response) {
  const parsed = new DOMParser().parseFromString(readFileSync(page, 'utf8'), 'text/html');
  document.documentElement.lang = lang;
  document.body.innerHTML = parsed.body.innerHTML;
  vi.stubGlobal('fetch', vi.fn(() => response()));
  const add = vi.spyOn(document, 'addEventListener').mockImplementation(() => {});
  new Function(source)();
  const ready = add.mock.calls.find(([type]) => type === 'DOMContentLoaded')[1];
  add.mockRestore();
  ready();
  await new Promise(resolve => setTimeout(resolve, 0));
}

const ok = body => () => Promise.resolve({ ok: true, status: 200, json: async () => body });
const targets = () => [...document.querySelectorAll('#metricsGrid [data-target]')].map(el => el.dataset.target);
const appointments = () => [...document.querySelectorAll('[data-cronix-appointments]')].map(el => el.textContent);
const typeInTerminal = command => {
  new Function(terminalSource)();
  const input = document.getElementById('terminalInput');
  input.value = command;
  input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
  return document.getElementById('terminalOutput').textContent;
};
const changelog = () => document.getElementById('changelogList').closest('.changelog');

describe.each(pages)('cronix live metrics (%s)', (lang, page) => {
  beforeEach(() => {
    vi.stubGlobal('IntersectionObserver', class { observe() {} unobserve() {} disconnect() {} });
  });
  afterEach(() => vi.unstubAllGlobals());

  it('shows the measured figures', async () => {
    await render(page, lang, ok(stats));
    expect(targets()).toEqual(expect.arrayContaining(['300', '2104', '61', '206', '12']));
    expect(changelog().style.display).not.toBe('none');
  });

  it('repeats the measured appointments across the page and the terminal', async () => {
    await render(page, lang, ok({ ...stats, appointments_total: 1234 }));
    const expected = lang === 'es' ? '1.234+' : '1,234+';
    expect(appointments()).toEqual(Array(5).fill(expected));
    for (const command of ['whoami', 'projects', 'cronix']) {
      const output = typeInTerminal(command);
      expect(output).toContain(expected);
      expect(output).not.toContain('{appointments}');
    }
  });

  it.each([undefined, null, 0, '456'])('keeps the static appointments when the total is %s', async total => {
    await render(page, lang, ok({ ...stats, appointments_total: total }));
    expect(appointments()).toEqual(Array(5).fill('450+'));
  });

  it('omits a missing figure and an empty changelog', async () => {
    const { edge_functions: _omitted, ...partial } = stats;
    await render(page, lang, ok({ ...partial, changelog: [] }));
    expect(targets()).not.toContain('12');
    expect(document.getElementById('metricsGrid').textContent).not.toMatch(/NaN|undefined/);
    expect(changelog().style.display).toBe('none');
  });

  it.each([
    ['an HTTP error', () => Promise.resolve({ ok: false, status: 404, json: async () => stats })],
    ['a network error', () => Promise.reject(new TypeError('offline'))],
  ])('hides the figures after %s and keeps the diagram', async (_name, response) => {
    await render(page, lang, response);
    expect(targets()).toEqual([]);
    expect(appointments()).toEqual(Array(5).fill('450+'));
    expect(typeInTerminal('cronix')).toContain('450+');
    expect(document.getElementById('metricsGrid').style.display).toBe('none');
    expect(changelog().style.display).toBe('none');
    expect(document.querySelectorAll('.ai-layer')).toHaveLength(6);
  });
});
