import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';

const workflow = readFileSync(new URL('../.github/workflows/update-cronix-stats.yml', import.meta.url), 'utf8');
const steps = workflow.split(/^      - name: /m).slice(1).map((part) => ({
  name: part.split('\n')[0],
  id: part.match(/^        id: (\S+)$/m)?.[1],
  condition: part.match(/^        if: (.+)$/m)?.[1],
  shell: part.match(/^        run: \|\n((?:^ {10}[^\n]*\n|^\n)+)/m)?.[1]
    .replace(/^ {10}/gm, ''),
  env: Array.from(part.matchAll(/^ {10}([A-Z_]+): *\$\{\{ (.+?) \}\}$/gm), ([, name, expression]) => [name, expression]),
}));
const secretNames = ['SUPABASE_URL', 'SUPABASE_ANON_KEY', 'SUPABASE_SERVICE_ROLE_KEY'];
const complete = Object.fromEntries(secretNames.map((name) => [name, `sentinel-${name}`]));
const stored = {
  appointments_total: 7, tests_total: 10, rls_policies: 3, rls_tables: 4,
  edge_functions: 5, pgtap_asserts: 6, version: '0.1.0', last_commit_msg: 'old',
  changelog: [{ date: '2026-01-01', type: 'feat', msg: 'old' }],
};
const measured = {
  appointments_total: 300, rls_policies: 0, rls_tables: 33,
  edge_functions: 11, pgtap_asserts: 160, version: '0.2.0',
};
const oldMetrics = '{"version":"v1","publishedAt":null,"metrics":[]}\n';
const candidate = JSON.stringify({ metrics: [{ key: 'cronix.tests_passed', value: 2222 }] }) + '\n';

// Fake tools: they record their arguments and never reach the network or Git.
const fakes = {
  git: 'printf "git %s\\n" "$*" >> "$CALLS"\n[ "$1" != diff ]\n',
  deno: 'printf "deno %s\\n" "$*" >> "$CALLS"\n',
  npm: 'printf "npm %s\\n" "$*" >> "$CALLS"\n[ "${FAIL:-}" != "npm-$1" ] || exit 1\nif [ "$1" = run ]; then echo "{}"; fi\n',
  node: [
    'printf "node %s\\n" "$*" >> "$CALLS"',
    'if [ "${FAIL:-}" = evidence ]; then echo "preview failed: log-download (HTTP 410)" >&2; exit 1; fi',
    'while [ $# -gt 0 ]; do [ "$1" != --candidate-output ] || cp "$FAKE_CANDIDATE" "$2"; shift; done',
    '',
  ].join('\n'),
};

