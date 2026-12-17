import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { test } from 'node:test';

import { buildLocalSmokeSnapshot, readPassedSmokeCases } from './profile-metrics-smoke.mjs';

const suite = './supabase/functions/chat/local-smoke.test.ts';
const testcase = name => `<testcase name="${name}" classname="${suite}"/>`;
const report = (cases = ['First', 'Second', 'Third'].map(testcase).join(''), count = 3) =>
  `<testsuites name="deno test" tests="${count}" failures="0" errors="0">
    <testsuite name="${suite}" tests="${count}" disabled="0" errors="0" failures="0">
      ${cases}
    </testsuite>
  </testsuites>`;

test('counts passing cases from the one expected suite', () => {
  assert.equal(readPassedSmokeCases(report()), 3);
  assert.equal(readPassedSmokeCases(report(testcase('Only one'), 1)), 1);
});

test('rejects malformed, wrong-scope and non-passing reports', () => {
  const xml = report();
  const invalidReports = {
    malformed: xml.slice(0, -1),
    'invalid UTF-8': Buffer.from(xml.replace('name="Second"', 'name="\xFF"'), 'latin1'),
    doctype: '<!DOCTYPE testsuites>' + xml,
    'wrong suite': xml.replace('local-smoke.test.ts', 'local-load.test.ts'),
    'multiple suites': xml.replace('</testsuites>', '<testsuite/></testsuites>'),
    'wrong testcase class': xml.replace(`classname="${suite}"`, 'classname="other"'),
    'zero cases': report('', 0),
    'mismatched root count': xml.replace('tests="3"', 'tests="2"'),
    'mismatched case count': report(testcase('Only one')),
    'failed suite': xml.replace('failures="0"', 'failures="1"'),
    'suite with errors': xml.replace('errors="0"', 'errors="1"'),
    'disabled suite': xml.replace('disabled="0"', 'disabled="1"'),
    'skipped suite': xml.replace('disabled="0"', 'disabled="0" skipped="1"'),
    'duplicate names': xml.replace('name="Second"', 'name="First"'),
    'missing name': xml.replace('name="Second"', ''),
    'empty name': xml.replace('name="Second"', 'name=" "'),
    'not-run status': xml.replace('name="Second"', 'name="Second" status="notrun"'),
    ...Object.fromEntries(['failure', 'error', 'skipped', 'disabled'].map(status => [
      `${status} testcase`, xml.replace('/>', `><${status}/></testcase>`),
    ])),
  };
  for (const [label, invalidReport] of Object.entries(invalidReports)) {
    assert.throws(() => readPassedSmokeCases(invalidReport), /Invalid local smoke report/, label);
  }
});

test('pins exactly one local metric to the revision and unmodified report bytes', () => {
  const revision = 'a'.repeat(40);
  const bytes = Buffer.from(report());
  const measuredAt = '2026-12-17T08:00:00.000Z';
  const publishedAt = '2026-12-17T08:00:00.003Z';
  const times = [measuredAt, publishedAt];
  const calls = [];
  const snapshot = buildLocalSmokeSnapshot({
    readRevision: () => { calls.push('git'); return revision; },
    runSmoke: () => { calls.push('smoke'); return bytes; },
    now: () => { calls.push('clock'); return times.shift(); },
  });
  assert.deepEqual(calls, ['git', 'smoke', 'clock', 'git', 'clock']);
  assert.deepEqual(snapshot, {
    version: 'v1', publishedAt,
    metrics: [{
      key: 'portfolio.rag_smoke_cases_passed', value: 3, environment: 'local-offline',
      unit: 'cases', sample: 'portfolio-local-rag-smoke-suite', status: 'verified',
      measuredAt, revision, evidenceId: createHash('sha256').update(bytes).digest('hex'),
    }],
  });
});

test('fails closed if the tree is dirty before or after smoke, HEAD moves, or the runner fails', () => {
  const revision = 'a'.repeat(40);
  const rejected = [
    [() => { throw Error('dirty'); }, () => assert.fail('must not run smoke'), /dirty/],
    [() => revision, () => { throw Error('runner failed'); }, /runner failed/],
    [() => revision, () => Buffer.from(''), /Invalid local smoke report/],
    [() => revision, () => null, /Invalid local smoke report/],
  ];
  for (const nextRevision of [() => 'b'.repeat(40), () => { throw Error('dirty after'); }]) {
    let first = true;
    rejected.push([
      () => { if (!first) return nextRevision(); first = false; return revision; },
      () => Buffer.from(report()),
      /HEAD changed|dirty after/,
    ]);
  }
  for (const [readRevision, runSmoke, message] of rejected) {
    assert.throws(() => buildLocalSmokeSnapshot({ readRevision, runSmoke }), message);
  }
});
