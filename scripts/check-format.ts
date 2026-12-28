/**
 * @license
 * Copyright 2026 Browser-CLI
 * SPDX-License-Identifier: Apache-2.0
 */

import {execFileSync, spawnSync} from 'node:child_process';
import {createRequire} from 'node:module';
import {release} from 'node:os';
import path from 'node:path';

const require = createRequire(import.meta.url);

function runTool(name: string, args: string[]) {
  const manifest = require.resolve(`${name}/package.json`);
  const {bin} = require(manifest);
  const cli = typeof bin === 'string' ? bin : bin[name];
  const result = spawnSync(
    process.execPath,
    [path.resolve(path.dirname(manifest), cli), ...args],
    {stdio: 'inherit'},
  );
  if (result.error) throw result.error;
  if (result.status !== 0) process.exit(result.status ?? 1);
}

// A Windows dependency tree mounted in WSL may lack the Linux resolver.
function canLint(): boolean {
  if (process.env.CI || !/microsoft/i.test(release())) return true;
  try {
    require('unrs-resolver');
    return true;
  } catch (error) {
    if (!(error instanceof Error && /native binding/i.test(error.message)))
      throw error;
    console.warn('Missing Linux resolver in WSL. Run ESLint on the host.');
    return false;
  }
}

const base =
  process.env.VERIFY_BASE ||
  (spawnSync('git', ['rev-parse', '--verify', '--quiet', 'origin/main'])
    .status === 0
    ? 'origin/main'
    : 'HEAD');
const changed = execFileSync(
  'git',
  [
    'diff',
    '--name-only',
    '-z',
    '--diff-filter=ACMRT',
    '--merge-base',
    base,
    '--',
  ],
  {encoding: 'utf8'},
);
const added = execFileSync(
  'git',
  ['ls-files', '-z', '--others', '--exclude-standard', '--', 'tests'],
  {encoding: 'utf8'},
);
const files = (changed + added)
  .split('\0')
  .filter(file => file && !/^(src|scripts)\//.test(file))
  .map(file => './' + file);

runTool('prettier', [
  '--check',
  '--cache',
  '--ignore-unknown',
  'src',
  'scripts',
  ...files,
]);
if (canLint()) runTool('eslint', ['--cache', '.']);
