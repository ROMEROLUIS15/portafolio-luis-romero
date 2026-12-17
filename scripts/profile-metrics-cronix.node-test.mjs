import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

import { buildCronixCiSnapshot } from './profile-metrics-cronix.mjs';

function evidence() {
  const repository = { full_name: 'ROMEROLUIS15/cronix' };
  const successful = { status: 'completed', conclusion: 'success' };
  const run = {
    ...successful, id: 10101, run_attempt: 1, repository, head_repository: { ...repository },
    head_branch: 'main', event: 'push', path: '.github/workflows/test.yml', head_sha: 'a'.repeat(40),
  };
  const unit = {
    ...successful, name: 'Run Unit & Repository Tests (Vitest)',
    started_at: '2026-01-15T20:51:12Z', completed_at: '2026-01-15T20:52:14Z',
  };
  const job = {
    ...successful, id: 20202, run_id: run.id, run_attempt: run.run_attempt,
    head_sha: run.head_sha, name: 'Unit & Repository Tests', steps: [unit],
  };
  const log = [
    '2026-01-15T20:51:00.0000000Z ##[group]Run npm run test:agent-eval',
    '2026-01-15T20:51:11.4567890Z       Tests  3 passed (3)',
    '2026-01-15T20:51:12.7123456Z ##[group]Run npm test',
    '2026-01-15T20:51:12.7234567Z ##[endgroup]',
    '2026-01-15T20:52:14.3456789Z  Test Files  7 passed (7)',
    '2026-01-15T20:52:14.4567890Z       \x1b[1mTests\x1b[0m  \x1b[32m42 passed\x1b[0m (42)',
    '2026-01-15T20:52:15.0000000Z ##[group]Run npm run test:components',
    '2026-01-15T20:52:40.4567890Z       Tests  17 passed (17)',
  ].join('\r\n');
  return { run, job, log, publishedAt: '2026-01-16T00:00:00.000Z' };
}

test('imports only the successful unit total and pins it to run evidence', () => {
  const input = evidence();
  assert.deepEqual(buildCronixCiSnapshot(input), {
    version: 'v1', publishedAt: input.publishedAt,
    metrics: [{
      key: 'cronix.tests_passed', value: 42, environment: 'ci', unit: 'tests',
      sample: 'cronix-ci-test-suite', status: 'verified',
      measuredAt: '2026-01-15T20:52:14.000Z',
      revision: input.run.head_sha, evidenceId: 'gha-10101-20202',
    }],
  });
});

test('rejects unsuccessful, ambiguous and inconsistent run/job/step metadata', () => {
  const invalid = [
    ['run ID', ({ run }) => { run.id = 2 ** 53; }],
    ['attempt', ({ run }) => { run.run_attempt = 0; }],
    ['repository', ({ run }) => { run.repository.full_name = 'example/cronix'; }],
    ['head repository', ({ run }) => { run.head_repository.full_name = 'example/cronix'; }],
    ['branch', ({ run }) => { run.head_branch = 'feature'; }],
    ['event', ({ run }) => { run.event = 'pull_request'; }],
    ['workflow', ({ run }) => { run.path = '.github/workflows/deploy.yml'; }],
    ['run status', ({ run }) => { run.status = 'in_progress'; }],
    ['run conclusion', ({ run }) => { run.conclusion = 'failure'; }],
    ['job ID', ({ job }) => { job.id = -1; }],
    ['job name', ({ job }) => { job.name = 'Component Tests'; }],
    ['job status', ({ job }) => { job.status = 'in_progress'; }],
    ['job conclusion', ({ job }) => { job.conclusion = 'failure'; }],
    ['job run', ({ job }) => { job.run_id++; }],
    ['job attempt', ({ job }) => { job.run_attempt++; }],
    ['job revision', ({ job }) => { job.head_sha = 'b'.repeat(40); }],
    ['missing step', ({ job }) => { job.steps = []; }],
    ['duplicate step', ({ job }) => { job.steps.push({ ...job.steps[0], conclusion: 'failure' }); }],
    ['step name', ({ job }) => { job.steps[0].name = 'Run Component Tests'; }],
    ['step status', ({ job }) => { job.steps[0].status = 'in_progress'; }],
    ['step conclusion', ({ job }) => { job.steps[0].conclusion = 'skipped'; }],
    ['invalid step time', ({ job }) => { job.steps[0].completed_at = '2026-11-31T20:52:14Z'; }],
    ['backwards step times', ({ job }) => { job.steps[0].completed_at = '2026-01-15T20:51:11Z'; }],
  ];
  for (const [label, modify] of invalid) {
    const input = evidence();
    modify(input);
    assert.throws(() => buildCronixCiSnapshot(input), TypeError, label);
  }
});

