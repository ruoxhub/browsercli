/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */
import assert from 'node:assert';
import {describe, it} from 'node:test';
import {promisify} from 'node:util';
import {gzip} from 'node:zlib';

const gzipAsync = promisify(gzip);

const runPerf = process.env.RUN_PERF_TESTS === 'true';

describe('Performance Tests', {skip: !runPerf}, () => {
  it('collector/compressor handles large payload efficiently', async () => {
    const payload = 'const a=1;'.repeat(30000);
    const start = Date.now();
    const compressed = await gzipAsync(Buffer.from(payload, 'utf-8'));
    const elapsed = Date.now() - start;
    assert.ok(compressed.length > 0);
    assert.ok(elapsed < 4000);
  });
});
