/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */
/**
 * HookTypeRegistry — 插件化 Hook 类型注册系统
 *
 * 设计理念：
 * - 每种 hook 类型（function, fetch, xhr, property, event…）是一个插件
 * - 插件通过 HookTypePlugin 接口描述如何为该类型配置 builder
 * - 内置所有常用类型，支持运行时注册新类型
 * - HookManager 通过 registry 查找类型，无需 switch-case 硬编码
 */

import type {HookCodeBuilder} from './HookCodeBuilder.js';
import {
  buildPushRecordLines,
  buildStackFieldLine,
  buildStoreHelperLines,
  createHookScriptContext,
  wrapHookIIFE,
} from './hookScriptTemplates.js';

// ==================== 插件接口 ====================

export interface HookTypePlugin {
  /** 类型唯一标识 */
  name: string;
  /** 类型说明 */
  description: string;
  /**
   * 给 builder 注入该类型特定的配置
   * @param builder - 已初始化的 builder 实例
   * @param params  - 用户传入的类型特定参数
   * @returns 配置好的 builder
   */
  apply(
    builder: HookCodeBuilder,
    params: Record<string, unknown>,
  ): HookCodeBuilder;
  /**
   * 可选：生成完整的独立脚本（某些类型如 property getter/setter 不适合通用模板）
   * 如果返回 string，则跳过 builder.build()，直接使用此脚本
   */
  customBuild?(
    builder: HookCodeBuilder,
    params: Record<string, unknown>,
  ): string | null;
}

// ==================== 注册表 ====================

export class HookTypeRegistry {
  private plugins = new Map<string, HookTypePlugin>();

  constructor() {
    this.registerBuiltins();
  }

  /** 注册一个 hook 类型插件 */
  register(plugin: HookTypePlugin): void {
    if (this.plugins.has(plugin.name)) {
      console.warn(
        `[HookTypeRegistry] Overwriting existing plugin: ${plugin.name}`,
      );
    }
    this.plugins.set(plugin.name, plugin);
  }

  /** 获取插件 */
  get(name: string): HookTypePlugin | undefined {
    return this.plugins.get(name);
  }

  /** 检查类型是否已注册 */
  has(name: string): boolean {
    return this.plugins.has(name);
  }

  /** 获取所有已注册类型 */
  list(): HookTypePlugin[] {
    return Array.from(this.plugins.values());
  }

  /** 注销插件 */
  unregister(name: string): boolean {
    return this.plugins.delete(name);
  }

  // ==================== 内置类型注册 ====================

  private registerBuiltins(): void {
    this.register(createFunctionPlugin());
    this.register(createFetchPlugin());
    this.register(createXHRPlugin());
    this.register(createWebSocketPlugin());
    this.register(createPropertyPlugin());
    this.register(createEventPlugin());
    this.register(createTimerPlugin());
    this.register(createLocalStoragePlugin());
    this.register(createCookiePlugin());
    this.register(createEvalPlugin());
    this.register(createObjectMethodPlugin());
    this.register(createCustomPlugin());
  }
}

// ==================== 内置插件工厂 ====================

/**
 * function 类型 — Hook 全局/任意函数
 * params: { target: string }
 */
function createFunctionPlugin(): HookTypePlugin {
  return {
    name: 'function',
    description: 'Hook any function by its global expression path',
    apply(builder, params) {
      const target = params.target as string;
      if (!target) throw new Error('[function] params.target is required');
      return builder.intercept(target);
    },
  };
}

/**
 * fetch 类型 — Hook window.fetch
 * params: { urlPattern?: string }
 */
