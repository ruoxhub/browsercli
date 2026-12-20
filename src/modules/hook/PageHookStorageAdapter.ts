/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * 窄页面 eval 适配器：把页面侧三处 Hook 存储（__mcp_hooks__ / __hookStore）
 * 的读取与还原封装成 HookManager 可注入的接口，避免工具层直接拼装跨存储逻辑。
 */

import type {Frame} from '../../third_party/index.js';
import {evaluateInPageRuntime} from '../debugger/evaluateInPageRuntime.js';

import {
  HOOK_STORE_KEY,
  readHookStore,
  readMcpHookRegistry,
} from './HookRecordAnalyzer.js';

export interface PageHookStorageAdapter {
  readStore(hookId?: string): Promise<Record<string, unknown[]> | null>;
  readRegistry(): Promise<Array<{id: string; target: string}>>;
  restoreHook(
    hookId: string,
  ): Promise<{restored: boolean; browserCleaned: boolean}>;
}

export function createPageHookStorageAdapter(
  frame: Frame,
): PageHookStorageAdapter {
  return {
    readStore: hookId => readHookStore(frame, hookId),
    readRegistry: () => readMcpHookRegistry(frame),
    restoreHook: async hookId => {
      const serializedHookId = JSON.stringify(hookId);
      // 必须走页面默认 world：frame.evaluate 落在 Playwright 隔离 world，
      // 既触不到页面自己的 window.__mcp_hooks__ 还原句柄，也删不到 window.__hookStore。
      const cleanup = await evaluateInPageRuntime<
        boolean | {restored?: boolean; storeCleaned?: boolean}
      >(
        frame,
        `
        (function(){
          var hookId = ${serializedHookId};
          var restored = false;
          var storeCleaned = false;
          var reg = window.__mcp_hooks__;
          if (reg && reg[hookId]) {
            var entry = reg[hookId];
            var failed = false;
            try {
              if (typeof entry.restore === 'function') {
                entry.restore();
                restored = true;
              } else if (entry.obj && entry.methodName && 'original' in entry) {
                entry.obj[entry.methodName] = entry.original;
                restored = true;
              }
            } catch (e) {
              failed = true;
            }
            if (!failed) {
              delete reg[hookId];
            }
          }
          var s = window.${HOOK_STORE_KEY};
          if (failed) {
            return { restored: false, storeCleaned: false };
          }
          if (s && s[hookId]) {
            delete s[hookId];
            storeCleaned = true;
          }
          return { restored: restored, storeCleaned: storeCleaned };
        })()
      `,
      );
      if (typeof cleanup === 'boolean') {
        // 旧脚本只返回清理是否成功，不区分是否还原了原函数。
        return {restored: false, browserCleaned: cleanup};
      }
      const restored = cleanup?.restored === true;
      return {
        restored,
        browserCleaned: restored || cleanup?.storeCleaned === true,
      };
    },
  };
}
