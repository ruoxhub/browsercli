/**
 * @license
 * Copyright 2026 Browser-CLI
 * SPDX-License-Identifier: Apache-2.0
 */

import assert from 'node:assert';
import {execFileSync, spawnSync} from 'node:child_process';
import {mkdirSync, mkdtempSync, rmSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {it} from 'node:test';

it('reports existing format debt separately and still fails on new violations', t => {
  const cwd = mkdtempSync(path.join(tmpdir(), 'check-format-'));
  t.after(() => rmSync(cwd, {recursive: true, force: true}));
  const env: NodeJS.ProcessEnv = {...process.env, VERIFY_BASE: 'HEAD'};
  delete env.GIT_DIR;
  delete env.GIT_WORK_TREE;
  delete env.GIT_INDEX_FILE;
  const git = (...args: string[]) => execFileSync('git', args, {cwd, env});
  const write = (file: string, text: string) =>
    writeFileSync(path.join(cwd, file), text);
  git('init', '-q');
  mkdirSync(path.join(cwd, 'src'));
  mkdirSync(path.join(cwd, 'scripts'));
  write('.prettierignore', 'src/ignored.ts\n');
  write('src/ignored.ts', 'const a=0');
  write('src/old file.ts', 'const a=0');
  write('scripts/clean.ts', 'const a = 0;\n');
  git('add', '.');
  git(
    '-c',
    'user.name=test',
    '-c',
    'user.email=test@example.com',
    '-c',
    'commit.gpgsign=false',
    'commit',
    '-qm',
    'base',
  );
  write('src/old file.ts', 'const a = 1;\n');
  write('src/ignored.ts', 'const a=1');
  write('scripts/clean.ts', 'const a=1');
  write('src/new.ts', 'const a=1');
  git('add', '.');
  const result = spawnSync(
    process.execPath,
    [
      '--experimental-strip-types',
      path.resolve('scripts/check-format.ts'),
      '--diagnose-baseline',
    ],
    {cwd, encoding: 'utf8', env},
  );
  assert.equal(result.status, 1, result.stderr);
  assert.match(result.stderr, /clean\.ts/);
  const reports = result.stderr
    .split('\n')
    .filter(line => line.startsWith('[format baseline]'));
  assert.deepStrictEqual(reports, [
    '[format baseline] HEAD merge base already fails current Prettier rules: src/old file.ts',
  ]);
});
