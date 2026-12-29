/**
 * @license
 * Copyright 2026 Browser-CLI
 * SPDX-License-Identifier: Apache-2.0
 */
import assert from 'node:assert/strict';
import {it} from 'node:test';

import {compareReports} from '../../../scripts/compare-test-results.js';

const pass = {file: 'tests/page.test.ts', name: 'page > load', status: 'pass'};
const fail = {
  ...pass,
  status: 'fail',
  error: 'worker is busy with job job_abc_123',
};

function compare(before: unknown[], after: unknown[], suite = 'full') {
  const environment = {
    node: '24',
    chrome: '147',
    patchright: '1.59',
    command: 'node --test',
  };
  return compareReports(
    {...environment, suite: 'full', sha: 'sha0', tests: before},
    {...environment, suite, sha: 'sha1', tests: after},
  );
}

it('compares full names within files and normalizes ephemeral job ids', () => {
  const other = {...fail, file: 'tests/another.test.ts'};
  const diff = compare(
    [fail, other],
    [
      {...pass, file: other.file},
      {...fail, error: 'worker is busy with job job_def_456'},
    ],
  );
  assert.equal(diff.regressions, 0);
  assert.equal(diff.existingFailures[0].file, fail.file);
  assert.equal(diff.fixed[0].file, other.file);
  assert.equal(diff.candidate.sha, 'sha1');
});

it('reports changed assertions, missing cases, new failures and skips independently', () => {
  const diff = compare(
    [
      {...fail, error: 'expected 1, got 2'},
      {...pass, name: 'missing'},
      {...fail, name: 'skipped'},
    ],
    [
      {...fail, error: 'expected 1, got 3'},
      {...fail, name: 'new'},
      {...pass, name: 'skipped', status: 'skip'},
    ],
  );
  assert.equal(diff.regressions, 4);
  assert.equal(diff.changedFailures[0].name, pass.name);
  assert.equal(diff.newFailures[0].name, 'new');
  assert.equal(diff.newSkips[0].name, 'skipped');
  assert.equal(diff.missing[0].name, 'missing');
  assert.deepEqual(diff.fixed, []);
});

it('rejects reports from different suites', () => {
  assert.throws(() => compare([pass], [pass], 'extended'), /套件/);
});

it('rejects empty, duplicate and malformed reports', () => {
  for (const tests of [
    [],
    [pass, pass],
    [{...pass, status: 'unknown'}],
    [{...pass, status: 'fail'}],
  ]) {
    assert.throws(() => compare([pass], tests));
  }
});
