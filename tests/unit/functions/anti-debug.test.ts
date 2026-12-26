/**
 * @license
 * Copyright 2026 JSReverser-MCP
 * SPDX-License-Identifier: Apache-2.0
 */

import {strict as assert} from 'node:assert';
import {describe, it, mock} from 'node:test';

import type {Frame} from '../../../src/third_party/index.js';
import {
  bypassDebugger as toolBypassDebugger,
  antiAntiDebug as toolAntiAntiDebug,
} from '../../../src/tools/anti-debug.js';
import type {
  BypassTarget,
  AntiAntiDebugFeature,
} from '../../../src/tools/anti-debug.js';

/* eslint-disable @typescript-eslint/no-explicit-any */
function wrapAntiDebugTool(tool: any, paramNames: string[]) {
  return async (frame: any, ...args: any[]) => {
    const params: Record<string, any> = {};
    paramNames.forEach((name, i) => {
      if (args[i] !== undefined) {
        params[name] = args[i];
      }
    });
    const request = {params};
    let structuredContent: any = null;
    const response = {
      setStructuredContent(content: any) {
        structuredContent = content;
      },
    };
    const context = {
      getSelectedFrame: () => frame,
    };
    await tool.handler(request as any, response as any, context as any);
    if (structuredContent) {
      return structuredContent;
    }
    throw new Error('No structured content set in response');
  };
}

const bypassDebugger = wrapAntiDebugTool(toolBypassDebugger, ['targets']);
const antiAntiDebug = wrapAntiDebugTool(toolAntiAntiDebug, ['features']);

function createErrorFrame(errorMsg: string): Frame {
  return {
    evaluate: async () => {
      throw new Error(errorMsg);
    },
  } as unknown as Frame;
}

describe('anti-debug functions', () => {
  describe('bypassDebugger', () => {
    it('应该调用 frame.evaluate 并返回成功结果', async () => {
      const evaluate = mock.fn(async () => undefined);
      const frame = {evaluate} as unknown as Frame;

      const result = await bypassDebugger(frame);

      assert.strictEqual(evaluate.mock.callCount(), 1);
      assert.strictEqual(result.success, true);
      assert.strictEqual(result.tooltype, 'bypass_debugger');
    });

    it('应该走页面主 world（CDP Runtime.evaluate）而不是 frame.evaluate 隔离 world', async () => {
      const evaluate = mock.fn(async () => undefined);
      const sent: Array<{method: string; params?: Record<string, unknown>}> =
        [];
      let createdHandler: ((e: unknown) => void) | undefined;
      const client = {
        on: (event: string, handler: (e: unknown) => void) => {
          if (event === 'Runtime.executionContextCreated')
            createdHandler = handler;
        },
        off: () => undefined,
        send: async (method: string, params?: Record<string, unknown>) => {
          sent.push({method, params});
          if (method === 'Runtime.enable') {
            // 模拟 CDP 在 enable 时重放主 world 执行上下文
            createdHandler?.({
              context: {id: 7, auxData: {isDefault: true, type: 'default'}},
            });
          }
          if (method === 'Runtime.evaluate') return {result: {value: 'ok'}};
          return undefined;
        },
        detach: async () => undefined,
      };
      const page = {context: () => ({newCDPSession: async () => client})};
      const frame = {evaluate, page: () => page} as unknown as Frame;

      await bypassDebugger(frame);

      assert.strictEqual(evaluate.mock.callCount(), 0);
      const evalCall = sent.find(c => c.method === 'Runtime.evaluate');
      assert.ok(evalCall, 'Expected CDP Runtime.evaluate on the main world');
      assert.strictEqual(evalCall.params?.contextId, 7);
    });

    it('应该支持自定义 targets 参数', async () => {
      const evaluate = mock.fn(async () => undefined);
      const frame = {evaluate} as unknown as Frame;
      const targets: BypassTarget[] = ['eval', 'Function'];

      const result = await bypassDebugger(frame, targets);

      assert.strictEqual(result.success, true);
      assert.ok(result.message.includes('eval'));
      assert.ok(result.message.includes('Function'));
    });

    it('应该在 evaluate 抛出错误时抛出失败', async () => {
      const frame = createErrorFrame('注入失败');

      await assert.rejects(
        () => bypassDebugger(frame),
        (error: unknown) =>
          error instanceof Error && /注入失败/.test(error.message),
      );
    });
  });

  describe('antiAntiDebug', () => {
    it('应该调用 frame.evaluate 并返回成功结果', async () => {
      const evaluate = mock.fn(async () => undefined);
      const frame = {evaluate} as unknown as Frame;
      const features: AntiAntiDebugFeature[] = [
        'fixedWindowSize',
        'preventClose',
      ];

      const result = await antiAntiDebug(frame, features);

      assert.strictEqual(evaluate.mock.callCount(), 1);
      assert.strictEqual(result.success, true);
      assert.strictEqual(result.tooltype, 'anti_anti_debug');
    });

    it('应该支持所有功能特性', async () => {
      const evaluate = mock.fn(async () => undefined);
      const frame = {evaluate} as unknown as Frame;
      const features: AntiAntiDebugFeature[] = [
        'fixedWindowSize',
        'fixedTime',
        'preventClose',
        'preventHistoryBack',
        'preventConsoleClear',
        'hideWebdriver',
      ];

      const result = await antiAntiDebug(frame, features);

      assert.strictEqual(result.success, true);
      assert.ok(result.message.includes('6'));
    });

    it('应该在 evaluate 抛出错误时抛出失败', async () => {
      const frame = createErrorFrame('Anti-debug 注入失败');

      await assert.rejects(
        () => antiAntiDebug(frame, ['fixedWindowSize']),
        (error: unknown) =>
          error instanceof Error && /Anti-debug 注入失败/.test(error.message),
      );
    });
  });
});
