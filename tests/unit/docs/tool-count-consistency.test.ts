/**
 * @license
 * Copyright 2026 Browser-CLI
 * SPDX-License-Identifier: Apache-2.0
 */
import assert from 'node:assert/strict';
import {readFile, readdir} from 'node:fs/promises';
import path from 'node:path';
import {describe, it} from 'node:test';

const repoRoot = process.cwd();

interface CountPattern {
  label: string;
  pattern: RegExp;
  /** 期望值来源：manifest 总数，或某个 profile 的工具数。 */
  expect: 'total' | 'workflow' | 'full' | 'sessionVisible';
  /** 只在 tests/e2e 下生效（unit 里有同名变量的合成注册表）。 */
  e2eOnly?: boolean;
}

const COUNT_PATTERNS: readonly CountPattern[] = [
  {
    label: 'manifest.count',
    pattern: /manifest\.count,\s*(\d+)/g,
    expect: 'total',
  },
  {
    label: 'manifest.tools.length',
    pattern: /manifest\.tools\.length,\s*(\d+)/g,
    expect: 'total',
  },
  {
    label: 'STATIC_TOOL_HANDLERS keys',
    pattern: /Object\.keys\(STATIC_TOOL_HANDLERS\)\.length,\s*(\d+)/g,
    expect: 'total',
  },
  {
    label: 'exposes N tools',
    pattern: /exposes\s+(\d+)\s+tools/g,
    expect: 'total',
  },
  {
    label: 'exactly N tools',
    pattern: /exactly\s+(\d+)\s+tools/g,
    expect: 'total',
  },
  {
    label: 'full profile (N tools)',
    pattern: /full profile\s*\(\s*(\d+)\s*tools/g,
    expect: 'total',
  },
  {
    label: 'README 内置 N 个工具',
    pattern: /内置\s*(\d+)\s*个[^|，。]{0,20}工具/g,
    expect: 'total',
  },
  {
    label: 'README N 个核心能力工具',
    pattern: /(\d+)\s*个核心能力工具/g,
    expect: 'total',
  },
  {
    label: 'workflowTools.length',
    pattern: /workflowTools\.length,\s*(\d+)/g,
    expect: 'workflow',
    e2eOnly: true,
  },
  {
    label: 'fullTools.length',
    pattern: /fullTools\.length,\s*(\d+)/g,
    expect: 'full',
    e2eOnly: true,
  },
  {
    label: 'README workflow 行',
    pattern: /\|\s*`workflow`[^|]*\|\s*(\d+)\s*\|/g,
    expect: 'workflow',
  },
  // full 会话暴露全部工具，所以 README 的 full 行是总数，不是 manifest 里 full 标记数。
  {
    label: 'README full 行',
    pattern: /\|\s*`full`[^|]*\|\s*(\d+)\s*\|/g,
    expect: 'total',
  },
];

/**
 * e2e 里断言的是"当前会话 profile 下 tools.list 的长度"，变量名不体现 profile
 * （toolsRes / listed / listRes），因此只要求它等于 manifest 中某个 profile 的
 * 真实工具数。unit 里的 `tools.length` 断言（如 ToolRegistry.test.ts 的合成注册表）
 * 不适用，故此规则仅扫描 tests/e2e。
 */
const E2E_PROFILE_PATTERNS: readonly CountPattern[] = [
  {
    label: 'session tools.list length',
    pattern: /(?:toolsRes|listed|listRes)\.tools\.length,\s*(\d+)/g,
    expect: 'sessionVisible',
  },
];

async function collectFiles(
  dir: string,
  out: string[] = [],
): Promise<string[]> {
  for (const entry of await readdir(dir, {withFileTypes: true})) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) await collectFiles(full, out);
    else if (/\.(ts|md)$/.test(entry.name)) out.push(full);
  }
  return out;
}

async function manifestCounts(): Promise<Record<string, number>> {
  const manifest = JSON.parse(
    await readFile(
      path.join(repoRoot, 'build/src/tools/tools-manifest.json'),
      'utf8',
    ),
  ) as {count: number; tools: Array<{profile?: string}>};
  const counts: Record<string, number> = {total: manifest.count};
  for (const tool of manifest.tools) {
    const profile = tool.profile ?? 'workflow';
    counts[profile] = (counts[profile] ?? 0) + 1;
  }
  return counts;
}

function isStale(
  found: number,
  expect: CountPattern['expect'],
  counts: Record<string, number>,
): boolean {
  if (expect === 'sessionVisible') {
    return !Object.values(counts).some(value => value === found);
  }
  return found !== counts[expect];
}

describe('hardcoded tool counts', () => {
  it('never drift from build/src/tools/tools-manifest.json', async () => {
    const counts = await manifestCounts();
    const e2eFiles = await collectFiles(path.join(repoRoot, 'tests/e2e'));
    const files = [
      ...(await collectFiles(path.join(repoRoot, 'tests'))),
      path.join(repoRoot, 'README.md'),
    ];

    const stale: string[] = [];
    let checked = 0;

    for (const file of files) {
      const text = await readFile(file, 'utf8');
      const isE2e = e2eFiles.includes(file);
      const patterns = [
        ...COUNT_PATTERNS.filter(entry => isE2e || !entry.e2eOnly),
        ...(isE2e ? E2E_PROFILE_PATTERNS : []),
      ];
      for (const {label, pattern, expect} of patterns) {
        for (const match of text.matchAll(pattern)) {
          checked += 1;
          const found = Number(match[1]);
          if (!isStale(found, expect, counts)) continue;
          const line = text.slice(0, match.index).split('\n').length;
          stale.push(
            `${path.relative(repoRoot, file)}:${line} [${label}] ${found} !== ${JSON.stringify(counts)}`,
          );
        }
      }
    }

    assert.ok(
      checked > 0,
      'expected to find at least one hardcoded tool count to guard',
    );
    assert.deepEqual(
      stale,
      [],
      `stale tool counts (manifest = ${JSON.stringify(counts)})`,
    );
  });
});