test('rejects missing boundaries, implausible timestamps and nonunique or incomplete totals', () => {
  const log = evidence().log.replace(/\x1b\[[0-9;]*m/g, '');
  const unitGroup = '2026-01-15T20:51:12.7123456Z ##[group]Run npm test';
  const nextGroup = '##[group]Run npm run test:components';
  const summary = '2026-01-15T20:52:14.4567890Z       Tests  42 passed (42)';
  const invalid = [
    ['wrong command', log.replace('Run npm test', 'Run npm test -- --watch')],
    ['second unit group', log + '\n' + unitGroup],
    ['missing next group', log.split('\r\n').slice(0, 6).join('\r\n')],
    ['wrong next group', log.replace(nextGroup, '##[group]Run npm run other')],
    ['group before step', log.replace('20:51:12.7123456Z', '20:51:11.7123456Z')],
    ['summary after step', log.replace('20:52:14.4567890Z', '20:52:15.4567890Z')],
    ['summary before group in same second', log.replace('20:52:14.4567890Z', '20:51:12.6000000Z')],
    ['only file summary', log.replace(summary, '')],
    ['duplicate summary', log.replace(summary, summary + '\n' + summary)],
    ['conflicting summary', log.replace(summary, summary + '\n' + summary.replaceAll('42', '8'))],
    ['untimestamped summary', log.replace(summary, summary.split('Z ')[1])],
    ['malformed total', log.replace('(42)', '(all)')],
    ['alternative shape', log.replace('42 passed (42)', '1 failed | 42 passed (43)')],
    ['incomplete total', log.replace('(42)', '(43)')],
    ['zero total', log.replaceAll('42', '0')],
    ['unsafe integral total', log.replaceAll('42', '9007199254740992')],
  ];
  for (const [label, rejectedLog] of invalid) {
    assert.throws(() => buildCronixCiSnapshot({ ...evidence(), log: rejectedLog }), TypeError, label);
  }
});

test('npm command emits one dry-run snapshot or a safe diagnostic with no stdout', t => {
  const cwd = fileURLToPath(new URL('..', import.meta.url));
  const temp = mkdtempSync(join(tmpdir(), 'profile-metrics-cronix-'));
  t.after(() => rmSync(temp, { recursive: true, force: true }));
  const files = ['private-run.json', 'private-job.json', 'private-job.log'].map(name => join(temp, name));
  const { run, job, log } = evidence();
  [JSON.stringify(run), JSON.stringify(job), log].forEach((value, i) => writeFileSync(files[i], value));

  const invoke = (...args) => spawnSync('npm', ['run', '--silent', 'metrics:cronix:ci', '--', ...args], {
    cwd, encoding: 'utf8',
  });
  const before = Date.now();
  const success = invoke(...files);
  assert.ifError(success.error);
  assert.equal(success.status, 0, success.stderr);
  assert.equal(success.stderr, '');
  assert.equal(success.stdout.trimEnd().split('\n').length, 1);
  const snapshot = JSON.parse(success.stdout);
  assert.deepEqual(snapshot, buildCronixCiSnapshot({ run, job, log, publishedAt: snapshot.publishedAt }));
  assert.ok(Date.parse(snapshot.publishedAt) >= before && Date.parse(snapshot.publishedAt) <= Date.now());

  const checkFailure = result => {
    assert.ifError(result.error);
    assert.equal(result.status, 1);
    assert.equal(result.stdout, '');
    assert.match(result.stderr, /Cronix CI evidence/);
    assert.doesNotMatch(result.stderr, /private-|opaque-input/);
  };
  checkFailure(invoke(...files.slice(0, 2)));
  checkFailure(invoke(...files.slice(0, 2), join(temp, 'private-missing.log')));
  writeFileSync(files[2], 'opaque-input');
  checkFailure(invoke(...files));
  writeFileSync(files[0], 'opaque-input');
  checkFailure(invoke(...files));
});
