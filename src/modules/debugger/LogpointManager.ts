/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */
import {Script} from 'node:vm';

import type {DebuggerManager} from './DebuggerManager.js';

export interface LogpointOptions {
  url: string;
  lineNumber: number;
  columnNumber?: number;
  expression: string;
}
export interface Logpoint {
  url: string;
  lineNumber: number;
  columnNumber?: number;
  expression: string;
  breakpointId: string;
  bound: boolean;
}

export class LogpointError extends Error {
  readonly logpoints: Logpoint[];
  constructor(message: string, logpoints: Logpoint[]) {
    super(message);
    this.name = 'LogpointError';
    this.logpoints = logpoints;
  }
}

export const LOGPOINT_FORMAT =
  '<url>:<lineNumber>[:<columnNumber>] <expression>';

export function parseLogpoint(text: string): LogpointOptions {
  const match = /^(\S+?):(\d+)(?::(\d+))?\s+(\S.*)$/s.exec(text.trim());
  if (!match)
    throw new Error(
      `Invalid logpoint "${text}". Expected the format ${LOGPOINT_FORMAT}, for example "src/app.ts:42 'total', cart.total".`,
    );
  const [, url, lineNumber, columnNumber, expression] = match;
  const lp: LogpointOptions = {
    url,
    lineNumber: Number(lineNumber),
    expression,
    ...(columnNumber !== undefined ? {columnNumber: Number(columnNumber)} : {}),
  };
  if (lp.lineNumber < 1 || lp.columnNumber === 0)
    throw new Error(
      `Invalid logpoint "${text}": line and column numbers are 1-based.`,
    );
  return lp;
}

export function validateLogpointExpression(expression: string): void {
  try {
    new Script(`console.log(${expression})`);
  } catch (e) {
    throw new Error(
      `The logpoint expression \`${expression}\` does not compile: ${e instanceof Error ? e.message : String(e)}. Provide the expression like arguments to console.log(...).`,
    );
  }
}

function resolveScriptUrl(
  scripts: Array<{url?: string}>,
  requestedUrl: string,
): string {
  const exact = scripts.find(s => s.url === requestedUrl);
  if (exact?.url) return exact.url;
  const suffix = requestedUrl.startsWith('/')
    ? requestedUrl
    : `/${requestedUrl}`;
  const matches = scripts.filter(
    s =>
      typeof s.url === 'string' &&
      (s.url.endsWith(suffix) || s.url.endsWith(requestedUrl)),
  );
  return matches.length === 1 && matches[0]?.url
    ? matches[0].url
    : requestedUrl;
}

export class LogpointManager {
  readonly #records = new Map<string, Logpoint>();

  async setLogpoints(
    debuggerManager: DebuggerManager,
    desired: LogpointOptions[],
  ): Promise<Logpoint[]> {
    desired.forEach(item => validateLogpointExpression(item.expression));
    const scripts = debuggerManager.getScripts();
    const resolvedByKey = new Map<
      string,
      {options: LogpointOptions; resolvedUrl: string}
    >();
    for (const options of desired) {
      const resolvedUrl = resolveScriptUrl(scripts, options.url);
      const key = `${resolvedUrl}:${options.lineNumber}${options.columnNumber === undefined ? '' : `:${options.columnNumber}`}`;
      resolvedByKey.set(key, {options, resolvedUrl});
    }
    for (const [key, existing] of [...this.#records.entries()]) {
      const next = resolvedByKey.get(key);
      if (!next || next.options.expression !== existing.expression) {
        await debuggerManager
          .removeBreakpoint(existing.breakpointId)
          .catch(() => undefined);
        this.#records.delete(key);
      }
    }
    const failedKeys: string[] = [];
    for (const [key, {options, resolvedUrl}] of resolvedByKey.entries()) {
      if (this.#records.has(key)) continue;
      try {
        const bp = await debuggerManager.setBreakpointByUrl({
          url: resolvedUrl,
          lineNumber: options.lineNumber - 1,
          columnNumber:
            options.columnNumber !== undefined ? options.columnNumber - 1 : 0,
          condition: `((() => { console.log(${options.expression}); return false; })())`,
        });
        this.#records.set(key, {
          url: resolvedUrl,
          lineNumber: options.lineNumber,
          ...(options.columnNumber !== undefined
            ? {columnNumber: options.columnNumber}
            : {}),
          expression: options.expression,
          breakpointId: bp.breakpointId,
          bound: Boolean(bp.location || bp.breakpointId),
        });
      } catch {
        failedKeys.push(key);
      }
    }
    const logpoints = [...this.#records.values()];
    if (failedKeys.length > 0)
      throw new LogpointError(
        `Failed to bind logpoint(s) at ${failedKeys.join(', ')}.`,
        logpoints,
      );
    return logpoints;
  }

  getLogpoints(): Logpoint[] {
    return [...this.#records.values()];
  }
  clear(): void {
    this.#records.clear();
  }
}

export function formatLogpoints(logpoints: Logpoint[]): string {
  if (logpoints.length === 0) return 'No logpoints are active on this page.';
  return logpoints
    .map(
      lp =>
        `${lp.url}:${lp.lineNumber}${lp.columnNumber !== undefined ? `:${lp.columnNumber}` : ''} [${lp.bound ? 'bound' : 'pending'}] ${lp.expression}`,
    )
    .join('\n');
}
