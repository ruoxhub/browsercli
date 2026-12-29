/**
 * @license
 * Copyright 2026 Browser-CLI
 * SPDX-License-Identifier: Apache-2.0
 */
import {readFileSync} from 'node:fs';
import {pathToFileURL} from 'node:url';

import {z} from 'zod';

const text = z.string().trim().min(1);
const testCase = z.object({
  file: text,
  name: text,
  status: z.enum(['pass', 'fail', 'skip']),
  error: text.optional(),
});
const report = z.object({
  sha: text,
  node: text,
  chrome: text,
  patchright: text,
  command: text,
  suite: text,
  tests: z.array(testCase).min(1),
});

type TestCase = z.infer<typeof testCase>;

function indexReport(input: unknown) {
  const {tests, ...metadata} = report.parse(input);
  const cases = new Map<string, TestCase>();
  for (const test of tests) {
    if (test.status === 'fail' && !test.error)
      throw new Error('缺少失败原因 ' + test.name);
    const key = JSON.stringify([test.file.replaceAll('\\', '/'), test.name]);
    if (cases.has(key)) throw new Error('重复用例 ' + key);
    cases.set(key, test);
  }
  return {metadata, cases};
}

// Normalize per-run identifiers without losing assertion values or error codes.
function failureReason(message: string) {
  return message
    .replace(/\bjob_[a-z0-9]+_[a-z0-9]+\b/gi, 'job_<id>')
    .replace(/\bbcli-e2e-([\w-]+)-[\da-z]{6}(?=[/\\])/gi, 'bcli-e2e-$1-<id>')
    .replace(/\b(127\.0\.0\.1|localhost):\d+\b/g, '$1:<port>')
    .replace(/\r\n/g, '\n');
}

export function compareReports(before: unknown, after: unknown) {
  const baseline = indexReport(before);
  const candidate = indexReport(after);
  if (baseline.metadata.suite !== candidate.metadata.suite)
    throw new Error('测试套件不一致');
  const newFailures: TestCase[] = [];
  const existingFailures: TestCase[] = [];
  const changedFailures: Array<TestCase & {previousError: string}> = [];
  const newSkips: TestCase[] = [];
  const fixed: TestCase[] = [];
  for (const [key, current] of candidate.cases) {
    const prior = baseline.cases.get(key);
    baseline.cases.delete(key);
    if (current.status === 'fail') {
      if (prior?.status !== 'fail') newFailures.push(current);
      else if (failureReason(prior.error) === failureReason(current.error))
        existingFailures.push(current);
      else changedFailures.push({...current, previousError: prior.error});
    } else if (current.status === 'skip' && prior?.status !== 'skip') {
      newSkips.push(current);
    } else if (current.status === 'pass' && prior?.status === 'fail') {
      fixed.push(current);
    }
  }
  const missing = [...baseline.cases.values()];
  const regressions =
    newFailures.length +
    changedFailures.length +
    newSkips.length +
    missing.length;
  return {
    baseline: baseline.metadata,
    candidate: candidate.metadata,
    regressions,
    newFailures,
    existingFailures,
    changedFailures,
    fixed,
    newSkips,
    missing,
  };
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  try {
    const args = process.argv.slice(2);
    if (args.length !== 2)
      throw new Error(
        'Usage: npm run compare:test-results -- baseline.json candidate.json',
      );
    const [baseline, candidate] = args.map(file =>
      JSON.parse(readFileSync(file, 'utf8')),
    );
    const diff = compareReports(baseline, candidate);
    console.log(JSON.stringify(diff, null, 2));
    if (diff.regressions) process.exitCode = 1;
  } catch (error) {
    console.error('报告对照失败', error.message);
    process.exitCode = 1;
  }
}
