import { readFileSync } from 'node:fs';

import { buildProfileMetricsSnapshot } from './profile-metrics.mjs';

const repository = 'ROMEROLUIS15/cronix';
const unitStepName = 'Run Unit & Repository Tests (Vitest)';
const unitGroup = '##[group]Run npm test';
const componentGroup = '##[group]Run npm run test:components';
const logLine = /^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{7}Z) (.*)$/;
const successful = entry => entry?.status === 'completed' && entry.conclusion === 'success';
const positiveInteger = value => Number.isSafeInteger(value) && value > 0;

function utcSecond(value) {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/.test(value)) {
    throw new TypeError('Expected UTC seconds in Cronix CI evidence.');
  }
  const canonical = value.replace('Z', '.000Z');
  const time = Date.parse(canonical);
  if (!Number.isFinite(time) || new Date(time).toISOString() !== canonical) {
    throw new TypeError('Invalid UTC date in Cronix CI evidence.');
  }
  return canonical;
}

function readUnitStep(run, job) {
  if (!successful(run) || !positiveInteger(run.id) || !positiveInteger(run.run_attempt) ||
      run.repository?.full_name !== repository || run.head_repository?.full_name !== repository ||
      run.head_branch !== 'main' || run.event !== 'push' || run.path !== '.github/workflows/test.yml') {
    throw new TypeError('Invalid Cronix CI workflow run.');
  }

  if (!successful(job) || !positiveInteger(job.id) || job.name !== 'Unit & Repository Tests' ||
      job.run_id !== run.id || job.run_attempt !== run.run_attempt || job.head_sha !== run.head_sha ||
      !Array.isArray(job.steps)) {
    throw new TypeError('Invalid Cronix CI job.');
  }

  const steps = job.steps.filter(step => step?.name === unitStepName);
  if (steps.length !== 1 || !successful(steps[0])) {
    throw new TypeError('Expected one successful Cronix CI unit test step.');
  }
  const startedAt = utcSecond(steps[0].started_at);
  const completedAt = utcSecond(steps[0].completed_at);
  if (startedAt > completedAt) throw new TypeError('Invalid Cronix CI step time window.');
  return { startedAt, completedAt };
}

function readUnitTotal(log, { startedAt, completedAt }) {
  const lines = log.split(/\r?\n/).map(line => {
    const clean = line.replace(/\x1b\[[0-9;]*m/g, '');
    const match = logLine.exec(clean);
    return { timestamp: match?.[1], message: match?.[2] ?? clean };
  });
  const start = lines.findIndex(({ message }) => message === unitGroup);
  if (start === -1 || lines.some(({ message }, i) => i > start && message === unitGroup)) {
    throw new TypeError('Expected one Cronix CI unit test command group.');
  }

  // GitHub closes the command display with endgroup, then emits the step's output.
  const end = lines.findIndex(({ message }, i) => i > start && message.startsWith('##[group]Run '));
  if (end === -1 || lines[end].message !== componentGroup || !lines[end].timestamp) {
    throw new TypeError('Missing the next Cronix CI command group.');
  }
  const summaries = lines.slice(start + 1, end).filter(({ message }) => /^[ \t]*Tests\b/.test(message));
  if (summaries.length !== 1) throw new TypeError('Expected one Cronix CI unit test summary.');

  const commandTime = lines[start].timestamp;
  const { timestamp, message } = summaries[0];
  // Step metadata has seconds precision; retain all log digits for ordering within that second.
  const inStep = value => {
    if (!value) return false;
    const second = value.slice(0, 19) + '.000Z';
    return second >= startedAt && second <= completedAt;
  };
  if (!inStep(commandTime) || !inStep(timestamp) || timestamp < commandTime || timestamp > lines[end].timestamp) {
    throw new TypeError('Cronix CI unit output does not match the step time window.');
  }
  const match = /^[ \t]*Tests[ \t]+([1-9]\d*) passed \(([1-9]\d*)\)[ \t]*$/.exec(message);
  if (!match || match[1] !== match[2] || !positiveInteger(Number(match[1]))) {
    throw new TypeError('Invalid Cronix CI unit test total.');
  }
  return Number(match[1]);
}

export function buildCronixCiSnapshot({ run, job, log, publishedAt }) {
  const step = readUnitStep(run, job);
  return buildProfileMetricsSnapshot({
    publishedAt,
    observations: [{
      key: 'cronix.tests_passed',
      environment: 'ci',
      value: readUnitTotal(log, step),
      measuredAt: step.completedAt,
      revision: run.head_sha,
      evidenceId: `gha-${run.id}-${job.id}`,
    }],
  });
}

if (import.meta.main) {
  try {
    const paths = process.argv.slice(2);
    if (paths.length !== 3) throw new TypeError('Expected three local evidence files.');
    const [run, job, log] = paths.map(path => readFileSync(path, 'utf8'));
    const snapshot = buildCronixCiSnapshot({
      run: JSON.parse(run),
      job: JSON.parse(job),
      log,
      publishedAt: new Date().toISOString(),
    });
    console.log(JSON.stringify(snapshot));
  } catch {
    console.error('Could not import Cronix CI evidence. Expected a matching run JSON, job JSON, and job log.');
    process.exitCode = 1;
  }
}
