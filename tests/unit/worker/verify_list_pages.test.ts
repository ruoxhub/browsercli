/**
 * @license
 * Copyright 2026 JSReverser-MCP
 * SPDX-License-Identifier: Apache-2.0
 */

import assert from 'node:assert';
import {describe, it} from 'node:test';

import {listPages} from '../../../src/tools/navigation.js';
import {SessionContext} from '../../../src/worker/SessionContext.js';
import {ToolResponseAccumulator} from '../../../src/worker/ToolResponse.js';

describe('listPages tool local verification', () => {
  it('handles empty pages without throwing unhandled error', async () => {
    const session = new SessionContext();
    const context = session.toToolContext();
    const response = new ToolResponseAccumulator();

    await listPages.handler({params: {}}, response, context);
    const result = response.toJSON();

    assert.ok(result.structuredContent);
    const structured = result.structuredContent as {
      success: boolean;
      message: string;
      tooltype: string;
      data: {
        pageInfos: unknown[];
        selectedPageId: string | null;
      };
    };
    assert.strictEqual(structured.success, true);
    assert.match(structured.message, /当前没有打开的页面/);
    assert.strictEqual(structured.tooltype, 'list_pages');
    assert.ok(Array.isArray(structured.data.pageInfos));
    assert.strictEqual(structured.data.pageInfos.length, 0);
    assert.strictEqual(structured.data.selectedPageId, null);
  });

  it('reports normal empty message when browser is connected but has no pages', async () => {
    const session = new SessionContext();
    const fakeBrowser = {
      isConnected: () => true,
      once: () => undefined,
    };
    const fakeContext = {
      pages: () => [],
      on: () => undefined,
      off: () => undefined,
    };
    session.setBrowser(fakeBrowser as never);
    session.setContext(fakeContext as never);

    const context = session.toToolContext();
    const response = new ToolResponseAccumulator();

    await listPages.handler({params: {}}, response, context);
    const result = response.toJSON();

    assert.ok(result.structuredContent);
    const structured = result.structuredContent as {
      success: boolean;
      message: string;
      data: {
        browserConnected?: boolean;
        pageInfos: unknown[];
      };
    };
    assert.strictEqual(structured.success, true);
    assert.strictEqual(structured.message, '当前没有打开的页面。');
    assert.strictEqual(structured.data.browserConnected, true);
    assert.strictEqual(structured.data.pageInfos.length, 0);
  });
});
