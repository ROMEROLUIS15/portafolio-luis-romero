import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';

const workflow = readFileSync(new URL('../.github/workflows/update-cronix-stats.yml', import.meta.url), 'utf8');
const steps = workflow.split(/^      - name: /m).slice(1).map((part) => ({
  name: part.split('\n')[0],
  shell: part.match(/^        run: \|\n((?:^ {10}[^\n]*\n|^\n)+)/m)?.[1]
    .replace(/^ {10}/gm, ''),
  secrets: Array.from(part.matchAll(/^ {10}(SUPABASE_\w+): *\$\{\{ secrets\.(SUPABASE_\w+) \}\}/gm),
    ([, name, secret]) => [name, secret]),
}));
const secretNames = ['SUPABASE_URL', 'SUPABASE_ANON_KEY', 'SUPABASE_SERVICE_ROLE_KEY'];
const fixture = '{"appointments_total":7,"latest_version":"existing"}\n';

function runWorkflow(mockSecrets) {
  const dir = mkdtempSync(join(tmpdir(), 'cronix-workflow-test-'));
  try {
    for (const cmd of ['git', 'deno']) {
      writeFileSync(join(dir, cmd), '#!/bin/bash\nprintf "%s %s\\n" "${0##*/}" "$*" >> "$CALLS"\n', { mode: 0o700 });
    }
    writeFileSync(join(dir, 'cronix-stats.json'), fixture);
    const calls = join(dir, 'calls');
    writeFileSync(calls, '');
    let result;
    for (const step of steps.filter(({ shell }) => shell)) {
      result = spawnSync('/bin/bash', ['-c', step.shell], {
        cwd: dir,
        encoding: 'utf8',
        env: {
          PATH: `${dir}:/usr/bin:/bin`,
          CALLS: calls,
          ...Object.fromEntries(step.secrets.map(([name, secret]) => [name, mockSecrets[secret] ?? ''])),
        },
      });
      assert.ifError(result.error);
      if (result.status !== 0) break;
    }
    return { result, calls: readFileSync(calls, 'utf8'), stats: readFileSync(join(dir, 'cronix-stats.json'), 'utf8') };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

const complete = Object.fromEntries(secretNames.map((name) => [name, `sentinel-${name}`]));

test('any missing Supabase secret fails before stats are built, pushed, or ingested', () => {
  for (const missing of secretNames) {
    const result = runWorkflow({ ...complete, [missing]: '' });
    assert.equal(result.result.status, 1, missing);
    assert.match(result.result.stderr, /^::error::/m);
    assert.ok(!result.result.stderr.includes('sentinel-'));
    assert.equal(result.calls, '');
    assert.equal(result.stats, fixture);
  }
});

test('complete configuration preserves omitted metrics and runs the configured Cronix ingestion', () => {
  const { result, calls, stats } = runWorkflow(complete);
  assert.equal(result.status, 0, result.stderr);
  assert.equal(JSON.parse(stats).appointments_total, 7);
  assert.match(calls, /^git push\ndeno run --config supabase\/functions\/deno\.json --no-lock --allow-read --allow-net --allow-env scripts\/ingest\.ts --source=cronix-stats\.json$/m);
});
