/**
 * @license
 * Copyright 2026 Browser-CLI
 * SPDX-License-Identifier: Apache-2.0
 */

import {execFileSync, spawnSync} from 'node:child_process';
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  writeFileSync,
} from 'node:fs';
import {createRequire} from 'node:module';
import path from 'node:path';
import type {TestEvent} from 'node:test/reporters';
import {pathToFileURL} from 'node:url';

// Run whole files to catch interactions between tests sharing a browser session.
const extended = [
  'tests/e2e/tier1/logpoint-mappings.test.ts',
  'tests/e2e/tier1/tools-browser-dom-input.test.ts',
  'tests/e2e/tier1/tools-re-network-debug.test.ts',
  'tests/e2e/tier2/page-capabilities.test.ts',
  'tests/integration/browserTargetInspector.integration.test.ts',
];
const full = [
  ...extended,
  'tests/unit/tools/locatorE2e.test.ts',
  'tests/e2e/tier1/cli-lifecycle-config.test.ts',
  'tests/e2e/tier1/ipc-and-worker.test.ts',
  'tests/e2e/tier1/tools-control-hints.test.ts',
  'tests/e2e/tier1/tools-observe-readback.test.ts',
  'tests/e2e/tier2/cli-ipc-boundaries.test.ts',
  'tests/e2e/tier2/tool-input-boundaries.test.ts',
  'tests/e2e/tier3/workflows-pairwise.test.ts',
  'tests/integration/browsercli-reliability.integration.test.ts',
  'tests/integration/daemonSocket.integration.test.ts',
  'tests/integration/jshook-e2e.integration.test.ts',
  'tests/integration/persistentHooks.integration.test.ts',
  'tests/integration/scriptSourceRecovery.integration.test.ts',
  'tests/integration/tool-categories.integration.test.ts',
];

export function assertCoverage(discovered: string[], registered: string[]) {
  const missing = discovered.filter(file => !registered.includes(file));
  const stale = registered.filter(file => !discovered.includes(file));
  if (missing.length || stale.length)
    throw new Error(
      '未登记的浏览器测试 ' +
        JSON.stringify(missing) +
        '，登记失效 ' +
        JSON.stringify(stale),
    );
}

function checkSuites() {
  const files = readdirSync('tests', {recursive: true, encoding: 'utf8'})
    .filter(file => file.endsWith('.test.ts'))
    .map(file => 'tests/' + file.split(path.sep).join('/'))
    .filter(
      file =>
        file.startsWith('tests/e2e/') ||
        file.startsWith('tests/integration/') ||
        /process\.env\.RUN_(?:BROWSER|E2E)_TESTS/.test(
          readFileSync(file, 'utf8'),
        ),
    );
  assertCoverage(files, [
    ...full,
    // BrowserManager's standalone unit and property suites run through their own entry points.
    'tests/unit/browser/BrowserManager.test.ts',
    'tests/property/browser-manager.property.test.ts',
  ]);
}

function version(binary: string, flag: string) {
  const result = spawnSync(binary, [flag], {encoding: 'utf8', timeout: 10000});
  return result.status === 0
    ? result.stdout.split(/\r?\n/)[0].trim() || null
    : null;
}

export function inspectBrowser(browserPath: string) {
  const require = createRequire(import.meta.url);
  const chrome = browserPath ? version(browserPath, '--version') : null;
  return {
    browserPath,
    chrome: chrome && /chrome|chromium|edge/i.test(chrome) ? chrome : null,
    node: process.version,
    patchright: require('patchright/package.json').version as string,
    ffmpeg: version('ffmpeg', '-version'),
    ffprobe: version('ffprobe', '-version'),
    display: process.env.DISPLAY || process.env.WAYLAND_DISPLAY || null,
  };
}

export function browserPaths(mode: string, paths: string[], single: string) {
  if (mode !== 'matrix' && paths.length)
    throw new Error('多浏览器路径请使用 test:browser:matrix');
  const requested = paths.length ? paths : [single];
  if (requested.some(file => !file.trim()))
    throw new Error('请设置 CHROME_PATH 或传入浏览器路径');
  return requested;
}

interface Result {
  file: string;
  name: string;
  status: 'pass' | 'skip' | 'fail';
  error?: string;
}