function createFetchPlugin(): HookTypePlugin {
  return {
    name: 'fetch',
    description: 'Hook window.fetch API with URL filtering',
    apply(builder, params) {
      builder.intercept('window.fetch', 'fetch');
      builder.async(true);
      builder.captureArgs().captureReturn();

      const urlPattern = params.urlPattern as string | undefined;
      if (urlPattern) {
        builder.when(
          `(typeof args[0] === 'string' ? args[0] : (args[0] && args[0].url) || '').match(new RegExp(${JSON.stringify(urlPattern)}))`,
        );
      }

      return builder;
    },
    customBuild(builder, params) {
      const ctx = createHookScriptContext(builder);
      const {config, hookId, storeKey} = ctx;
      const label = 'fetch';
      const urlPattern = params.urlPattern as string | undefined;

      const bodyLines: string[] = [
        `  const __originalFetch = window.fetch;`,
        `  let __callCount = 0;`,
        ``,
        `  window.fetch = async function(...args) {`,
        `    __callCount++;`,
        `    const url = typeof args[0] === 'string' ? args[0] : (args[0] && args[0].url) || '';`,
        `    const method = (args[1] && args[1].method) || (typeof args[0] !== 'string' && args[0] && args[0].method) || 'GET';`,
      ];

      if (urlPattern) {
        bodyLines.push(
          `    if (!url.match(new RegExp(${JSON.stringify(urlPattern)}))) {`,
          `      return __originalFetch.apply(this, args);`,
          `    }`,
        );
      }

      bodyLines.push(
        `    const hookData = {`,
        `      hookId: '${hookId}', target: '${label}', timestamp: Date.now(),`,
        `      callCount: __callCount, url, method,`,
      );

      if (config.capture.args) {
        bodyLines.push(
          `      body: args[1] && args[1].body,`,
          `      headers: args[1] && args[1].headers,`,
        );
      }
      const stackLine = buildStackFieldLine(config.capture.stack, '      ');
      if (stackLine) bodyLines.push(stackLine);

      bodyLines.push(`    };`);

      if (config.lifecycle.before) {
        bodyLines.push(`    // [before]`, `    ${config.lifecycle.before}`);
      }

      if (config.action === 'block') {
        bodyLines.push(
          `    hookData.blocked = true;`,
          `    window.${storeKey}['${hookId}'].push(hookData);`,
          `    return new Response('', { status: 200 });`,
        );
      } else {
        bodyLines.push(`    try {`);
        if (config.capture.timing) {
          bodyLines.push(`      const __start = performance.now();`);
        }
        bodyLines.push(
          `      const response = await __originalFetch.apply(this, args);`,
        );
        if (config.capture.timing) {
          bodyLines.push(
            `      hookData.duration = +(performance.now() - __start).toFixed(2);`,
          );
        }
        bodyLines.push(
          `      hookData.status = response.status;`,
          `      hookData.statusText = response.statusText;`,
        );

        if (config.capture.returnValue) {
          bodyLines.push(
            `      try {`,
            `        const cloned = response.clone();`,
            `        hookData.responseBody = await cloned.text();`,
            `        try { hookData.responseJson = JSON.parse(hookData.responseBody); } catch(e) {}`,
            `      } catch(e) { hookData.responseReadError = e.message; }`,
          );
        }

        if (config.lifecycle.after) {
          bodyLines.push(`      // [after]`, `      ${config.lifecycle.after}`);
        }

        bodyLines.push(...buildPushRecordLines(ctx, 'hookData', '      '));

        if (config.store.console) {
          bodyLines.push(
            `      console.log('[${hookId}] fetch', method, url, hookData);`,
          );
        }

        bodyLines.push(
          `      return response;`,
          `    } catch (error) {`,
          `      hookData.error = error.message;`,
        );

        if (config.lifecycle.onError) {
          bodyLines.push(
            `      // [onError]`,
            `      ${config.lifecycle.onError}`,
          );
        }

        bodyLines.push(
          `      window.${storeKey}['${hookId}'].push(hookData);`,
          `      throw error;`,
          `    }`,
        );
      }

      bodyLines.push(`  };`);

      return wrapHookIIFE(ctx, {
        headerComment: 'Hook: fetch API',
        readyMessage: `[${hookId}] ✅ Hooked: fetch`,
        bodyLines,
        restore: {
          target: 'window.fetch',
          body: 'window.fetch = __originalFetch;',
        },
      });
    },
  };
}

