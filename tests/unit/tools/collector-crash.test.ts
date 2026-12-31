/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import assert from 'node:assert/strict';
import {describe, it} from 'node:test';

import {collectCode} from '../../../src/tools/collector.js';
import {
  ensureManifest,
  getManifestMeta,
} from '../../../src/tools/ToolManifest.js';
import {ErrorCodes, ToolError} from '../../../src/utils/errors.js';
import {SessionContext} from '../../../src/worker/SessionContext.js';
import {ToolExecutor} from '../../../src/worker/ToolExecutor.js';
import {ToolResponseAccumulator} from '../../../src/worker/ToolResponse.js';

describe('collect_code without a selected page', () => {
  it('returns an existing file summary offline', async t => {
    await ensureManifest();
    const session = new SessionContext();
    const summary = [
      {url: 'https://example.test/app.js', size: 42, type: 'external'},
    ];
    t.mock.method(
      session.getCodeCollector(),
      'getCollectedFilesSummary',
      () => summary,
    );
    const executor = new ToolExecutor({session});
    const result = (await executor.execute(getManifestMeta('collect_code')!, {
      url: 'https://example.test/',
      returnMode: 'summary',
    })) as {structuredContent: {data: unknown}};
    assert.deepEqual(result.structuredContent.data, {
      summary,
      count: 1,
      returnMode: 'summary',
    });
  });

  it('throws ToolError on thrown browser init failure', async () => {
    const fakeCollector = {
      getCollectedFilesSummary: () => [],
      collect: async () => {
        throw new Error('Browser not initialized');
      },
    };
    await assert.rejects(
      collectCode.handler(
        {page: undefined, params: {url: 'https://example.com'}},
        new ToolResponseAccumulator(),
        {getCodeCollector: () => fakeCollector} as any,
      ),
      (error: any) =>
        error instanceof Error && /Browser not initialized/.test(error.message),
    );
  });

  it('returns null from session.toToolContext().getSelectedPage() and PAGE_REQUIRED from ToolExecutor when unselected', async () => {
    const session = new SessionContext();
    assert.equal(session.toToolContext().getSelectedPage(), null);

    await ensureManifest();
    const meta = getManifestMeta('collect_code');
    assert.ok(meta, 'collect_code metadata should exist');

    const executor = new ToolExecutor({session});
    await assert.rejects(
      executor.execute(meta, {url: 'https://example.com'}),
      (error: unknown) =>
        error instanceof ToolError &&
        error.code === ErrorCodes.PAGE_REQUIRED &&
        error.recovery?.tool === 'select_page',
    );
  });
});
