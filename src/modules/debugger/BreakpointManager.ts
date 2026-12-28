/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */
import type {CDPSession} from '../../third_party/index.js';
import {logger} from '../../utils/logger.js';

import type {SourceIndex} from './SourceIndex.js';
import type {
  BreakpointInfo,
  BreakpointLocation,
  DebuggerBreakpointResolvedEvent,
  Location,
} from './types.js';

export const MINIFIED_LINE_THRESHOLD = 100_000;

export interface SetBreakpointByTextParams {
  text: string;
  urlFilter?: string;
  occurrence: number;
  condition?: string;
}

export interface SetBreakpointByTextResult {
  breakpointId: string;
  url: string;
  lineNumber: number;
  columnNumber: number;
  condition: string | null;
  contextPreview: string | null;
  hint: string;
}

export interface InstallFunctionTraceParams {
  target: string;
  urlFilter?: string;
  logArgs: boolean;
  logStack: boolean;
  hookId?: string;
}

export interface InstallFunctionTraceResult {
  traceId: string;
  target: string;
  breakpointId: string;
  url: string;
  lineNumber: number;
  columnNumber: number;
  mode: string;
  hint: string;
  stopCommand: string;
}

export class BreakpointManager {
  private breakpoints = new Map<string, BreakpointInfo>();
  private breakpointResolvedListener:
    | ((p: DebuggerBreakpointResolvedEvent) => void)
    | null = null;
  private scriptParsedListener:
    | ((p: {resolvedBreakpoints?: DebuggerBreakpointResolvedEvent[]}) => void)
    | null = null;

  constructor(private getCDPSession: () => CDPSession) {}

  attachListeners(session: CDPSession): void {
    this.breakpointResolvedListener = p => this.handleBreakpointResolved(p);
    this.scriptParsedListener = p =>
      (p.resolvedBreakpoints ?? []).forEach(bp =>
        this.handleBreakpointResolved(bp),
      );
    session.on('Debugger.breakpointResolved', this.breakpointResolvedListener);
    session.on('Debugger.scriptParsed', this.scriptParsedListener);
  }

  detachListeners(session: CDPSession): void {
    if (this.breakpointResolvedListener) {
      session.off(
        'Debugger.breakpointResolved',
        this.breakpointResolvedListener,
      );
      this.breakpointResolvedListener = null;
    }
    if (this.scriptParsedListener) {
      session.off('Debugger.scriptParsed', this.scriptParsedListener);
      this.scriptParsedListener = null;
    }
  }

  clearAllState(): void {
    this.breakpoints.clear();
  }

  private validatePos(lineNumber: number, columnNumber?: number): void {
    if (lineNumber < 0)
      throw new Error('lineNumber must be a non-negative number');
    if (columnNumber !== undefined && columnNumber < 0)
      throw new Error('columnNumber must be a non-negative number');
  }

  private registerBreakpoint(
    breakpointId: string,
    location: BreakpointLocation,
    resolvedLocations: Location[],
    condition?: string,
  ): BreakpointInfo {
    const info: BreakpointInfo = {
      breakpointId,
      location,
      requestedLocation: location,
      resolvedLocations,
      condition,
      enabled: true,
      hitCount: 0,
      createdAt: Date.now(),
    };
    this.breakpoints.set(breakpointId, info);
    return info;
  }

  async setBreakpointByUrl(params: {
    url: string;
    lineNumber: number;
    columnNumber?: number;
    condition?: string;
  }): Promise<BreakpointInfo> {
    if (!params.url) throw new Error('url parameter is required');
    this.validatePos(params.lineNumber, params.columnNumber);
    const res = await this.getCDPSession().send(
      'Debugger.setBreakpointByUrl',
      params,
    );
    return this.registerBreakpoint(
      res.breakpointId,
      {
        url: params.url,
        lineNumber: params.lineNumber,
        columnNumber: params.columnNumber,
      },
      Array.isArray(res.locations) ? res.locations : [],
      params.condition,
    );
  }

  async setBreakpointByUrlRegex(params: {
    urlRegex: string;
    lineNumber: number;
    columnNumber?: number;
    condition?: string;
  }): Promise<BreakpointInfo> {
    if (!params.urlRegex) throw new Error('urlRegex parameter is required');
    this.validatePos(params.lineNumber, params.columnNumber);
    const res = await this.getCDPSession().send(
      'Debugger.setBreakpointByUrl',
      params as never,
    );
    return this.registerBreakpoint(
      res.breakpointId,
      {
        url: params.urlRegex,
        lineNumber: params.lineNumber,
        columnNumber: params.columnNumber,
      },
      Array.isArray(res.locations) ? res.locations : [],
      params.condition,
    );
  }

  async setBreakpoint(params: {
    scriptId: string;
    lineNumber: number;
    columnNumber?: number;
    condition?: string;
  }): Promise<BreakpointInfo> {
    if (!params.scriptId) throw new Error('scriptId parameter is required');
    this.validatePos(params.lineNumber, params.columnNumber);
    const res = await this.getCDPSession().send('Debugger.setBreakpoint', {
      location: {
        scriptId: params.scriptId,
        lineNumber: params.lineNumber,
        columnNumber: params.columnNumber,
      },
      condition: params.condition,
    });
    return this.registerBreakpoint(
      res.breakpointId,
      {
        scriptId: params.scriptId,
        lineNumber: params.lineNumber,
        columnNumber: params.columnNumber,
      },
      res.actualLocation ? [res.actualLocation] : [],
      params.condition,
    );
  }

