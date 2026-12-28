/**
 * @license
 * Copyright 2026 Browser-CLI
 * SPDX-License-Identifier: Apache-2.0
 */

import assert from 'node:assert/strict';
import {readFileSync, readdirSync, statSync} from 'node:fs';
import path from 'node:path';
import {describe, it} from 'node:test';

function collectSourceFiles(dir: string): string[] {
  const results: string[] = [];
  const entries = readdirSync(dir);
  for (const entry of entries) {
    const fullPath = path.join(dir, entry);
    const stat = statSync(fullPath);
    if (stat.isDirectory()) {
      results.push(...collectSourceFiles(fullPath));
    } else if (
      entry.endsWith('.ts') &&
      !entry.endsWith('.test.ts') &&
      !entry.endsWith('.d.ts')
    ) {
      results.push(fullPath);
    }
  }
  return results;
}

describe('Tool Failure Contract', () => {
  it('statically guarantees zero prohibited failure-return shapes in tool implementations', () => {
    const toolsDir = path.resolve(process.cwd(), 'src/tools');
    const sourceFiles = collectSourceFiles(toolsDir);
    const violations: Array<{file: string; match: string}> = [];

    // Files that are allowed to define success type properties or helpers, if any (must be strictly justified)
    const allowedExemptions = new Set<string>([
      // No exemptions in end state
    ]);

    const prohibitedPatterns = [
      /\bsuccess\s*:\s*false\b/,
      /\bisError\s*:\s*true\b/,
    ];

    for (const file of sourceFiles) {
      const relPath = path.relative(toolsDir, file).replace(/\\/g, '/');
      if (allowedExemptions.has(relPath)) continue;

      const content = readFileSync(file, 'utf-8');
      for (const pattern of prohibitedPatterns) {
        if (pattern.test(content)) {
          violations.push({file: relPath, match: pattern.source});
        }
      }
    }

    assert.deepEqual(
      violations,
      [],
      `Found ${violations.length} files with prohibited failure return shapes:\n` +
        violations.map(v => `  - ${v.file} (matched ${v.match})`).join('\n'),
    );
  });
});
