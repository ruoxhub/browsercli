/**
 * @license
 * Copyright 2026 Browser-CLI
 * SPDX-License-Identifier: Apache-2.0
 */

import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import {mkdtempSync, rmSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {it} from 'node:test';

import {
  assertCoverage,
  assertRun,
  browserPaths,
  inspectBrowser,
} from '../../../scripts/browser-tests.js';

it('rejects unassigned and deleted browser test files', () => {
  assert.throws(
    () => assertCoverage(['tests/e2e/new.test.ts'], []),
    /new.test.ts/,
  );
  assert.throws(() => assertCoverage([], ['old.test.ts']), /old.test.ts/);
  assert.doesNotThrow(() => assertCoverage(['a'], ['a']));
});

it('checks each requested browser and rejects an empty matrix', () => {
  assert.throws(() => browserPaths('matrix', [], ''), /CHROME_PATH/);
  assert.deepEqual(browserPaths('matrix', ['one', 'two'], 'default'), [
    'one',
    'two',
  ]);
  assert.deepEqual(browserPaths('extended', [], 'one'), ['one']);
  assert.equal(inspectBrowser('/missing/browsercli/chrome').chrome, null);
  assert.equal(inspectBrowser(process.execPath).chrome, null);
});

it('rejects files that contain no runnable tests', () => {
  assert.throws(() => assertRun(['a'], []), /a/);
  assert.throws(
    () => assertRun(['a'], [{file: 'a', name: 'skipped', status: 'skip'}]),
    /a/,
  );
  assert.doesNotThrow(() =>
    assertRun(['a'], [{file: 'a', name: 'ran', status: 'pass'}]),
  );
});

it('records nested test names, skips and causes through the Node reporter', t => {
  const dir = mkdtempSync(path.join(tmpdir(), 'browser-tests-'));
  t.after(() => rmSync(dir, {recursive: true, force: true}));
  const file = path.join(dir, 'sample.test.mjs');
  writeFileSync(
    file,
    [
      "import {describe,it} from 'node:test';",
      "describe('suite',()=>{",
      "it('ok',()=>{});",
      "it.skip('later',()=>{});",
      "it('broken',()=>{throw new Error('a'.repeat(2000)+' expected failure')});",
      '});',
    ].join('\n'),
  );
  const child = spawnSync(
    process.execPath,
    ['--test', '--test-reporter=./build/scripts/browser-tests.js', file],
    {encoding: 'utf8', env: {...process.env, NODE_TEST_CONTEXT: undefined}},
  );
  assert.equal(child.status, 1, child.stderr);
  const tests = JSON.parse(child.stdout);
  assert.deepEqual(
    tests.map(({name, status}) => [name, status]),
    [
      ['suite > ok', 'pass'],
      ['suite > later', 'skip'],
      ['suite > broken', 'fail'],
    ],
  );
  assert.equal(tests[2].error, 'a'.repeat(2000) + ' expected failure');
});