  async removeBreakpoint(breakpointId: string): Promise<void> {
    if (!breakpointId) throw new Error('breakpointId parameter is required');
    if (!this.breakpoints.has(breakpointId))
      throw new Error(
        `Breakpoint not found: ${breakpointId}. Use listBreakpoints() to see active breakpoints.`,
      );
    await this.getCDPSession().send('Debugger.removeBreakpoint', {
      breakpointId,
    });
    this.breakpoints.delete(breakpointId);
  }

  async setXhrBreakpoint(url: string): Promise<void> {
    await this.getCDPSession().send('DOMDebugger.setXHRBreakpoint', {url});
  }

  async removeXhrBreakpoint(url: string): Promise<void> {
    await this.getCDPSession().send('DOMDebugger.removeXHRBreakpoint', {url});
  }

  async setBreakpointByText(
    sourceIndex: SourceIndex,
    params: SetBreakpointByTextParams,
  ): Promise<SetBreakpointByTextResult> {
    const {text, urlFilter, occurrence, condition} = params;
    const anchor = await sourceIndex.resolveTextAnchor({
      kind: 'text',
      text,
      urlFilter,
      occurrence,
      toolName: 'set_breakpoint_on_text',
    });

    const breakpointInfo = await this.setBreakpointByUrl({
      url: anchor.url,
      lineNumber: anchor.cdpLine,
      columnNumber: anchor.columnNumber,
      condition,
    });

    return {
      breakpointId: breakpointInfo.breakpointId,
      url: anchor.url,
      lineNumber: anchor.lineNumber,
      columnNumber: anchor.columnNumber,
      condition: condition || null,
      contextPreview: anchor.contextPreview,
      hint: '如果执行卡住，先运行 resume。如果总是在同一位置暂停，移除断点后改用 trace_function 或 create_hook(type="function", inject=true)。',
    };
  }

  async installFunctionTrace(
    sourceIndex: SourceIndex,
    params: InstallFunctionTraceParams,
  ): Promise<InstallFunctionTraceResult> {
    const {target, urlFilter, logArgs, logStack, hookId} = params;
    const patterns = [
      `function ${target}`,
      `${target}=function`,
      `${target} = function`,
      `${target}=(`,
      `${target} = (`,
      `${target}(`,
      `${target}:function`,
      `${target}: function`,
    ];

    const anchor = await sourceIndex.resolveTextAnchor({
      kind: 'patterns',
      target,
      patterns,
      urlFilter,
      maxLineLength: MINIFIED_LINE_THRESHOLD,
      toolName: 'trace_function',
    });

    const traceLabel = JSON.stringify(
      `[Trace ${hookId || target}] ${target} called`,
    );
    const logParts = [traceLabel];
    if (logArgs) {
      logParts.push(`'args:'`);
      logParts.push(`JSON.stringify(Array.from(arguments)).slice(0,500)`);
    }
    if (logStack) {
      logParts.push(`'stack:'`);
      logParts.push(
        `new Error().stack?.split('\\n').slice(2, 6).map(s => s.trim())`,
      );
    }
    const logExpr = `console.log(${logParts.join(', ')})`;
    const condition = logStack ? logExpr : `(${logExpr}, false)`;

    const breakpointInfo = await this.setBreakpointByUrl({
      url: anchor.url,
      lineNumber: anchor.cdpLine,
      columnNumber: anchor.columnNumber,
      condition,
    });

    return {
      traceId: hookId || target,
      target,
      breakpointId: breakpointInfo.breakpointId,
      url: anchor.url,
      lineNumber: anchor.lineNumber,
      columnNumber: anchor.columnNumber,
      mode: logStack ? 'pause on call' : 'Log only (no pause)',
      hint: '调用将被记录到控制台。使用 list_console_messages 查看。',
      stopCommand: `remove_breakpoint(breakpointId: "${breakpointInfo.breakpointId}")`,
    };
  }

  listBreakpoints(): BreakpointInfo[] {
    return Array.from(this.breakpoints.values());
  }
  getBreakpoint(breakpointId: string): BreakpointInfo | undefined {
    return this.breakpoints.get(breakpointId);
  }

  incrementHitCounts(hitBreakpoints?: string[]): void {
    for (const id of hitBreakpoints ?? []) {
      const bp = this.breakpoints.get(id);
      if (bp) bp.hitCount++;
    }
  }

  private handleBreakpointResolved(
    params: DebuggerBreakpointResolvedEvent,
  ): void {
    const bp = this.breakpoints.get(params.breakpointId);
    const loc = params.location as
      | {scriptId?: string; lineNumber?: number; columnNumber?: number}
      | undefined;
    if (!bp || !loc) return;
    if (
      typeof loc.scriptId === 'string' &&
      typeof loc.lineNumber === 'number'
    ) {
      const resolved: Location = {
        scriptId: loc.scriptId,
        lineNumber: loc.lineNumber,
        columnNumber: loc.columnNumber,
      };
      const existing = bp.resolvedLocations ?? [];
      if (
        !existing.some(
          e =>
            e.scriptId === resolved.scriptId &&
            e.lineNumber === resolved.lineNumber &&
            e.columnNumber === resolved.columnNumber,
        )
      ) {
        bp.resolvedLocations = [...existing, resolved];
      }
    }
    bp.location = {
      scriptId: loc.scriptId ?? bp.location.scriptId,
      url: bp.location.url,
      lineNumber: loc.lineNumber ?? bp.location.lineNumber,
      columnNumber: loc.columnNumber ?? bp.location.columnNumber,
    };
    logger.info('Breakpoint resolved', {
      breakpointId: params.breakpointId,
      location: bp.location,
    });
  }
}
