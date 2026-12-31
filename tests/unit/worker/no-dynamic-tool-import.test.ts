/**
 * @license
 * Copyright 2026 Browser-CLI
 * SPDX-License-Identifier: Apache-2.0
 */
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import path from 'node:path';
import {describe, it} from 'node:test';

describe('no dynamic tool import fallback', () => {
  for (const relPath of [
    'src/tools/ToolManifest.ts',
    'src/worker/ToolExecutor.ts',
  ]) {
    it(`${relPath} contains no runtime import() fallback`, () => {
      const source = readFileSync(
        path.resolve(process.cwd(), relPath),
        'utf-8',
      );
      assert.equal(
        /\bawait\s+import\s*\(/.test(source),
        false,
        `${relPath} must resolve tools from STATIC_TOOL_HANDLERS only`,
      );
    });
  }
});