/**
 * xhr 类型 — Hook XMLHttpRequest
 * params: { urlPattern?: string }
 */
function createXHRPlugin(): HookTypePlugin {
  return {
    name: 'xhr',
    description: 'Hook XMLHttpRequest with URL filtering',
    apply(builder, _params) {
      return builder.intercept('XMLHttpRequest.prototype.open', 'XHR.open');
    },
    customBuild(builder, params) {
      const ctx = createHookScriptContext(builder);
      const {config, hookId, storeKey} = ctx;
      const urlPattern = params.urlPattern as string | undefined;

      const bodyLines: string[] = [
        `  const __origOpen = XMLHttpRequest.prototype.open;`,
        `  const __origSend = XMLHttpRequest.prototype.send;`,
        `  let __callCount = 0;`,
        ``,
        `  XMLHttpRequest.prototype.open = function(method, url, ...rest) {`,
        `    this.__hookMeta = { method, url: String(url), timestamp: Date.now() };`,
        `    return __origOpen.call(this, method, url, ...rest);`,
        `  };`,
        ``,
        `  XMLHttpRequest.prototype.send = function(body) {`,
        `    __callCount++;`,
        `    const meta = this.__hookMeta || {};`,
      ];

      if (urlPattern) {
        bodyLines.push(
          `    if (!meta.url.match(new RegExp(${JSON.stringify(urlPattern)}))) {`,
          `      return __origSend.call(this, body);`,
          `    }`,
        );
      }

      bodyLines.push(
        `    const hookData = {`,
        `      hookId: '${hookId}', target: 'xhr', timestamp: Date.now(),`,
        `      callCount: __callCount, method: meta.method, url: meta.url,`,
      );

      if (config.capture.args) {
        bodyLines.push(`      requestBody: body,`);
      }
      const stackLine = buildStackFieldLine(config.capture.stack, '      ');
      if (stackLine) bodyLines.push(stackLine);

      bodyLines.push(`    };`);

      if (config.lifecycle.before) {
        bodyLines.push(`    ${config.lifecycle.before}`);
      }

      if (config.action === 'block') {
        bodyLines.push(
          `    hookData.blocked = true;`,
          `    window.${storeKey}['${hookId}'].push(hookData);`,
          `    return;`,
        );
      } else {
        bodyLines.push(
          `    const __xhr = this;`,
          `    __xhr.addEventListener('load', function() {`,
          `      hookData.status = __xhr.status;`,
        );
        if (config.capture.returnValue) {
          bodyLines.push(
            `      try { hookData.response = __xhr.responseText; } catch(e) {}`,
          );
        }
        if (config.lifecycle.after) {
          bodyLines.push(`      ${config.lifecycle.after}`);
        }
        bodyLines.push(...buildPushRecordLines(ctx, 'hookData', '      '));
        if (config.store.console) {
          bodyLines.push(
            `      console.log('[${hookId}] xhr', meta.method, meta.url, hookData);`,
          );
        }
        bodyLines.push(
          `    });`,
          `    __xhr.addEventListener('error', function(e) {`,
          `      hookData.error = 'Network error';`,
        );
        if (config.lifecycle.onError) {
          bodyLines.push(`      ${config.lifecycle.onError}`);
        }
        bodyLines.push(
          `      window.${storeKey}['${hookId}'].push(hookData);`,
          `    });`,
          `    return __origSend.call(this, body);`,
        );
      }

      bodyLines.push(`  };`);

      return wrapHookIIFE(ctx, {
        headerComment: 'Hook: XMLHttpRequest',
        readyMessage: `[${hookId}] ✅ Hooked: XMLHttpRequest`,
        bodyLines,
        restore: {
          target: 'XMLHttpRequest',
          body: 'XMLHttpRequest.prototype.open = __origOpen; XMLHttpRequest.prototype.send = __origSend;',
        },
      });
    },
  };
}

/**
 * websocket 类型 — Hook WebSocket
 * params: { urlPattern?: string }
 */
