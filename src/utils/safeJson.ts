/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */
/* eslint-disable @typescript-eslint/no-explicit-any */

export function safeStringify(
  data: any,
  space?: number,
  maxDepth = 10,
): string {
  const seen = new WeakSet();
  let depth = 0;

  const replacer = (_key: string, value: any): any => {
    if (value === undefined) return '[undefined]';
    if (typeof value === 'bigint') return `[BigInt: ${value.toString()}]`;
    if (typeof value === 'function')
      return `[Function: ${value.name || 'anonymous'}]`;
    if (typeof value === 'symbol') return `[Symbol: ${value.toString()}]`;
    if (value instanceof Error)
      return {
        __type: 'Error',
        name: value.name,
        message: value.message,
        stack: value.stack,
      };
    if (value instanceof RegExp)
      return {__type: 'RegExp', source: value.source, flags: value.flags};
    if (value instanceof Date)
      return {__type: 'Date', value: value.toISOString()};
    if (value !== null && typeof value === 'object') {
      depth++;
      if (depth > maxDepth) {
        depth--;
        return '[Max depth exceeded]';
      }
      if (seen.has(value)) return '[Circular Reference]';
      seen.add(value);
      depth--;
    }
    return value;
  };

  try {
    return JSON.stringify(data, replacer, space);
  } catch (error) {
    return `[Serialization Error: ${error instanceof Error ? error.message : String(error)}]`;
  }
}

export function safeParse(text: string): any {
  try {
    return JSON.parse(
      typeof text === 'string' ? text.replace(/^\uFEFF/, '') : text,
    );
  } catch {
    return null;
  }
}
