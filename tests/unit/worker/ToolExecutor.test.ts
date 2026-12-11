/**
 * @license
 * Copyright 2026 Browser-CLI
 * SPDX-License-Identifier: Apache-2.0
 */

import assert from 'node:assert/strict';
import {mkdtempSync, readFileSync, rmSync} from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {describe, it} from 'node:test';

import type {Page} from 'patchright';

import {ToolCategory} from '../../../src/tools/categories.js';
import {
  definePageTool,
  type AnyToolDefinition,
} from '../../../src/tools/ToolDefinition.js';
import type {ToolMeta} from '../../../src/tools/tools-meta.js';
import {createToolError, ErrorCodes, ToolError} from '../../../src/utils/errors.js';
import {SessionContext} from '../../../src/worker/SessionContext.js';
import {ToolExecutor} from '../../../src/worker/ToolExecutor.js';
import {ToolResultRecorder} from '../../../src/worker/ToolResponse.js';

const MODULE_PATH = './tool-executor-test-fixtures.js';

function makeMeta(
  name: string,
  overrides: Partial<ToolMeta> = {},
): ToolMeta {
  return {
    name,
    description: '',
    schema: {},
    argSpecs: {},
    modulePath: MODULE_PATH,
    handlerName: name,
    callMode: 'defineTool',
    ...overrides,
  } as ToolMeta;
}

function createMockCdpPage() {
  const cdpListeners = new Map<string, Array<(params: unknown) => void>>();
  const cdpClient = {
    on: (event: string, listener: (params: unknown) => void) => {
      const list = cdpListeners.get(event) ?? [];
      list.push(listener);
      cdpListeners.set(event, list);
    },
    off: (event: string, listener: (params: unknown) => void) => {
      const list = cdpListeners.get(event) ?? [];
      cdpListeners.set(
        event,
        list.filter(fn => fn !== listener),
      );
    },
    send: async () => ({}),
    detach: async () => undefined,
  };

  const page = {
    url: () => 'https://executor.example/',
    isClosed: () => false,
    mainFrame: () => ({}),
    frames: () => [{}],
    context: () => ({
      newCDPSession: async () => cdpClient,
    }),
    on: () => undefined,
    off: () => undefined,
    once: () => undefined,
  } as unknown as Page;

  return {
    page,
    emitCdp: (event: string, params: unknown) => {
      for (const listener of cdpListeners.get(event) ?? []) {
        listener(params);
      }
    },
  };
}

