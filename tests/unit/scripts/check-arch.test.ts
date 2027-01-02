/**
 * @license
 * Copyright 2026 Browser-CLI
 * SPDX-License-Identifier: Apache-2.0
 */

import assert from 'node:assert/strict';
import {execFileSync, spawnSync} from 'node:child_process';
import {cpSync, mkdtempSync, rmSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {it} from 'node:test';

it('Rule D11 rejects worker imports of L3 prerequisites', t => {
  const cwd = mkdtempSync(path.join(tmpdir(), 'check-arch-'));
  t.after(() => rmSync(cwd, {recursive: true, force: true}));
  const env = {...process.env};
  delete env.GIT_DIR;
  delete env.GIT_WORK_TREE;
  delete env.GIT_INDEX_FILE;
  execFileSync('git', ['init', '-q'], {cwd, env});
  cpSync('src', path.join(cwd, 'src'), {recursive: true});
  writeFileSync(
    path.join(cwd, 'src/worker/probe.ts'),
    "import type {Gate} from '../tools/prerequisites/Gate.js';",
  );
  const result = spawnSync(
    process.execPath,
    ['--experimental-strip-types', path.resolve('scripts/check-arch.ts')],
    {cwd, env, encoding: 'utf8'},
  );
  assert.equal(result.status, 1, result.stdout + result.stderr);
  assert.ok(
    result.stderr.includes(
      'D11: src/worker/probe.ts:1 -> src/tools/prerequisites/Gate.ts',
    ),
    result.stderr,
  );
});