function runWorkflow({ secrets = complete, payload = null, inputs = null, stats = stored, fail = '' } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'cronix-workflow-test-'));
  try {
    for (const [name, body] of Object.entries(fakes)) {
      writeFileSync(join(dir, name), `#!/bin/bash\n${body}`, { mode: 0o700 });
    }
    if (stats !== null) writeFileSync(join(dir, 'cronix-stats.json'), JSON.stringify(stats));
    writeFileSync(join(dir, 'profile-metrics.json'), oldMetrics);
    writeFileSync(join(dir, 'fake-candidate'), candidate);
    const calls = join(dir, 'calls');
    writeFileSync(calls, '');
    const outputs = {};
    let result;
    let log = '';
    const resolve = (expression) => {
      if (expression.startsWith('secrets.')) return secrets[expression.slice(8)] ?? `sentinel-${expression.slice(8)}`;
      if (expression === 'toJSON(github.event.client_payload)') return JSON.stringify(payload);
      if (expression === 'toJSON(inputs)') return JSON.stringify(inputs);
      if (expression === 'github.token') return 'sentinel-run-token';
      throw new Error(`Unexpected expression: ${expression}`);
    };
    for (const step of steps.filter(({ shell }) => shell)) {
      if (step.condition) {
        const [, id, name, operator] = step.condition.match(/^steps\.(\w+)\.outputs\.(\w+) (==|!=) 'true'$/);
        if ((outputs[id]?.[name] === 'true') !== (operator === '==')) continue;
      }
      assert.ok(!step.shell.includes('${{'), `${step.name} expands an expression inside run`);
      const outputFile = join(dir, 'output');
      writeFileSync(outputFile, '');
      result = spawnSync('/bin/bash', ['-c', step.shell], {
        cwd: dir,
        encoding: 'utf8',
        env: {
          PATH: `${dir}:/usr/bin:/bin`,
          CALLS: calls,
          FAIL: fail,
          FAKE_CANDIDATE: join(dir, 'fake-candidate'),
          RUNNER_TEMP: dir,
          GITHUB_OUTPUT: outputFile,
          ...Object.fromEntries(step.env.map(([name, expression]) => [name, resolve(expression)])),
        },
      });
      assert.ifError(result.error);
      log += result.stdout + result.stderr;
      if (step.id) {
        outputs[step.id] = Object.fromEntries(readFileSync(outputFile, 'utf8').trim().split('\n').filter(Boolean)
          .map((line) => line.split('=')));
      }
      if (result.status !== 0) break;
    }
    const read = (name) => existsSync(join(dir, name)) ? readFileSync(join(dir, name), 'utf8') : null;
    return {
      result, log, calls: read('calls'), stats: JSON.parse(read('cronix-stats.json') ?? 'null'),
      metrics: read('profile-metrics.json'), injected: existsSync(join(dir, 'injected')),
    };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

function succeeded(options) {
  const run = runWorkflow(options);
  assert.equal(run.result.status, 0, run.log);
  return run;
}

// Everything is published; only the last step ends the run in red.
function unmeasured({ fail = 'evidence', ...options }) {
  const run = runWorkflow({ ...options, fail });
  assert.equal(run.result.status, 1, run.log);
  assert.match(run.log, /^::error::The Cronix tests could not be measured/m, fail);
  assert.match(run.calls, /^git push$/m);
  assert.match(run.calls, /scripts\/ingest\.ts --source=cronix-stats\.json --no-eval$/m);
  return run;
}

test('any missing Supabase secret fails before stats are built, pushed, or ingested', () => {
  for (const missing of secretNames) {
    const run = runWorkflow({ secrets: { ...complete, [missing]: '' } });
    assert.equal(run.result.status, 1, missing);
    assert.match(run.result.stderr, /^::error::/m);
    assert.ok(!run.result.stderr.includes('sentinel-'));
    assert.equal(run.calls, '');
    assert.deepEqual(run.stats, stored);
    assert.equal(run.metrics, oldMetrics);
  }
});

test('measured payload fields are applied, including zero', () => {
  const { stats } = succeeded({ payload: measured });
  for (const [key, value] of Object.entries(measured)) assert.equal(stats[key], value, key);
  assert.equal(stats.anti_hallucination_layers, 6);
  assert.equal(stats.anti_hallucination_mechanisms, 13);
});

test('a missing or invalid field keeps the stored value', () => {
  for (const invalid of [undefined, null, '', 'many', -1, 1.5, true, {}, [1]]) {
    const payload = Object.fromEntries(Object.keys(measured).map((key) => [key, invalid]));
    const { stats } = unmeasured({ payload });
    for (const [key, value] of Object.entries(stored)) assert.deepEqual(stats[key], value, `${key}: ${JSON.stringify(invalid)}`);
  }
});

test('nothing measured is seeded and retired fields are dropped', () => {
  const retired = { uptime_pct: 99.8, appointments_this_month: 38 };
  for (const stats of [null, {}, retired]) {
    const run = unmeasured({ stats });
    assert.deepEqual(Object.keys(run.stats).sort(),
      ['anti_hallucination_layers', 'anti_hallucination_mechanisms', 'changelog', 'last_updated']);
    assert.deepEqual(run.stats.changelog, []);
  }
});

test('the stored ci_checks value moves to pgtap_asserts until it is measured', () => {
  const { pgtap_asserts, ...legacy } = stored;
  const { stats } = succeeded({ stats: { ...legacy, ci_checks: 138 } });
  assert.equal(stats.pgtap_asserts, 138);
  assert.equal(stats.ci_checks, undefined);
});

test('only a real commit message adds a changelog entry', () => {
  for (const last_commit_msg of [undefined, '', 'Cronix update']) {
    const { stats } = succeeded({ payload: { last_commit_msg, commit_type: 'fix' } });
    assert.deepEqual(stats.changelog, stored.changelog, String(last_commit_msg));
    assert.equal(stats.last_commit_msg, 'old');
  }
  const { stats } = succeeded({ payload: { last_commit_msg: 'fix: "quoted"\nbody', commit_type: 'fix' } });
  assert.equal(stats.last_commit_msg, 'fix: "quoted"');
  assert.equal(stats.changelog.length, 2);
  assert.equal(stats.changelog[0].type, 'fix');
  assert.equal(stats.changelog[0].msg, 'fix: "quoted"');
});

test('the number of businesses is never published', () => {
  const { stats } = succeeded({ payload: { ...measured, active_tenants: 2 }, stats: { ...stored, active_tenants: 4 } });
  assert.equal(Object.hasOwn(stats, 'active_tenants'), false);
});

test('manual inputs arrive as strings and have no numeric defaults', () => {
  const { stats } = succeeded({ inputs: { appointments_total: '12' } });
  assert.equal(stats.appointments_total, 12);
  assert.equal(stats.rls_policies, stored.rls_policies);
  assert.doesNotMatch(workflow, /default: *'?\d/);
});

test('verified evidence sets tests_total in agreement with the published metrics file', () => {
  const run = succeeded({ payload: { tests_total: 5 } });
  assert.equal(run.stats.tests_total, 2222);
  assert.equal(run.metrics, candidate);
  assert.match(run.calls, /^node scripts\/profile-metrics-preview\.mjs \S+ profile-metrics\.json --candidate-output \S+$/m);
  assert.match(run.calls, /^git add cronix-stats\.json profile-metrics\.json\ngit diff [^\n]*\ngit commit [^\n]*\ngit push$/m);
  assert.match(run.calls, /scripts\/ingest\.ts --source=cronix-stats\.json --no-eval\ndeno run [^\n]*scripts\/profile-metrics-ingest\.ts$/m);
});

test('a failed evidence step publishes the appointments, keeps both stored values and ends red', () => {
  for (const fail of ['evidence', 'npm-ci', 'npm-run']) {
    const run = unmeasured({ payload: measured, fail });
    assert.match(run.log, /^::warning::/m, fail);
    assert.equal(run.stats.tests_total, stored.tests_total);
    assert.equal(run.stats.appointments_total, measured.appointments_total);
    assert.equal(run.metrics, oldMetrics);
    assert.doesNotMatch(run.calls, /profile-metrics-ingest/);
  }
});

test('payload values are never executed by the shell', () => {
  const attack = '"; touch injected; $(touch injected) `touch injected` #';
  const payload = Object.fromEntries([...Object.keys(measured), 'last_commit_msg', 'commit_type'].map((key) => [key, attack]));
  const run = succeeded({ payload });
  assert.equal(run.injected, false);
  assert.equal(run.stats.last_commit_msg, attack);
  assert.equal(run.stats.appointments_total, stored.appointments_total);
});

test('the run token reaches only the evidence step, and runs do not overlap', () => {
  assert.equal(steps.filter((step) => step.env.some(([, value]) => value === 'github.token')).length, 1);
  assert.equal(workflow.split('github.token').length, 2);
  assert.match(workflow, /^concurrency:\n  group: \S+\n  cancel-in-progress: false$/m);
});
