import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

import { buildProfileMetricsSnapshot } from './profile-metrics.mjs';
import { previewProfileMetrics } from './profile-metrics-preview.mjs';

const publishedAt = '2026-01-16T00:00:00.000Z';
const api = 'https://api.github.com/repos/ROMEROLUIS15/cronix/actions';
const runUrl = api + '/workflows/test.yml/runs?branch=main&event=push&status=success&per_page=1';
const jobsUrl = api + '/runs/10101/attempts/2/jobs?per_page=100';
const logUrl = api + '/jobs/20202/logs';
const blobUrl = 'https://productionresultssa0.blob.core.windows.net/actions-results/log.txt?sig=fake';

function fixture() {
  const repository = { full_name: 'ROMEROLUIS15/cronix' };
  const success = { status: 'completed', conclusion: 'success' };
  const run = {
    ...success, id: 10101, run_attempt: 2, repository, head_repository: repository,
    head_branch: 'main', event: 'push', path: '.github/workflows/test.yml', head_sha: 'a'.repeat(40),
  };
  const job = {
    ...success, id: 20202, run_id: run.id, run_attempt: run.run_attempt,
    head_sha: run.head_sha, name: 'Unit & Repository Tests',
    steps: [{
      ...success, name: 'Run Unit & Repository Tests (Vitest)',
      started_at: '2026-01-15T20:51:12Z', completed_at: '2026-01-15T20:52:14Z',
    }],
  };
  const jobList = { total_count: 1, jobs: [job] };
  const headers = {};
  const log = [
    '2026-01-15T20:51:12.7123456Z ##[group]Run npm test',
    '2026-01-15T20:52:14.4567890Z       Tests  42 passed (42)',
    '2026-01-15T20:52:15.0000000Z ##[group]Run npm run test:components',
  ];
  const ragSnapshot = buildProfileMetricsSnapshot({
    publishedAt,
    observations: [{
      key: 'portfolio.rag_smoke_cases_passed', value: 2, measuredAt: publishedAt,
      environment: 'local-offline', revision: 'b'.repeat(40), evidenceId: 'c'.repeat(64),
    }],
  });
  const baseline = { version: 'v1', publishedAt: null, metrics: [] };
  const calls = [];
  const options = {
    ragSnapshot, baseline, now: () => publishedAt,
    fetch: async (url, init) => {
      calls.push(url);
      assert.equal(init.method, 'GET');
      assert.equal(init.credentials, 'omit');
      assert.equal(init.redirect, 'manual');
      assert.ok(init.signal instanceof AbortSignal);
      assert.equal(new Headers(init.headers).has('authorization'), false);
      if (url === runUrl) return Response.json({ total_count: 20, workflow_runs: [run] });
      if (url === jobsUrl) return Response.json(jobList, { headers });
      if (url === logUrl) return Response.redirect(jobList.redirect ?? blobUrl);
      if (url === blobUrl) return new Response(log.join('\n'));
      assert.fail('Unexpected request');
    },
  };
  return { options, calls, run, jobList, headers, job, log };
}

test('dispatches only on main with read-only permissions and no raw evidence output', () => {
  const workflow = readFileSync(new URL('../.github/workflows/profile-metrics-preview.yml', import.meta.url), 'utf8');
  assert.match(workflow, /^on:\n  workflow_dispatch:\n\n/m);
  assert.match(workflow, /if: github\.ref == 'refs\/heads\/main'/);
  assert.match(workflow, /^permissions:\n  contents: read\n\n/m);
  assert.match(workflow, /cancel-in-progress: false/);
  assert.match(workflow, /timeout-minutes: (?:8|9|10)\b/);
  assert.match(workflow, /persist-credentials: false/);
  assert.match(workflow, /mktemp -d "\$RUNNER_TEMP\/[^"]+"/);
  assert.match(workflow, /umask 077\n.*\n.*trap /);
  assert.match(workflow, /metrics:smoke:local >"\$temp\/rag\.json" 2>&1/);
  assert.match(workflow, /node scripts\/profile-metrics-preview\.mjs "\$temp\/rag\.json" profile-metrics\.json/);
  assert.doesNotMatch(workflow, /secrets\.|github\.token|upload-artifact|repository:|\bwrite\b|\bdeploy\b|\btee\b|\bcat\b/);
});