function createWebSocketPlugin(): HookTypePlugin {
  return {
    name: 'websocket',
    description: 'Hook WebSocket connections and messages',
    apply(builder) {
      return builder.intercept('window.WebSocket', 'WebSocket');
    },
    customBuild(builder, params) {
      const ctx = createHookScriptContext(builder);
      const {config, hookId} = ctx;
      const urlPattern = params.urlPattern as string | undefined;

      const bodyLines: string[] = [
        `  const __OrigWS = window.WebSocket;`,
        `  let __callCount = 0;`,
        ``,
        `  window.WebSocket = function(url, protocols) {`,
        `    __callCount++;`,
        `    const wsUrl = String(url);`,
      ];

      if (urlPattern) {
        bodyLines.push(
          `    if (!wsUrl.match(new RegExp(${JSON.stringify(urlPattern)}))) {`,
          `      return new __OrigWS(url, protocols);`,
          `    }`,
        );
      }

      if (config.lifecycle.before) {
        bodyLines.push(
          `    const args = [url, protocols];`,
          `    const hookData = { hookId: '${hookId}', target: 'websocket', url: wsUrl, timestamp: Date.now() };`,
          `    ${config.lifecycle.before}`,
        );
      }

      bodyLines.push(
        `    const ws = new __OrigWS(url, protocols);`,
        ...buildStoreHelperLines(ctx, 'ws', '    '),
        `    __store({ hookId: '${hookId}', target: 'websocket', event: 'connect', url: wsUrl, timestamp: Date.now() });`,
        `    const __origSend = ws.send.bind(ws);`,
        `    ws.send = function(data) {`,
        `      __store({ hookId: '${hookId}', target: 'websocket', event: 'send', url: wsUrl, data, timestamp: Date.now() });`,
        `      return __origSend(data);`,
        `    };`,
        `    ws.addEventListener('message', function(e) {`,
        `      __store({ hookId: '${hookId}', target: 'websocket', event: 'message', url: wsUrl, data: e.data, timestamp: Date.now() });`,
        `    });`,
        `    ws.addEventListener('close', function(e) {`,
        `      __store({ hookId: '${hookId}', target: 'websocket', event: 'close', url: wsUrl, code: e.code, reason: e.reason, timestamp: Date.now() });`,
        `    });`,
        `    return ws;`,
        `  };`,
        `  window.WebSocket.prototype = __OrigWS.prototype;`,
        `  window.WebSocket.CONNECTING = __OrigWS.CONNECTING;`,
        `  window.WebSocket.OPEN = __OrigWS.OPEN;`,
        `  window.WebSocket.CLOSING = __OrigWS.CLOSING;`,
        `  window.WebSocket.CLOSED = __OrigWS.CLOSED;`,
      );

      return wrapHookIIFE(ctx, {
        headerComment: 'Hook: WebSocket',
        readyMessage: `[${hookId}] ✅ Hooked: WebSocket`,
        bodyLines,
      });
    },
  };
}

/**
 * property 类型 — Hook 对象属性的 getter/setter
 * params: { object: string, property: string }
 */
