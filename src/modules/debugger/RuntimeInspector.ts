/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * RuntimeInspector — 浏览器存储读取与对象深度检查领域逻辑（L1）。
 */

import type {Frame, Page} from '../../third_party/index.js';
import {createToolError, ErrorCodes} from '../../utils/errors.js';

import {evaluateInPageRuntime} from './evaluateInPageRuntime.js';

export type StorageType = 'all' | 'cookies' | 'localStorage' | 'sessionStorage';

export interface StorageReadResult {
  type: StorageType;
  filter: string | null;
  storage: Record<string, unknown>;
  cookieHeader?: string;
  cookieDetails?: Array<Record<string, unknown>>;
}

export function buildStorageReadScript(
  type: StorageType,
  filter?: string,
): string {
  return `
(function() {
  const type = ${JSON.stringify(type)};
  const filter = ${JSON.stringify(filter)};
  const result = {};

  function matchFilter(key) {
    if (!filter) return true;
    return key.toLowerCase().includes(filter.toLowerCase());
  }

  function readNamedStorage(storage) {
    const out = {};
    for (let i = 0; i < storage.length; i++) {
      const key = storage.key(i);
      if (!key || !matchFilter(key)) continue;
      try {
        const value = storage.getItem(key);
        try {
          out[key] = JSON.parse(value);
        } catch {
          out[key] = value;
        }
      } catch {
        out[key] = '[Error reading]';
      }
    }
    return out;
  }

  if (type === 'all' || type === 'localStorage') {
    result.localStorage = readNamedStorage(localStorage);
  }

  if (type === 'all' || type === 'sessionStorage') {
    result.sessionStorage = readNamedStorage(sessionStorage);
  }

  return result;
})();
`;
}

export async function readBrowserStorage(params: {
  page?: Page | null;
  getFrame?: () => Frame;
  type: StorageType;
  filter?: string;
}): Promise<StorageReadResult> {
  const {page, getFrame, type, filter} = params;
  const result: Record<string, unknown> = {};
  let cookieHeader: string | undefined;
  let cookieDetails: Array<Record<string, unknown>> | undefined;

  if ((type === 'all' || type === 'cookies') && page) {
    let cookies: Array<{
      name: string;
      value: string;
      domain?: string;
      path?: string;
    }> = [];
    try {
      cookies = (await page.context().cookies(page.url())).filter(
        cookie =>
          !filter || cookie.name.toLowerCase().includes(filter.toLowerCase()),
      );
    } catch {
      // 某些运行环境未暴露 Storage.getCookies，允许捕获失败并降级
    }

    if (cookies.length === 0) {
      try {
        const rawCookie = await page.evaluate(() => document.cookie);
        if (rawCookie) {
          cookies = rawCookie
            .split(';')
            .map(pair => {
              const [name, ...rest] = pair.trim().split('=');
              return {
                name,
                value: rest.join('='),
                domain: '',
                path: '/',
              };
            })
            .filter(
              c =>
                Boolean(c.name) &&
                (!filter ||
                  c.name.toLowerCase().includes(filter.toLowerCase())),
            );
        }
      } catch {
        // 忽略 evaluate 错误
      }
    }

    result.cookies = Object.fromEntries(
      cookies.map(cookie => [cookie.name, cookie.value]),
    );
    cookieHeader = cookies
      .map(cookie => `${cookie.name}=${cookie.value}`)
      .join('; ');
    cookieDetails = cookies as unknown as Array<Record<string, unknown>>;
  }

  if (
    type === 'all' ||
    type === 'localStorage' ||
    type === 'sessionStorage'
  ) {
    if (!getFrame) {
      throw createToolError(ErrorCodes.FRAME_REQUIRED, '当前没有可用的 Frame', {
        toolName: 'get_storage',
      });
    }
    const frame = getFrame();
    const storageCode = buildStorageReadScript(type, filter);
    Object.assign(result, await frame.evaluate(storageCode));
  }

  return {
    type: type || 'all',
    filter: filter || null,
    storage: result,
    ...(cookieHeader === undefined ? {} : {cookieHeader, cookieDetails}),
  };
}

export function buildInspectObjectScript(params: {
  expression: string;
  depth: number;
  showMethods: boolean;
  showPrototype: boolean;
}): string {
  const {expression, depth, showMethods, showPrototype} = params;
  return `
(function() {
  const maxDepth = ${depth};
  const showMethods = ${showMethods};
  const showPrototype = ${showPrototype};

  let target;
  try {
    target = (0, eval)(${JSON.stringify(expression)});
  } catch(e) {
    return { error: 'Cannot evaluate: ' + e.message };
  }

  if (target === null) return { type: 'null', value: null };
  if (target === undefined) return { type: 'undefined', value: undefined };

  const seen = new WeakSet();

  function inspect(obj, currentDepth) {
    if (currentDepth > maxDepth) return '[Max depth reached]';
    if (obj === null) return null;
    if (obj === undefined) return undefined;

    const type = typeof obj;
    if (type !== 'object' && type !== 'function') return obj;

    if (seen.has(obj)) return '[Circular]';
    seen.add(obj);

    if (Array.isArray(obj)) {
      if (obj.length > 100) return '[Array(' + obj.length + ')]';
      return obj.slice(0, 20).map(item => inspect(item, currentDepth + 1));
    }

    const result = {};
    const props = Object.getOwnPropertyNames(obj);

    for (const prop of props.slice(0, 50)) {
      try {
        const value = obj[prop];
        const valueType = typeof value;

        if (valueType === 'function') {
          if (showMethods) {
            result[prop] = '[Function: ' + (value.name || 'anonymous') + ']';
          }
        } else if (valueType === 'object' && value !== null) {
          result[prop] = inspect(value, currentDepth + 1);
        } else {
          result[prop] = value;
        }
      } catch(e) {
        result[prop] = '[Error: ' + e.message + ']';
      }
    }

    if (props.length > 50) {
      result['...'] = (props.length - 50) + ' more properties';
    }

    return result;
  }

  const result = {
    type: typeof target,
    constructor: target.constructor?.name,
    value: inspect(target, 0),
  };

  if (showPrototype && (typeof target === 'object' || typeof target === 'function') && target !== null) {
    const protoChain = [];
    let proto = Object.getPrototypeOf(target);
    while (proto && protoChain.length < 5) {
      protoChain.push(proto.constructor?.name || 'Object');
      proto = Object.getPrototypeOf(proto);
    }
    result.prototypeChain = protoChain;
  }

  return result;
})()
`;
}

export async function inspectRuntimeObject(
  frame: Frame,
  params: {
    expression: string;
    depth: number;
    showMethods: boolean;
    showPrototype: boolean;
  },
): Promise<Record<string, unknown>> {
  const result = await evaluateInPageRuntime<Record<string, unknown>>(
    frame,
    buildInspectObjectScript(params),
  );
  if (result && typeof result === 'object' && 'error' in result) {
    throw createToolError(
      ErrorCodes.RUNTIME,
      String((result as {error: unknown}).error),
      {toolName: 'inspect_object', expression: params.expression},
    );
  }
  return result;
}