test('validated public evidence reaches the publication planner without embeddings', async () => {
  const { options, calls } = fixture();
  const plan = await previewProfileMetrics(options);
  assert.deepEqual(calls, [runUrl, jobsUrl, logUrl, blobUrl]);
  assert.equal(plan.state, 'dry-run-awaiting-embeddings');
  assert.equal(plan.publicSnapshot.metrics.find(metric => metric.key === 'cronix.tests_passed').evidenceId, 'gha-10101-20202');
  assert.equal(plan.chunks.length, 4);
  assert.equal(plan.rpcPayload, null);
  await assert.rejects(previewProfileMetrics({ ...options, baseline: plan.publicSnapshot }), TypeError);
  const newer = '2026-01-16T00:00:01.000Z';
  const advanced = await previewProfileMetrics({
    ...options, baseline: plan.publicSnapshot, now: () => newer,
    ragSnapshot: buildProfileMetricsSnapshot({
      publishedAt: newer,
      observations: [{
        ...options.ragSnapshot.metrics[0], measuredAt: newer, evidenceId: 'd'.repeat(64),
      }],
    }),
  });
  assert.deepEqual(advanced.publicSnapshot.metrics[0], plan.publicSnapshot.metrics[0]);
});

test('rejects unbound metadata before the next request', async () => {
  for (const [corrupt, expectedCalls] of [
    [({ run }) => { run.run_attempt = '2/jobs'; }, [runUrl]],
    [({ run }) => { run.head_repository = { full_name: 'someone/fork' }; }, [runUrl]],
    [({ job }) => { job.run_attempt = 1; }, [runUrl, jobsUrl]],
    [({ job }) => { job.head_sha = 'b'.repeat(40); }, [runUrl, jobsUrl]],
    [({ jobList, job }) => { jobList.jobs.push(job); jobList.total_count++; }, [runUrl, jobsUrl]],
    [({ jobList }) => { jobList.total_count++; }, [runUrl, jobsUrl]],
    [({ headers }) => { headers.link = '<https://example.test/page2>; rel="next"'; }, [runUrl, jobsUrl]],
    [({ job }) => { job.steps[0].conclusion = 'skipped'; }, [runUrl, jobsUrl]],
    [({ job }) => { job.steps[0].started_at = '2026-02-30T00:00:00Z'; }, [runUrl, jobsUrl]],
  ]) {
    const input = fixture();
    corrupt(input);
    await assert.rejects(previewProfileMetrics(input.options), TypeError);
    assert.deepEqual(input.calls, expectedCalls);
  }
});

test('rejects untrusted redirects before downloading and does not follow redirects from storage', async () => {
  for (const redirect of [
    'http://productionresultssa0.blob.core.windows.net/actions-results/log.txt',
    'https://productionresultssa0.blob.core.windows.net.evil.test/actions-results/log.txt',
    'https://unrelated.blob.core.windows.net/actions-results/log.txt',
    'https://creds@productionresultssa0.blob.core.windows.net/actions-results/log.txt',
  ]) {
    const { options, calls, jobList } = fixture();
    jobList.redirect = redirect;
    await assert.rejects(previewProfileMetrics(options), TypeError);
    assert.deepEqual(calls, [runUrl, jobsUrl, logUrl]);
  }
  const { options, calls } = fixture();
  const request = options.fetch;
  options.fetch = async (url, init) => {
    const result = await request(url, init);
    return url === blobUrl ? Response.redirect('https://evil.test/') : result;
  };
  await assert.rejects(previewProfileMetrics(options), TypeError);
  assert.deepEqual(calls, [runUrl, jobsUrl, logUrl, blobUrl]);
});

test('rejects malformed or oversized log evidence', async () => {
  const { options, log } = fixture();
  log[1] = 'not a test summary';
  await assert.rejects(previewProfileMetrics(options), TypeError);
  const request = options.fetch;
  options.fetch = (url, init) => url === blobUrl
    ? new Response('x'.repeat(4 * 1024 ** 2 + 1))
    : request(url, init);
  await assert.rejects(previewProfileMetrics(options), /too large/);
});

test('CLI fails without exposing invalid local evidence or its path', () => {
  const temp = mkdtempSync(join(tmpdir(), 'profile-preview-test-'));
  try {
    const invalid = join(temp, 'private-input');
    writeFileSync(invalid, 'private evidence');
    const script = fileURLToPath(new URL('./profile-metrics-preview.mjs', import.meta.url));
    const result = spawnSync(process.execPath, [script, invalid, invalid], { encoding: 'utf8' });
    assert.equal(result.status, 1);
    assert.equal(result.stdout, '');
    assert.equal(result.stderr, 'Profile metrics preview failed. Check evidence availability, provenance, and the local baseline.\n');
  } finally {
    rmSync(temp, { recursive: true, force: true });
  }
});