function createPropertyPlugin(): HookTypePlugin {
  return {
    name: 'property',
    description: 'Hook property getter/setter via Object.defineProperty',
    apply(builder, params) {
      const obj = params.object as string;
      const prop = params.property as string;
      if (!obj || !prop)
        throw new Error(
          '[property] params.object and params.property are required',
        );
      return builder.intercept(`${obj}.${prop}`, `${obj}.${prop}`);
    },
    customBuild(builder, params) {
      const ctx = createHookScriptContext(builder);
      const {config, hookId} = ctx;
      const obj = params.object as string;
      const prop = params.property as string;

      if (!obj || !prop)
        throw new Error(
          '[property] params.object and params.property are required',
        );

      const stackLine = buildStackFieldLine(config.capture.stack, '        ');
      const bodyLines: string[] = [
        `  const __target = ${obj};`,
        `  const __desc = Object.getOwnPropertyDescriptor(__target, '${prop}') || {};`,
        `  let __value = __target['${prop}'];`,
        `  let __callCount = 0;`,
        ``,
        ...buildStoreHelperLines(ctx, 'prop', '  '),
        ``,
        `  Object.defineProperty(__target, '${prop}', {`,
        `    configurable: true,`,
        `    enumerable: __desc.enumerable !== false,`,
        `    get() {`,
        `      __callCount++;`,
        `      const val = __desc.get ? __desc.get.call(this) : __value;`,
        `      const hookData = {`,
        `        hookId: '${hookId}', target: '${obj}.${prop}', operation: 'get',`,
        `        value: val, timestamp: Date.now(), callCount: __callCount,`,
        ...(stackLine ? [stackLine] : []),
        `      };`,
      ];

      if (config.lifecycle.before) {
        bodyLines.push(`      ${config.lifecycle.before}`);
      }

      bodyLines.push(
        `      __store(hookData);`,
        `      return val;`,
        `    },`,
        `    set(newVal) {`,
        `      __callCount++;`,
        `      const hookData = {`,
        `        hookId: '${hookId}', target: '${obj}.${prop}', operation: 'set',`,
        `        oldValue: __desc.get ? __desc.get.call(this) : __value,`,
        `        newValue: newVal, timestamp: Date.now(), callCount: __callCount,`,
        ...(stackLine ? [stackLine] : []),
        `      };`,
      );

      if (config.lifecycle.after) {
        bodyLines.push(`      ${config.lifecycle.after}`);
      }

      if (config.action === 'block') {
        bodyLines.push(
          `      hookData.blocked = true;`,
          `      __store(hookData);`,
          `      return;`,
        );
      } else {
        bodyLines.push(
          `      __store(hookData);`,
          `      if (__desc.set) { __desc.set.call(this, newVal); } else { __value = newVal; }`,
        );
      }

      bodyLines.push(`    },`, `  });`);

      return wrapHookIIFE(ctx, {
        headerComment: `Hook: property ${obj}.${prop}`,
        readyMessage: `[${hookId}] ✅ Hooked: ${obj}.${prop} (property)`,
        bodyLines,
      });
    },
  };
}

/**
 * event 类型 — Hook addEventListener
 * params: { eventName?: string, targetSelector?: string }
 */
function createEventPlugin(): HookTypePlugin {
  return {
    name: 'event',
    description: 'Hook addEventListener to monitor event bindings',
    apply(builder) {
      return builder.intercept(
        'EventTarget.prototype.addEventListener',
        'addEventListener',
      );
    },
    customBuild(builder, params) {
      const ctx = createHookScriptContext(builder);
      const {config, hookId, maxRecords} = ctx;
      const eventName = params.eventName as string | undefined;

      const bodyLines: string[] = [
        `  const __origAdd = EventTarget.prototype.addEventListener;`,
        `  let __callCount = 0;`,
        ``,
        `  EventTarget.prototype.addEventListener = function(type, listener, options) {`,
        `    __callCount++;`,
      ];

      if (eventName) {
        bodyLines.push(
          `    if (type !== ${JSON.stringify(eventName)}) {`,
          `      return __origAdd.call(this, type, listener, options);`,
          `    }`,
        );
      }

      const stackLine = buildStackFieldLine(config.capture.stack, '      ');
      bodyLines.push(
        `    const hookData = {`,
        `      hookId: '${hookId}', target: 'addEventListener',`,
        `      eventType: type, element: this.tagName || this.constructor.name,`,
        `      timestamp: Date.now(), callCount: __callCount,`,
        ...(stackLine ? [stackLine] : []),
        `    };`,
      );

      if (config.lifecycle.before) {
        bodyLines.push(
          `    const args = [type, listener, options];`,
          `    ${config.lifecycle.before}`,
        );
      }

      bodyLines.push(...buildPushRecordLines(ctx, 'hookData', '    '));

      if (config.store.console) {
        bodyLines.push(`    console.log('[${hookId}] event', type, hookData);`);
      }

      if (config.action === 'block') {
        bodyLines.push(`    hookData.blocked = true;`, `    return;`);
      } else {
        bodyLines.push(
          `    const __wrappedListener = function(e) {`,
          `      const fireData = {`,
          `        hookId: '${hookId}', target: 'eventFired', eventType: type,`,
          `        timestamp: Date.now(),`,
          `      };`,
          `      if (__records.length >= ${maxRecords}) __records.shift();`,
          `      __records.push(fireData);`,
          `      return listener.call(this, e);`,
          `    };`,
          `    return __origAdd.call(this, type, __wrappedListener, options);`,
        );
      }

      bodyLines.push(`  };`);

      return wrapHookIIFE(ctx, {
        headerComment: 'Hook: addEventListener',
        readyMessage: `[${hookId}] ✅ Hooked: addEventListener${eventName ? ' (' + eventName + ')' : ''}`,
        bodyLines,
      });
    },
  };
}