describe('ToolExecutor prerequisites, recovery & result recording', () => {
  it('fails fast with PAGE_UNRESPONSIVE when page is marked UNRESPONSIVE', async () => {
    const session = new SessionContext();
    const {page} = createMockCdpPage();
    session.setPages([page]);
    session.setSelectedPage(page);
    const pageId = session.getPageId(page);
    session.healthTracker.markUnresponsive(pageId, 'deadlock');

    let handlerCalls = 0;
    const staticHandlers: Record<string, AnyToolDefinition> = {
      [`${MODULE_PATH}:normal_page_tool`]: definePageTool({
        name: 'normal_page_tool',
        description: '',
        annotations: {category: ToolCategory.PAGES, readOnlyHint: true},
        schema: {},
        handler: async (_req, resp) => {
          handlerCalls += 1;
          resp.setStructuredContent({ok: true});
        },
      }),
    };

    const executor = new ToolExecutor({session, staticHandlers});
    await assert.rejects(
      executor.execute(makeMeta('normal_page_tool'), {}),
      (err: unknown) =>
        err instanceof ToolError && err.code === ErrorCodes.PAGE_UNRESPONSIVE,
    );
    assert.equal(handlerCalls, 0);
  });

  it('allows requirements.recovery tools on UNRESPONSIVE pages and resets page health', async () => {
    const session = new SessionContext();
    const {page} = createMockCdpPage();
    session.setPages([page]);
    session.setSelectedPage(page);
    const pageId = session.getPageId(page);
    session.healthTracker.markUnresponsive(pageId, 'timed out');
    assert.equal(session.healthTracker.isPageHealthy(pageId), false);

    let handlerCalls = 0;
    const staticHandlers: Record<string, AnyToolDefinition> = {
      [`${MODULE_PATH}:recovery_tool`]: definePageTool({
        name: 'recovery_tool',
        description: '',
        annotations: {
          category: ToolCategory.PAGES,
          readOnlyHint: true,
          requirements: {recovery: true},
        },
        schema: {},
        handler: async (_req, resp) => {
          handlerCalls += 1;
          resp.setStructuredContent({recovered: true});
        },
      }),
    };

    const executor = new ToolExecutor({session, staticHandlers});
    const result = (await executor.execute(
      makeMeta('recovery_tool', {requirements: {recovery: true}}),
      {},
    )) as {
      structuredContent: {recovered: boolean};
    };

    assert.equal(handlerCalls, 1);
    assert.deepEqual(result.structuredContent, {recovered: true});
    assert.equal(session.healthTracker.isPageHealthy(pageId), true);
    assert.equal(
      session.healthTracker.getRecord(pageId)?.consecutiveTimeouts,
      0,
    );
  });

  it('records input, request, response, and error through ToolResultRecorder', async () => {
    const outputDir = mkdtempSync(path.join(os.tmpdir(), 'tool-executor-rec-'));
    try {
      const session = new SessionContext();
      const {page} = createMockCdpPage();
      session.setPages([page]);
      session.setSelectedPage(page);

      const recorder = new ToolResultRecorder(
        () => ({enabled: true, outputDir}),
        () => new Date('2026-05-21T00:00:00.000Z'),
      );

      const staticHandlers: Record<string, AnyToolDefinition> = {
        [`${MODULE_PATH}:echo_tool`]: definePageTool({
          name: 'echo_tool',
          description: '',
          annotations: {category: ToolCategory.DATA, readOnlyHint: true},
          schema: {},
          handler: async (req, resp) => {
            resp.setStructuredContent({echo: {...req.params}});
          },
        }),
        [`${MODULE_PATH}:failing_tool`]: definePageTool({
          name: 'failing_tool',
          description: '',
          annotations: {category: ToolCategory.DATA, readOnlyHint: true},
          schema: {},
          handler: async () => {
            throw createToolError(ErrorCodes.RUNTIME, 'boom failure');
          },
        }),
      };

      const executor = new ToolExecutor({
        session,
        staticHandlers,
        resultRecorder: recorder,
      });

      await executor.execute(makeMeta('echo_tool'), {probe: 'yes'});
      await assert.rejects(
        executor.execute(makeMeta('failing_tool'), {probe: 'bad'}),
        (err: unknown) => err instanceof ToolError,
      );

      const lines = readFileSync(
        path.join(outputDir, '2026-05-21.jsonl'),
        'utf-8',
      )
        .trim()
        .split('\n')
        .map(line => JSON.parse(line) as Record<string, unknown>);

      assert.equal(lines.length, 2);

      assert.equal(lines[0]!.toolName, 'echo_tool');
      assert.equal(lines[0]!.success, true);
      assert.deepEqual(lines[0]!.input, {probe: 'yes'});
      assert.deepEqual(lines[0]!.request, {probe: 'yes'});
      assert.deepEqual(lines[0]!.response, {
        structuredContent: {echo: {probe: 'yes'}},
      });

      assert.equal(lines[1]!.toolName, 'failing_tool');
      assert.equal(lines[1]!.success, false);
      assert.deepEqual(lines[1]!.input, {probe: 'bad'});
      assert.deepEqual(lines[1]!.request, {probe: 'bad'});
      assert.deepEqual(lines[1]!.error, {
        code: ErrorCodes.RUNTIME,
        message: 'boom failure',
      });
    } finally {
      rmSync(outputDir, {force: true, recursive: true});
    }
  });

  it('fails fast with DEBUGGER_PAUSED when requirements.debugger is running and page is paused', async () => {
    const session = new SessionContext();
    const {page, emitCdp} = createMockCdpPage();
    session.setPages([page]);
    session.setSelectedPage(page);

    const bp = session.getSelectedBrowserPage()!;
    await bp.ensureDebugger();
    emitCdp('Debugger.paused', {
      reason: 'other',
      callFrames: [
        {
          callFrameId: 'cf-1',
          functionName: 'pausedFn',
          location: {scriptId: 'sc-1', lineNumber: 1, columnNumber: 0},
          scopeChain: [],
          this: {type: 'object'},
        },
      ],
    });

    let handlerCalls = 0;
    const staticHandlers: Record<string, AnyToolDefinition> = {
      [`${MODULE_PATH}:running_only_tool`]: definePageTool({
        name: 'running_only_tool',
        description: '',
        annotations: {
          category: ToolCategory.DEBUGGING,
          readOnlyHint: true,
          requirements: {debugger: 'running'},
        },
        schema: {},
        handler: async (_req, resp) => {
          handlerCalls += 1;
          resp.setStructuredContent({ok: true});
        },
      }),
    };

    const executor = new ToolExecutor({session, staticHandlers});
    await assert.rejects(
      executor.execute(
        makeMeta('running_only_tool', {requirements: {debugger: 'running'}}),
        {},
      ),
      (err: unknown) =>
        err instanceof ToolError &&
        err.code === ErrorCodes.DEBUGGER_PAUSED &&
        err.recovery?.tool === 'resume',
    );
    assert.equal(handlerCalls, 0);
  });
});
