/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */
import {Script} from 'node:vm';

import type {Page} from '../../third_party/index.js';

import type {DebuggerManager} from './DebuggerManager.js';
import {
  resolveLogpointTargets,
  type LogpointTarget,
  type Resolution,
} from './LogpointSourceMaps.js';
import type {BreakpointInfo} from './types.js';

export interface LogpointOptions {
  url: string;
  lineNumber: number;
  columnNumber?: number;
  expression: string;
}
export interface Logpoint extends LogpointOptions {
  status: 'pending' | 'bound' | 'failed';
  sourceMapped: boolean;
  generatedLocations: Array<{
    url: string;
    scriptId: string;
    lineNumber: number;
    columnNumber: number;
  }>;
  error?: string;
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

interface ActivePoint extends Resolution {
  entries: BreakpointInfo[];
}

export class LogpointManager {
  #records: ActivePoint[] = [];
  #installed = new Map<string, BreakpointInfo>();
  #debugger?: DebuggerManager;
  #unwatch?: () => void;
  #desired: LogpointOptions[] = [];
  #sourceMaps: Record<string, string> = {};
  #queue = Promise.resolve();
  #refreshQueued = false;

  constructor(private readonly page?: Page) {}

  async setLogpoints(
    manager: DebuggerManager,
    desired: LogpointOptions[],
    sourceMaps: Record<string, string> = {},
  ): Promise<Logpoint[]> {
    desired.forEach(item => validateLogpointExpression(item.expression));
    if (this.#debugger !== manager) {
      this.clear();
      this.#debugger = manager;
    }
    this.#desired = desired;
    this.#sourceMaps = sourceMaps;
    if (desired.length && !this.#unwatch) this.#watch(manager);
    await this.#enqueue(manager);
    const points = this.getLogpoints();
    if (!desired.length) this.clear();
    const errors = points
      .filter(point => point.error)
      .map(point => point.url + ': ' + point.error);
    if (errors.length) {
      this.#desired = this.#records
        .filter(point => point.entries.length)
        .map(point => point.options);
      if (!this.#desired.length) this.clear();
      throw new LogpointError(
        'Failed to bind logpoint(s): ' + errors.join('; '),
        points,
      );
    }
    return points;
  }

  #watch(manager: DebuggerManager): void {
    const client = manager.getClient?.();
    if (!client) return;
    const onParsed = ({
      url,
      sourceMapURL,
    }: {
      url: string;
      sourceMapURL?: string;
    }) => {
      if (!url || this.#refreshQueued) return;
      if (
        !sourceMapURL &&
        !Object.hasOwn(this.#sourceMaps, url) &&
        !this.#desired.some(item => url.endsWith(item.url))
      )
        return;
      this.#refreshQueued = true;
      // Coalesce parsing bursts, including scripts parsed while reading a large map.
      setImmediate(() => {
        if (this.#debugger !== manager) return;
        this.#queue = this.#queue
          .then(async () => {
            this.#refreshQueued = false;
            if (this.#desired.length) await this.#reconcile(manager);
          })
          .catch(() => undefined);
      });
    };
    client.on('Debugger.scriptParsed', onParsed);
    this.#unwatch = () => client.off('Debugger.scriptParsed', onParsed);
  }

  #enqueue(manager: DebuggerManager): Promise<void> {
    const result = this.#queue.then(() => this.#reconcile(manager));
    this.#queue = result.catch(() => undefined);
    return result;
  }

  #scripts(manager: DebuggerManager) {
    return manager
      .getScripts()
      .filter(
        script =>
          script.executionContextId === undefined ||
          manager.getExecutionContextById(script.executionContextId),
      );
  }

  async #reconcile(manager: DebuggerManager): Promise<void> {
    if (manager !== this.#debugger) return;
    const plans = await resolveLogpointTargets(
      this.page,
      this.#scripts(manager),
      this.#desired,
      this.#sourceMaps,
    );
    if (manager !== this.#debugger) return;
    const points = new Map<string, ActivePoint>();
    for (const plan of plans) {
      const {url, lineNumber, columnNumber} = plan.options;
      points.set(JSON.stringify([url, lineNumber, columnNumber]), {
        ...plan,
        entries: [],
      });
    }
    const targets = new Map<
      string,
      {
        point: ActivePoint;
        target: LogpointTarget;
        condition: string;
      }
    >();
    for (const point of points.values()) {
      const condition = `((() => { console.log(${point.options.expression}); return false; })())`;
      for (const target of point.targets) {
        const key = JSON.stringify(target);
        const previous = targets.get(key);
        if (previous && previous.point !== point)
          previous.point.error =
            'Another logpoint targets the same generated location';
        targets.set(key, {point, target, condition});
      }
    }
    for (const [key, bp] of this.#installed) {
      if (!manager.getBreakpoint || manager.getBreakpoint(bp.breakpointId)) {
        if (targets.has(key) && targets.get(key).condition === bp.condition)
          continue;
        try {
          await manager.removeBreakpoint(bp.breakpointId);
        } catch (error) {
          throw new LogpointError(
            'Could not remove logpoint: ' + error.message,
            this.getLogpoints(),
          );
        }
      }
      this.#installed.delete(key);
    }
    for (const [key, {point, target, condition}] of targets) {
      if (manager !== this.#debugger) return;
      try {
        let bp = this.#installed.get(key);
        if (!bp) {
          const {scriptId, url, lineNumber, columnNumber} = target;
          const location = {lineNumber, columnNumber, condition};
          bp = scriptId
            ? await manager.setBreakpoint({scriptId, ...location})
            : await manager.setBreakpointByUrl({url, ...location});
          if (manager !== this.#debugger) return;
          this.#installed.set(key, bp);
        }
        point.entries.push(bp);
      } catch (error) {
        point.error = error.message;
      }
    }
    this.#records = [...points.values()];
  }

  getLogpoints(): Logpoint[] {
    if (!this.#debugger) return [];
    const scripts = new Map(
      this.#scripts(this.#debugger).map(script => [
        script.scriptId,
        script.url,
      ]),
    );
    return this.#records.map(({options, error, entries, sourceMapped}) => {
      const generatedLocations: Logpoint['generatedLocations'] = [];
      for (const entry of entries) {
        for (const location of entry.resolvedLocations ?? []) {
          const url = scripts.get(location.scriptId);
          if (url !== undefined)
            generatedLocations.push({
              url,
              scriptId: location.scriptId,
              lineNumber: location.lineNumber + 1,
              columnNumber: (location.columnNumber ?? 0) + 1,
            });
        }
      }
      const bound = generatedLocations.length > 0;
      return {
        ...options,
        breakpointId: entries[0]?.breakpointId ?? '',
        bound,
        sourceMapped: !!sourceMapped,
        status: error ? 'failed' : bound ? 'bound' : 'pending',
        generatedLocations,
        ...(error ? {error} : {}),
      };
    });
  }

  clear(): void {
    this.#unwatch?.();
    this.#unwatch = undefined;
    this.#debugger = undefined;
    this.#refreshQueued = false;
    this.#records = [];
    this.#installed.clear();
    this.#desired = [];
    this.#sourceMaps = {};
  }
}

export function formatLogpoints(logpoints: Logpoint[]): string {
  if (logpoints.length === 0) return 'No logpoints are active on this page.';
  return logpoints
    .map(
      lp =>
        `${lp.url}:${lp.lineNumber}${lp.columnNumber !== undefined ? `:${lp.columnNumber}` : ''} [${lp.status}] ${lp.expression}`,
    )
    .join('\n');
}