/**
 * timer 类型 — Hook setTimeout/setInterval
 * params: { timerType?: 'setTimeout' | 'setInterval' | 'both' }
 */
function createTimerPlugin(): HookTypePlugin {
  return {
    name: 'timer',
    description: 'Hook setTimeout and/or setInterval',
    apply(builder) {
      return builder.intercept('window.setTimeout', 'timer');
    },
    customBuild(builder, params) {
      const ctx = createHookScriptContext(builder);
      const {config, hookId} = ctx;
      const timerType = (params.timerType as string) || 'both';
      const stackLine = buildStackFieldLine(config.capture.stack, '        ');

      const bodyLines: string[] = [
        `  let __callCount = 0;`,
        ``,
        `  function __hookTimer(name) {`,
        `    const __orig = window[name];`,
        `    window[name] = function(fn, delay, ...rest) {`,
        `      __callCount++;`,
        `      const hookData = {`,
        `        hookId: '${hookId}', target: name, delay: delay || 0,`,
        `        timestamp: Date.now(), callCount: __callCount,`,
        `        fnPreview: typeof fn === 'function' ? fn.toString().slice(0, 200) : String(fn).slice(0, 200),`,
        ...(stackLine ? [stackLine] : []),
        `      };`,
        ...buildPushRecordLines(ctx, 'hookData', '      '),
      ];

      if (config.store.console) {
        bodyLines.push(
          `      console.log('[${hookId}]', name, delay + 'ms', hookData);`,
        );
      }

      if (config.action === 'block') {
        bodyLines.push(`      hookData.blocked = true;`, `      return -1;`);
      } else {
        bodyLines.push(`      return __orig.call(window, fn, delay, ...rest);`);
      }

      bodyLines.push(`    };`, `  }`);

      if (timerType === 'setTimeout' || timerType === 'both') {
        bodyLines.push(`  __hookTimer('setTimeout');`);
      }
      if (timerType === 'setInterval' || timerType === 'both') {
        bodyLines.push(`  __hookTimer('setInterval');`);
      }

      return wrapHookIIFE(ctx, {
        headerComment: `Hook: timers (${timerType})`,
        readyMessage: `[${hookId}] ✅ Hooked: timers (${timerType})`,
        bodyLines,
      });
    },
  };
}

/**
 * localstorage 类型
 */