// The node:test reporter emits an array only after all events have been consumed.
export default async function* report(events: AsyncIterable<TestEvent>) {
  const names: string[] = [];
  const results: Result[] = [];
  for await (const {type, data} of events) {
    if (type === 'test:start') names[data.nesting] = data.name;
    if (type !== 'test:pass' && type !== 'test:fail') continue;
    const error = 'error' in data.details ? data.details.error : undefined;
    const skipped = Boolean(data.skip || data.todo);
    if (
      data.details.type === 'suite' &&
      !skipped &&
      (!error ||
        ('failureType' in error && error.failureType === 'subtestsFailed'))
    )
      continue;
    if (!data.file || (data.name === data.file && !error)) continue;
    const file = path
      .relative('build', data.file)
      .split(path.sep)
      .join('/')
      .replace(/\.js$/, '.ts');
    const name = [
      ...names.slice(0, data.nesting),
      data.name === data.file ? file : data.name,
    ].join(' > ');
    results.push({
      file,
      name,
      status: skipped ? 'skip' : error ? 'fail' : 'pass',
      error: error?.message || error?.name,
    });
  }
  yield JSON.stringify(results);
}

export function assertRun(files: string[], tests: Result[]) {
  const ran = new Set(
    tests.filter(test => test.status !== 'skip').map(test => test.file),
  );
  const missing = files.filter(file => !ran.has(file));
  if (!tests.length || missing.length)
    throw new Error('测试未执行或全部跳过 ' + missing.join(', '));
}

function runBrowser(mode: string, browserPath: string, output: string) {
  const environment = inspectBrowser(browserPath);
  console.log(JSON.stringify(environment));
  if (!environment.chrome || !environment.ffmpeg || !environment.ffprobe)
    throw new Error('请检查 Chrome、FFmpeg、FFprobe 版本');
  const suite = mode === 'full' ? 'full' : 'extended';
  const files = suite === 'full' ? full : extended;
  const args = [
    '--require',
    './build/tests/setup.js',
    '--test',
    '--test-force-exit',
    '--test-concurrency=1',
    '--test-timeout=120000',
    '--test-reporter=spec',
    '--test-reporter-destination=stderr',
    '--test-reporter=./build/scripts/browser-tests.js',
    '--test-reporter-destination=stdout',
    ...files.map(file => 'build/' + file.replace(/\.ts$/, '.js')),
  ];
  const sha = execFileSync('git', ['rev-parse', 'HEAD'], {
    encoding: 'utf8',
  }).trim();
  const child = spawnSync(process.execPath, args, {
    env: {
      ...process.env,
      CHROME_PATH: browserPath,
      RUN_BROWSER_TESTS: 'true',
      RUN_E2E_TESTS: 'true',
      BROWSERCLI_E2E_BROWSER_URL: '',
    },
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'inherit'],
    maxBuffer: 8 * 1024 * 1024,
  });
  if (child.error) throw child.error;
  const tests: Result[] = JSON.parse(child.stdout);
  const command = ['node', ...args].join(' ');
  writeFileSync(
    output,
    JSON.stringify({sha, suite, ...environment, command, tests}, null, 2) +
      '\n',
  );
  console.log('测试报告 ' + output);
  assertRun(files, tests);
  return child.status === 0 && tests.every(test => test.status !== 'fail');
}

function main() {
  const [mode, ...paths] = process.argv.slice(2);
  const chrome =
    process.env.CHROME_PATH || process.env.BROWSER_EXECUTABLE_PATH || '';
  if (mode === 'doctor') {
    const info = inspectBrowser(chrome);
    console.log(JSON.stringify(info, null, 2));
    if (!info.chrome || !info.ffmpeg || !info.ffprobe) process.exitCode = 1;
    return;
  }
  checkSuites();
  if (mode === 'check') return;
  if (!['extended', 'full', 'matrix'].includes(mode))
    throw new Error('未知浏览器测试入口');
  const browsers = browserPaths(mode, paths, chrome);
  const base = 'artifacts/tasks/browser-tests';
  mkdirSync(base, {recursive: true});
  const directory = mkdtempSync(path.join(base, mode + '-' + Date.now() + '-'));
  for (const [index, file] of browsers.entries()) {
    try {
      const output = path.join(directory, String(index + 1) + '.json');
      if (!runBrowser(mode, path.resolve(file), output)) process.exitCode = 1;
    } catch (error) {
      console.error(file, error.message);
      process.exitCode = 1;
    }
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href)
  main();
