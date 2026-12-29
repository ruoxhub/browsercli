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

async function diagnoseBaseline(base: string) {
  const prettier = await import('prettier');
  const revision = execFileSync('git', ['merge-base', 'HEAD', base], {
    encoding: 'utf8',
  }).trim();
  const modified = execFileSync(
    'git',
    ['diff', '--name-only', '-z', '--diff-filter=M', revision, '--'],
    {encoding: 'utf8'},
  );
  for (const file of modified.split('\0').filter(Boolean)) {
    try {
      const info = await prettier.getFileInfo(file, {
        ignorePath: ['.gitignore', '.prettierignore'],
      });
      if (info.ignored || !info.inferredParser) continue;
      const original = execFileSync('git', ['show', revision + ':' + file], {
        encoding: 'utf8',
        // ponytail: 单个基线文件限 16 MiB，更大的源码应改用流式读取。
        maxBuffer: 16 * 1024 * 1024,
      });
      const config = await prettier.resolveConfig(file, {editorconfig: true});
      if (!(await prettier.check(original, {...config, filepath: file}))) {
        console.warn(
          `[format baseline] ${base} merge base already fails current Prettier rules: ${file}`,
        );
      }
    } catch (error) {
      console.warn('[format baseline] Cannot check ' + file, error);
    }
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

if (process.argv.includes('--diagnose-baseline')) await diagnoseBaseline(base);

runTool('prettier', [
  '--check',
  '--cache',
  '--ignore-unknown',
  'src',
  'scripts',
  ...files,
]);
if (canLint()) runTool('eslint', ['--cache', '.']);