function createLocalStoragePlugin(): HookTypePlugin {
  return {
    name: 'localstorage',
    description: 'Hook localStorage getItem/setItem/removeItem',
    apply(builder) {
      return builder.intercept('Storage.prototype.setItem', 'localStorage');
    },
    customBuild(builder, params) {
      const ctx = createHookScriptContext(builder);
      const {config, hookId} = ctx;
      const keyPattern = params.keyPattern as string | undefined;
      const stackLine = buildStackFieldLine(config.capture.stack, '        ');

      const bodyLines: string[] = [
        `  let __callCount = 0;`,
        ``,
        `  const __methods = ['getItem', 'setItem', 'removeItem'];`,
        `  const __originals = {};`,
        `  __methods.forEach(function(m) { __originals[m] = Storage.prototype[m]; });`,
        ``,
        `  __methods.forEach(function(method) {`,
        `    Storage.prototype[method] = function(key, ...rest) {`,
        `      if (this !== localStorage) return __originals[method].call(this, key, ...rest);`,
        `      __callCount++;`,
      ];

      if (keyPattern) {
        bodyLines.push(
          `      if (!String(key).match(new RegExp(${JSON.stringify(keyPattern)}))) {`,
          `        return __originals[method].call(this, key, ...rest);`,
          `      }`,
        );
      }

      bodyLines.push(
        `      const hookData = {`,
        `        hookId: '${hookId}', target: 'localStorage.' + method,`,
        `        key, value: rest[0], timestamp: Date.now(), callCount: __callCount,`,
        ...(stackLine ? [stackLine] : []),
        `      };`,
      );

      if (config.lifecycle.before) {
        bodyLines.push(
          `      const args = [key, ...rest];`,
          `      ${config.lifecycle.before}`,
        );
      }

      bodyLines.push(...buildPushRecordLines(ctx, 'hookData', '      '));

      if (config.store.console) {
        bodyLines.push(
          `      console.log('[${hookId}] localStorage.' + method, key, hookData);`,
        );
      }

      if (config.action === 'block') {
        bodyLines.push(
          `      hookData.blocked = true;`,
          `      return method === 'getItem' ? null : undefined;`,
        );
      } else {
        bodyLines.push(
          `      const result = __originals[method].call(this, key, ...rest);`,
          `      if (method === 'getItem') hookData.result = result;`,
          `      return result;`,
        );
      }

      bodyLines.push(`    };`, `  });`);

      return wrapHookIIFE(ctx, {
        headerComment: 'Hook: localStorage',
        readyMessage: `[${hookId}] ✅ Hooked: localStorage`,
        bodyLines,
      });
    },
  };
}

/**
 * cookie 类型 — Hook document.cookie
 */
function createCookiePlugin(): HookTypePlugin {
  return {
    name: 'cookie',
    description: 'Hook document.cookie getter/setter',
    apply(builder) {
      return builder.intercept('document.cookie', 'cookie');
    },
    customBuild(builder) {
      const ctx = createHookScriptContext(builder);
      const {config, hookId} = ctx;
      const stackLine = buildStackFieldLine(config.capture.stack, '        ');

      const bodyLines: string[] = [
        `  const __desc = Object.getOwnPropertyDescriptor(Document.prototype, 'cookie') || Object.getOwnPropertyDescriptor(HTMLDocument.prototype, 'cookie');`,
        `  if (!__desc) { console.warn('[${hookId}] Cannot hook document.cookie'); return; }`,
        `  let __callCount = 0;`,
        ``,
        `  Object.defineProperty(document, 'cookie', {`,
        `    configurable: true,`,
        `    get() {`,
        `      __callCount++;`,
        `      const val = __desc.get.call(this);`,
        `      const hookData = {`,
        `        hookId: '${hookId}', target: 'document.cookie', operation: 'get',`,
        `        value: val, timestamp: Date.now(), callCount: __callCount,`,
        ...(stackLine ? [stackLine] : []),
        `      };`,
        ...buildPushRecordLines(ctx, 'hookData', '      '),
      ];
      if (config.store.console) {
        bodyLines.push(
          `      console.log('[${hookId}] cookie get', hookData);`,
        );
      }
      bodyLines.push(
        `      return val;`,
        `    },`,
        `    set(val) {`,
        `      __callCount++;`,
        `      const hookData = {`,
        `        hookId: '${hookId}', target: 'document.cookie', operation: 'set',`,
        `        value: val, timestamp: Date.now(), callCount: __callCount,`,
        ...(stackLine ? [stackLine] : []),
        `      };`,
      );
      if (config.lifecycle.before) {
        bodyLines.push(`      const args = [val]; ${config.lifecycle.before}`);
      }
      if (config.action === 'block') {
        bodyLines.push(`      hookData.blocked = true;`);
      } else {
        bodyLines.push(`      __desc.set.call(this, val);`);
      }
      bodyLines.push(...buildPushRecordLines(ctx, 'hookData', '      '));
      if (config.store.console) {
        bodyLines.push(
          `      console.log('[${hookId}] cookie set', hookData);`,
        );
      }
      bodyLines.push(`    },`, `  });`);

      return wrapHookIIFE(ctx, {
        headerComment: 'Hook: document.cookie',
        readyMessage: `[${hookId}] ✅ Hooked: document.cookie`,
        bodyLines,
      });
    },
  };
}

