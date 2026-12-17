import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { isAbsolute, join, relative, sep } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { JSDOM } from 'jsdom';

import { buildProfileMetricsSnapshot } from './profile-metrics.mjs';

const root = fileURLToPath(new URL('../', import.meta.url));
const smokeSuite = './supabase/functions/chat/local-smoke.test.ts';

class SmokeEvidenceError extends Error {}

function hasNoFailures(element) {
  return element.getAttribute('failures') === '0' &&
    element.getAttribute('errors') === '0' &&
    ['disabled', 'skipped'].every(field => (element.getAttribute(field) ?? '0') === '0');
}

function isElement(element, name) {
  return element?.tagName === name && element.namespaceURI === null;
}

export function readPassedSmokeCases(report) {
  const invalid = new SmokeEvidenceError('Invalid local smoke report.');
  let documentWindow;
  try {
    if (Buffer.isBuffer(report)) report = new TextDecoder('utf-8', { fatal: true }).decode(report);
    if (typeof report !== 'string' || report.includes('<!DOCTYPE')) throw invalid;
    ({ window: documentWindow } = new JSDOM(report, { contentType: 'application/xml' }));
  } catch {
    throw invalid;
  }

  try {
    const suites = documentWindow.document.documentElement;
    if (!isElement(suites, 'testsuites') || suites.getAttribute('name') !== 'deno test' ||
        suites.childElementCount !== 1 || !hasNoFailures(suites)) throw invalid;

    const suite = suites.firstElementChild;
    const count = suite.childElementCount;
    if (!isElement(suite, 'testsuite') || suite.getAttribute('name') !== smokeSuite ||
        !hasNoFailures(suite) || count === 0 || suite.getAttribute('tests') !== String(count) ||
        suites.getAttribute('tests') !== String(count)) throw invalid;

    const names = new Set();
    for (const testcase of suite.children) {
      const name = testcase.getAttribute('name')?.trim();
      if (!isElement(testcase, 'testcase') || !name || names.has(name) ||
          testcase.getAttribute('classname') !== smokeSuite || testcase.childElementCount !== 0 ||
          testcase.hasAttribute('status') ||
          ['failures', 'errors', 'disabled', 'skipped'].some(field =>
            (testcase.getAttribute(field) ?? '0') !== '0')) {
        throw invalid;
      }
      names.add(name);
    }
    return count;
  } finally {
    documentWindow.close();
  }
}

function git(args) {
  const result = spawnSync('git', args, {
    cwd: root, encoding: 'utf8', env: { ...process.env, GIT_OPTIONAL_LOCKS: '0' },
  });
  if (result.error || result.status !== 0) {
    throw new SmokeEvidenceError('Could not verify the Git checkout.');
  }
  return result.stdout;
}

function readCleanRevision() {
  if (git(['status', '--porcelain=v1', '--untracked-files=no', '--ignore-submodules=none'])) {
    throw new SmokeEvidenceError('Local smoke evidence requires a clean tracked checkout.');
  }
  return git(['rev-parse', '--verify', 'HEAD']).trim();
}

function runOfflineSmoke() {
  const tempRoot = realpathSync(tmpdir());
  const fromRepo = relative(realpathSync(root), tempRoot);
  if (!isAbsolute(fromRepo) && fromRepo !== '..' && !fromRepo.startsWith(`..${sep}`)) {
    throw new SmokeEvidenceError('The temporary directory must be outside the repository.');
  }

  const temp = mkdtempSync(join(tempRoot, 'profile-metrics-smoke-'));
  try {
    const reportPath = join(temp, 'smoke.xml');
    const result = spawnSync('npm', [
      'run', '--silent', 'test:smoke:local', '--', '--reporter=dot', `--junit-path=${reportPath}`,
    ], { cwd: root });
    if (result.error || result.status !== 0) {
      throw new SmokeEvidenceError('The offline smoke runner did not complete successfully.');
    }

    try {
      return readFileSync(reportPath);
    } catch {
      throw new SmokeEvidenceError('The offline smoke runner did not produce a readable report.');
    }
  } finally {
    rmSync(temp, { recursive: true, force: true });
  }
}

export function buildLocalSmokeSnapshot({
  readRevision = readCleanRevision,
  runSmoke = runOfflineSmoke,
  now = () => new Date().toISOString(),
} = {}) {
  const revision = readRevision();
  const report = runSmoke();
  const measuredAt = now();
  if (readRevision() !== revision) {
    throw new SmokeEvidenceError('HEAD changed during the offline smoke run.');
  }

  if (!Buffer.isBuffer(report)) throw new SmokeEvidenceError('Invalid local smoke report.');
  const value = readPassedSmokeCases(report);
  return buildProfileMetricsSnapshot({
    publishedAt: now(),
    observations: [{
      key: 'portfolio.rag_smoke_cases_passed',
      environment: 'local-offline',
      value,
      measuredAt,
      revision,
      evidenceId: createHash('sha256').update(report).digest('hex'),
    }],
  });
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    if (process.argv.length !== 2) {
      throw new SmokeEvidenceError('The local smoke evidence command does not accept arguments.');
    }
    console.log(JSON.stringify(buildLocalSmokeSnapshot()));
  } catch (error) {
    console.error(error instanceof SmokeEvidenceError ? error.message : 'Could not assemble local smoke evidence.');
    process.exitCode = 1;
  }
}
