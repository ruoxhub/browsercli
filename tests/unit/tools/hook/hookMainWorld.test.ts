/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import assert from 'node:assert/strict';
import {describe, it} from 'node:test';
import vm from 'node:vm';

import type {Frame} from 'patchright';

import {HookManager} from '../../../../src/modules/hook/HookManager.js';
import {DEFAULT_HOOK_STORE_KEY} from '../../../../src/modules/hook/HookStore.js';
import {injectHook, removeHook} from '../../../../src/tools/hook.js';
import type {Context} from '../../../../src/tools/ToolDefinition.js';
import {ToolError} from '../../../../src/utils/errors.js';
import {materializeResponseIntent} from '../../../../src/worker/ToolResponse.js';

/** 页面主 world 与 Playwright 隔离 world 各自独立的 realm。 */
function createTwoWorldFrame() {
  const mainRealm = vm.createContext({});
  const isolatedRealm = vm.createContext({});
  // 两个 realm 各自提供 window 自引用，模拟浏览器全局对象。
  vm.runInContext('var window = globalThis;', mainRealm);
  vm.runInContext('var window = globalThis;', isolatedRealm);
  const evaluatedExpressions: string[] = [];

  const runInRealm = (realm: vm.Context) => (script: string) =>
    vm.runInContext(script, realm);

  const contextListeners = new Set<(event: unknown) => void>();
  const client = {
    on: (event: string, listener: (event: unknown) => void) => {
      if (event === 'Runtime.executionContextCreated') {
        contextListeners.add(listener);
      }
    },
    off: (_event: string, listener: (event: unknown) => void) => {
      contextListeners.delete(listener);
    },
    send: async (method: string, params?: {expression?: string}) => {
      if (method === 'Runtime.enable') {
        for (const listener of contextListeners) {
          listener({context: {id: 7, auxData: {isDefault: true}}});
        }
        return {};
      }
      if (method === 'Runtime.evaluate') {
        evaluatedExpressions.push(params?.expression ?? '');
        try {
          return {
            result: {value: runInRealm(mainRealm)(params?.expression ?? '')},
          };
        } catch (error) {
          return {
            exceptionDetails: {exception: {description: String(error)}},
          };
        }
      }
      return {};
    },
    detach: async () => undefined,
  };

  const page = {
    context: () => ({newCDPSession: async () => client}),
  };

  const frame = {
    // frame.evaluate 代表 Playwright 隔离 world：这里写入的值不进主 world。
    evaluate: async (script: string) => runInRealm(isolatedRealm)(script),
    page: () => page,
  } as unknown as Frame;

  const targetPage = {
    rawPage: page,
    getSelectedFrameOrNull: () => frame,
    getHookStore: () => undefined,
  };
  return {targetPage, mainRealm, isolatedRealm, evaluatedExpressions};
}

function contextHarness() {
  return {
    getBrowserContext: () => null,
    getPersistentHookRegistry: () => ({register: async () => undefined}),
    getHookManager: () => new HookManager(),
  } as unknown as Context;
}

function responseHarness() {
  let content: any;
  return {
    response: {
      emit(intent: Parameters<typeof materializeResponseIntent>[0]) {
        content = materializeResponseIntent(intent);
      },
      setStructuredContent(value: unknown) {
        content = value;
      },
    } as any,
    get content() {
      return content;
    },
  };
}

describe('inject_hook 与非持久模式的主 world 注入', () => {
  it('executes the script in the page main world, not the isolated world', async () => {
    const {targetPage, mainRealm, isolatedRealm} = createTwoWorldFrame();
    const output = responseHarness();

    await injectHook.handler(
      {
        page: targetPage as never,
        params: {
          hookId: 'mw',
          script: 'window.__mw_probe = "hit"; window.__hookStore = {};',
        },
      },
      output.response,
      contextHarness(),
    );

    assert.equal(vm.runInContext('window.__mw_probe', mainRealm), 'hit');
    assert.equal(
      vm.runInContext('typeof window.__mw_probe', isolatedRealm),
      'undefined',
    );
    assert.equal(output.content.data.ranOnCurrentFrame, true);
  });
});

describe('remove_hook 的浏览器端清理', () => {
  it('deletes the hook entry from the page main world store', async () => {
    const {targetPage, mainRealm} = createTwoWorldFrame();
    vm.runInContext(`window.${DEFAULT_HOOK_STORE_KEY} = {h1: [1]};`, mainRealm);

    const output = responseHarness();
    await removeHook.handler(
      {page: targetPage as never, params: {hookId: 'h1'}},
      output.response,
      contextHarness(),
    );

    assert.equal(
      vm.runInContext(`window.${DEFAULT_HOOK_STORE_KEY}.h1`, mainRealm),
      undefined,
    );
    assert.equal(output.content.success, true);
    assert.equal(output.content.tooltype, 'remove_hook');
    assert.equal(output.content.data.hookId, 'h1');
  });

  it('does not claim cleanup when the page had no such entry', async () => {
    const {targetPage, mainRealm} = createTwoWorldFrame();
    vm.runInContext(`window.${DEFAULT_HOOK_STORE_KEY} = {};`, mainRealm);

    await assert.rejects(
      () =>
        removeHook.handler(
          {page: targetPage as never, params: {hookId: 'ghost'}},
          responseHarness().response,
          contextHarness(),
        ),
      (error: unknown) =>
        error instanceof ToolError && error.code === 'NOT_FOUND',
    );
  });
});