/**
 * eval 类型 — Hook eval 和 Function 构造函数
 */
function createEvalPlugin(): HookTypePlugin {
  return {
    name: 'eval',
    description: 'Hook eval() and Function() constructor',
    apply(builder) {
      return builder.intercept('window.eval', 'eval');
    },
    customBuild(builder) {
      const ctx = createHookScriptContext(builder);
      const {config, hookId} = ctx;
      const stackLine = buildStackFieldLine(config.capture.stack, '      ');

      const bodyLines: string[] = [
        `  const __origEval = window.eval;`,
        `  const __origFunction = window.Function;`,
        `  let __callCount = 0;`,
        ``,
        `  window.eval = function(code) {`,
        `    __callCount++;`,
        `    const hookData = {`,
        `      hookId: '${hookId}', target: 'eval', timestamp: Date.now(),`,
        `      callCount: __callCount,`,
        `      codePreview: String(code).slice(0, 500),`,
        `      codeLength: String(code).length,`,
        ...(stackLine ? [stackLine] : []),
        `    };`,
      ];

      if (config.store.console) {
        bodyLines.push(`    console.log('[${hookId}] eval', hookData);`);
      }

      bodyLines.push(...buildPushRecordLines(ctx, 'hookData', '    '));

      if (config.action === 'block') {
        bodyLines.push(`    hookData.blocked = true;`, `    return undefined;`);
      } else {
        bodyLines.push(`    return __origEval.call(this, code);`);
      }
      bodyLines.push(`  };`);

      bodyLines.push(
        `  window.Function = function(...funcArgs) {`,
        `    __callCount++;`,
        `    const hookData = {`,
        `      hookId: '${hookId}', target: 'Function', timestamp: Date.now(),`,
        `      callCount: __callCount,`,
        `      codePreview: funcArgs.map(a => String(a).slice(0, 200)).join(', '),`,
        `    };`,
      );

      if (config.store.console) {
        bodyLines.push(`    console.log('[${hookId}] Function()', hookData);`);
      }

      bodyLines.push(
        ...buildPushRecordLines(ctx, 'hookData', '    '),
        `    return new __origFunction(...funcArgs);`,
        `  };`,
        `  window.Function.prototype = __origFunction.prototype;`,
      );

      return wrapHookIIFE(ctx, {
        headerComment: 'Hook: eval & Function',
        readyMessage: `[${hookId}] ✅ Hooked: eval & Function`,
        bodyLines,
        restore: {
          target: 'eval & Function',
          body: 'window.eval = __origEval; window.Function = __origFunction;',
        },
      });
    },
  };
}

/**
 * object-method 类型 — Hook 对象的方法
 * params: { object: string, method: string }
 */
function createObjectMethodPlugin(): HookTypePlugin {
  return {
    name: 'object-method',
    description: 'Hook any method on an object',
    apply(builder, params) {
      const obj = params.object as string;
      const method = params.method as string;
      if (!obj || !method)
        throw new Error(
          '[object-method] params.object and params.method are required',
        );
      return builder.intercept(`${obj}.${method}`, `${obj}.${method}`);
    },
  };
}

/**
 * custom 类型 — 用户完全自定义
 * params: { script: string }
 */
function createCustomPlugin(): HookTypePlugin {
  return {
    name: 'custom',
    description: 'Inject fully custom hook code',
    apply(builder) {
      return builder;
    },
    customBuild(_builder, params) {
      const script = params.script as string;
      if (!script) throw new Error('[custom] params.script is required');
      return script;
    },
  };
}
