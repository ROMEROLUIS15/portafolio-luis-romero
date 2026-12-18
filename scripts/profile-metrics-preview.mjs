import { readFileSync } from 'node:fs';

import { buildCronixCiSnapshot } from './profile-metrics-cronix.mjs';
import { buildUnifiedProfileMetricsSnapshot } from './profile-metrics-unified.mjs';
import { planProfileMetricsPublication } from './profile-metrics-publication.mjs';

const repository = 'ROMEROLUIS15/cronix';
const actionsApi = `https://api.github.com/repos/${repository}/actions`;
const apiHeaders = {
  Accept: 'application/vnd.github+json',
  'X-GitHub-Api-Version': '2022-11-28',
};
const metadataLimit = 2 * 1024 ** 2;
const logLimit = 4 * 1024 ** 2;
const validId = value => Number.isSafeInteger(value) && value > 0;
const successful = entry => entry?.status === 'completed' && entry.conclusion === 'success';
const utcSecond = value => {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/.test(value)) return false;
  const timestamp = Date.parse(value);
  return Number.isFinite(timestamp) && new Date(timestamp).toISOString() === value.replace('Z', '.000Z');
};

async function request(transport, url, headers) {
  return transport(url, {
    method: 'GET', headers, credentials: 'omit', redirect: 'manual', signal: AbortSignal.timeout(15_000),
  });
}

async function readBody(response, maxBytes) {
  if (response.status !== 200 || !response.body) throw new TypeError('Invalid evidence response.');
  const reader = response.body.getReader();
  const decoder = new TextDecoder('utf-8', { fatal: true });
  let bytes = 0;
  let text = '';
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) return text + decoder.decode();
      bytes += value.byteLength;
      if (bytes > maxBytes) throw new TypeError('Evidence response too large.');
      text += decoder.decode(value, { stream: true });
    }
  } finally {
    // Cancel unread bytes on rejection without replacing the original error.
    await reader.cancel().catch(() => {});
    reader.releaseLock();
  }
}

async function readMetadata(transport, path, { complete = false } = {}) {
  const response = await request(transport, actionsApi + path, apiHeaders);
  if (complete && /;\s*rel="?next\b/i.test(response.headers.get('link') ?? '')) {
    throw new TypeError('Incomplete Cronix job list.');
  }
  return JSON.parse(await readBody(response, metadataLimit));
}

function readRun(result) {
  const runs = result?.workflow_runs;
  const run = runs?.[0];
  if (!Array.isArray(runs) || runs.length !== 1 || !successful(run) ||
      !validId(run.id) || !validId(run.run_attempt) ||
      run.repository?.full_name !== repository || run.head_repository?.full_name !== repository ||
      run.head_branch !== 'main' || run.event !== 'push' || run.path !== '.github/workflows/test.yml' ||
      typeof run.head_sha !== 'string' || !/^[0-9a-f]{40}$/.test(run.head_sha)) {
    throw new TypeError('Invalid Cronix run metadata.');
  }
  return run;
}

function readJob(result, run) {
  const jobs = result?.jobs;
  if (!Array.isArray(jobs) || jobs.length !== result.total_count || jobs.length > 100) {
    throw new TypeError('Incomplete Cronix job list.');
  }
  const unitJobs = jobs.filter(job => job?.name === 'Unit & Repository Tests');
  const [job] = unitJobs;
  if (unitJobs.length !== 1 || !successful(job) || !validId(job.id) ||
      job.run_id !== run.id || job.run_attempt !== run.run_attempt || job.head_sha !== run.head_sha ||
      !Array.isArray(job.steps)) {
    throw new TypeError('Invalid Cronix unit job metadata.');
  }
  const steps = job.steps.filter(step => step?.name === 'Run Unit & Repository Tests (Vitest)');
  const [step] = steps;
  if (steps.length !== 1 || !successful(step) ||
      !utcSecond(step.started_at) || !utcSecond(step.completed_at) || step.started_at > step.completed_at) {
    throw new TypeError('Invalid Cronix unit step metadata.');
  }
  return job;
}

function readRedirect(response) {
  const location = response.headers.get('location');
  if (response.status !== 302 || !location) throw new TypeError('Expected a Cronix log redirect.');
  const url = new URL(location);
  // The storage URL is temporary and signed. Only GitHub Actions result storage is allowed.
  if (url.protocol !== 'https:' || url.port || url.username || url.password || url.hash ||
      !/^productionresultssa[0-9]+\.blob\.core\.windows\.net$/.test(url.hostname) ||
      !url.pathname.startsWith('/actions-results/')) {
    throw new TypeError('Untrusted Cronix log redirect.');
  }
  return url.href;
}

export async function previewProfileMetrics({ ragSnapshot, baseline, now = () => new Date().toISOString(), fetch = globalThis.fetch }) {
  const run = readRun(await readMetadata(fetch, '/workflows/test.yml/runs?branch=main&event=push&status=success&per_page=1'));
  const jobs = await readMetadata(fetch, `/runs/${run.id}/attempts/${run.run_attempt}/jobs?per_page=100`, { complete: true });
  const job = readJob(jobs, run);
  const redirect = await request(fetch, `${actionsApi}/jobs/${job.id}/logs`, apiHeaders);
  const location = readRedirect(redirect);
  const log = await readBody(await request(fetch, location, { Accept: 'text/plain' }), logLimit);
  const publishedAt = now();
  const cronixSnapshot = buildCronixCiSnapshot({ run, job, log, publishedAt });
  const candidate = buildUnifiedProfileMetricsSnapshot({ ragSnapshot, cronixSnapshot, publishedAt });
  return planProfileMetricsPublication({ candidate, baseline });
}

if (import.meta.main) {
  try {
    const paths = process.argv.slice(2);
    if (paths.length !== 2) throw new TypeError('Expected RAG snapshot and baseline paths.');
    const [ragSnapshot, baseline] = paths.map(path => JSON.parse(readFileSync(path, 'utf8')));
    const plan = await previewProfileMetrics({ ragSnapshot, baseline });
    console.log(`Dry-run validated ${plan.publicSnapshot.metrics.length} observations and ${plan.chunks.length} documents. Nothing was published.`);
  } catch {
    console.error('Profile metrics preview failed. Check evidence availability, provenance, and the local baseline.');
    process.exitCode = 1;
  }
}
