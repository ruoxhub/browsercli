/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */
import type {CDPSession, Page} from '../../third_party/index.js';
import type {ScopeVariable} from '../../types/index.js';
import {createToolError, ErrorCodes} from '../../utils/errors.js';
import {logger} from '../../utils/logger.js';

import {
  BreakpointManager,
  type InstallFunctionTraceParams,
  type InstallFunctionTraceResult,
  type SetBreakpointByTextParams,
  type SetBreakpointByTextResult,
} from './BreakpointManager.js';
import {
  createExecutionContextInfo,
  type ExecutionContextInfo,
  type RawExecutionContextDescription,
} from './ExecutionContext.js';
import {ExecutionController} from './ExecutionController.js';
import {ScriptManager, type ScriptInfo} from './ScriptManager.js';
import {SourceIndex} from './SourceIndex.js';
import type {
  AutoRecoveryEvent,
  BreakpointInfo,
  DebuggerPausedEvent,
  PausedState,
} from './types.js';

export interface MinimalDebuggerCollector {
  getActivePage(): Promise<Page>;
}
export type {
  AutoRecoveryEvent,
  BreakpointInfo,
  CallFrame,
  DebuggerBreakpointResolvedEvent,
  DebuggerPausedEvent,
  Location,
  PausedState,
  Scope,
} from './types.js';

export class DebuggerManager {
  private cdpSession: CDPSession | null = null;
  private enabled = false;
  private pausedListener: ((p: DebuggerPausedEvent) => void) | null = null;
  private contexts = new Map<number, ExecutionContextInfo>();
  private ctxCreated?: (p: {context: RawExecutionContextDescription}) => void;
  private ctxDestroyed?: (p: {executionContextId: number}) => void;
  private ctxCleared?: () => void;

  private readonly breakpointManager: BreakpointManager;
  private readonly executionController: ExecutionController;
  private readonly scriptManager: ScriptManager;
  private breakpointLoopTracker = new Map<
    string,
    {breakpointId: string; count: number; firstHitAt: number; lastHitAt: number}
  >();
  #lastAutoRecoveryEvent: AutoRecoveryEvent | null = null;

  constructor(private collector: MinimalDebuggerCollector) {
    const getSession = () => this.requireSession();
    this.breakpointManager = new BreakpointManager(getSession);
    this.executionController = new ExecutionController(getSession);
    this.scriptManager = new ScriptManager(getSession);
  }

  private requireSession(): CDPSession {
    if (!this.cdpSession || !this.enabled)
      throw new Error('Debugger not enabled. Call init() or enable() first.');
    return this.cdpSession;
  }

  private async attachAndEnable(session: CDPSession): Promise<void> {
    this.cdpSession = session;
    this.pausedListener = p => this.handlePaused(p);
    session.on('Debugger.paused', this.pausedListener);
    this.ctxCreated = p => {
      const info = createExecutionContextInfo(p.context);
      this.contexts.set(info.id, info);
    };
    this.ctxDestroyed = p => {
      this.contexts.delete(p.executionContextId);
    };
    this.ctxCleared = () => {
      this.contexts.clear();
    };
    session.on('Runtime.executionContextCreated', this.ctxCreated);
    session.on('Runtime.executionContextDestroyed', this.ctxDestroyed);
    session.on('Runtime.executionContextsCleared', this.ctxCleared);
    this.executionController.attachListeners(session);
    this.breakpointManager.attachListeners(session);
    this.scriptManager.attachListeners(session);
    await session.send('Debugger.enable');
    await session.send('Runtime.enable');
    this.enabled = true;
  }

  async init(): Promise<void> {
    if (this.enabled) return;
    const page = await this.collector.getActivePage();
    await this.attachAndEnable(await page.context().newCDPSession(page));
  }

  async enable(client?: CDPSession): Promise<void> {
    if (!client) return this.init();
    if (!this.enabled) await this.attachAndEnable(client);
  }

  async disable(): Promise<void> {
    if (!this.enabled || !this.cdpSession) return;
    const session = this.cdpSession;
    try {
      if (this.pausedListener) {
        session.off('Debugger.paused', this.pausedListener);
        this.pausedListener = null;
      }
      if (this.ctxCreated) {
        session.off('Runtime.executionContextCreated', this.ctxCreated);
        this.ctxCreated = undefined;
      }
      if (this.ctxDestroyed) {
        session.off('Runtime.executionContextDestroyed', this.ctxDestroyed);
        this.ctxDestroyed = undefined;
      }
      if (this.ctxCleared) {
        session.off('Runtime.executionContextsCleared', this.ctxCleared);
        this.ctxCleared = undefined;
      }
      this.executionController.detachListeners(session);
      this.breakpointManager.detachListeners(session);
      this.scriptManager.detachListeners(session);
      this.scriptManager.clear();
      await session.send('Runtime.disable').catch(() => undefined);
      await session.send('Debugger.disable').catch(() => undefined);
    } finally {
      this.enabled = false;
      this.breakpointManager.clearAllState();
      this.executionController.clearState();
      this.contexts.clear();
      this.breakpointLoopTracker.clear();
      this.#lastAutoRecoveryEvent = null;
      await session.detach().catch(() => undefined);
      this.cdpSession = null;
    }
  }

  isEnabled(): boolean {
    return this.enabled;
  }
  getClient(): CDPSession | null {
    return this.cdpSession;
  }
  getBreakpoints(): BreakpointInfo[] {
    return this.breakpointManager.listBreakpoints();
  }
  listBreakpoints(): BreakpointInfo[] {
    return this.breakpointManager.listBreakpoints();
  }
  getBreakpoint(id: string): BreakpointInfo | undefined {
    return this.breakpointManager.getBreakpoint(id);
  }
  setBreakpointByUrl(p: {
    url: string;
    lineNumber: number;
    columnNumber?: number;
    condition?: string;
  }) {
    return this.breakpointManager.setBreakpointByUrl(p);
  }
  setBreakpointByUrlRegex(p: {
    urlRegex: string;
    lineNumber: number;
    columnNumber?: number;
    condition?: string;
  }) {
    return this.breakpointManager.setBreakpointByUrlRegex(p);
  }
  setBreakpoint(p: {
    scriptId: string;
    lineNumber: number;
    columnNumber?: number;
    condition?: string;
  }) {
    return this.breakpointManager.setBreakpoint(p);
  }
  removeBreakpoint(id: string) {
    return this.breakpointManager.removeBreakpoint(id);
  }
  async setXhrBreakpoint(url: string): Promise<void> {
    if (!this.cdpSession) {
      throw createToolError(ErrorCodes.CONNECTION, 'Debugger 客户端不可用。', {
        toolName: 'break_on_xhr',
      });
    }
    return await this.breakpointManager.setXhrBreakpoint(url);
  }
  async removeXhrBreakpoint(url: string): Promise<void> {
    if (!this.cdpSession) {
      throw createToolError(ErrorCodes.CONNECTION, 'Debugger 客户端不可用。', {
        toolName: 'remove_xhr_breakpoint',
      });
    }
    return await this.breakpointManager.removeXhrBreakpoint(url);
  }
  async setBreakpointByText(
    params: SetBreakpointByTextParams,
  ): Promise<SetBreakpointByTextResult> {
    const sourceIndex = new SourceIndex({getLive: async () => this});
    return await this.breakpointManager.setBreakpointByText(
      sourceIndex,
      params,
    );
  }
  async installFunctionTrace(
    params: InstallFunctionTraceParams,
  ): Promise<InstallFunctionTraceResult> {
    if (!this.isEnabled()) {
      throw createToolError(
        ErrorCodes.PREREQUISITE,
        '调试器未启用，请先选择页面。',
        {toolName: 'trace_function', target: params.target},
      );
    }
    const sourceIndex = new SourceIndex({getLive: async () => this});
    return await this.breakpointManager.installFunctionTrace(
      sourceIndex,
      params,
    );
  }
  pause() {
    return this.executionController.pause();
  }
  resume() {
    return this.executionController.resume();
  }
  stepInto() {
    return this.executionController.stepInto();
  }
  stepOver() {
    return this.executionController.stepOver();
  }
  stepOut() {
    return this.executionController.stepOut();
  }
  getPausedState(): PausedState | null {
    return this.executionController.getPausedState();
  }
  isPaused(): boolean {
    return this.executionController.isPaused();
  }
  waitForPaused(timeout = 30000): Promise<PausedState> {
    return this.executionController.waitForPaused(timeout);
  }
  evaluateOnCallFrame(p: {
    callFrameId: string;
    expression: string;
    returnByValue?: boolean;
    generatePreview?: boolean;
  }) {
    return this.executionController.evaluateOnCallFrame(p);
  }
  getScripts(): ScriptInfo[] {
    return this.scriptManager.getAllScriptsSync();
  }
  getScriptById(id: string): ScriptInfo | undefined {
    return this.scriptManager.getScriptById(id);
  }
  getScriptsByUrlPattern(pattern: string): Promise<ScriptInfo[]> {
    return this.scriptManager.findScriptsByUrl(pattern);
  }
  getScriptSourcePath(id: string, filePath?: string): Promise<string | null> {
    return this.scriptManager.getScriptSourcePath(id, filePath);
  }
  getExecutionContexts(): ExecutionContextInfo[] {
    return Array.from(this.contexts.values());
  }
  getExecutionContextById(id: number): ExecutionContextInfo | undefined {
    return this.contexts.get(id);
  }

  async getScriptSource(scriptId: string): Promise<string> {
    const script = await this.scriptManager.getScriptSource(scriptId);
    if (!script?.sourcePath) {
      const loadErr = (script as unknown as {loadError?: Error})?.loadError;
      throw new Error(
        loadErr
          ? `Failed to get script source for ${scriptId}: ${loadErr.message || loadErr}`
          : `Script source not found: ${scriptId}`,
      );
    }
    const content = this.scriptManager.getScriptContent(scriptId);
    if (!content) throw new Error(`Script source file missing: ${scriptId}`);
    return content;
  }

  async searchInScripts(
    query: string,
    options: {caseSensitive?: boolean; isRegex?: boolean} = {},
  ) {
    const r = await this.scriptManager.searchInScripts(query, options);
    return {
      query: r.keyword,
      matches: r.matches.map(m => ({
        scriptId: m.scriptId,
        url: m.url,
        lineNumber: m.lineNumber,
        column: m.column,
        lineContent: m.lineContent,
      })),
    };
  }

  async getScopeVariablesForObjectId(
    objectId: string,
  ): Promise<ScopeVariable[]> {
    const props = await this.requireSession().send('Runtime.getProperties', {
      objectId,
      ownProperties: true,
      accessorPropertiesOnly: false,
      generatePreview: true,
    });
    const out: ScopeVariable[] = [];
    for (const p of props.result) {
      if (
        p.name === '__proto__' ||
        p.name.startsWith('__') ||
        p.name === 'this' ||
        !p.value
      )
        continue;
      out.push({
        name: p.name,
        type: p.value.type,
        value: p.value.value ?? p.value.description ?? `[${p.value.type}]`,
        objectId: p.value.objectId,
        scope: 'local',
      });
    }
    return out;
  }

  private handlePaused(params: DebuggerPausedEvent): void {
    this.executionController.setPausedState(params);
    this.breakpointManager.incrementHitCounts(params.hitBreakpoints);
    void this.#handlePotentialBreakpointLoop(params);
  }

  async #handlePotentialBreakpointLoop(
    event: DebuggerPausedEvent,
  ): Promise<void> {
    const breakpointId = event.hitBreakpoints?.[0];
    if (!breakpointId) return;
    const loc = event.callFrames?.[0]?.location;
    const signature = `${breakpointId}|${loc?.scriptId ?? 'unknown'}:${loc?.lineNumber ?? -1}:${loc?.columnNumber ?? -1}`;
    const now = Date.now(),
      tracked = this.breakpointLoopTracker.get(signature);
    if (!tracked || now - tracked.firstHitAt > 2000) {
      this.breakpointLoopTracker.set(signature, {
        breakpointId,
        count: 1,
        firstHitAt: now,
        lastHitAt: now,
      });
      return;
    }
    tracked.lastHitAt = now;
    if (++tracked.count < 3 || !this.cdpSession) return;
    const actions: string[] = [];
    let error: string | undefined;
    try {
      if (this.executionController.isPaused()) {
        await this.cdpSession.send('Debugger.resume');
        actions.push('resume');
      }
    } catch (e) {
      error = `resume failed: ${e instanceof Error ? e.message : String(e)}`;
    }
    try {
      await this.breakpointManager.removeBreakpoint(breakpointId);
      actions.push('remove_breakpoint');
    } catch (e) {
      const d = `removeBreakpoint failed: ${e instanceof Error ? e.message : String(e)}`;
      error = error ? `${error}; ${d}` : d;
    }
    this.#lastAutoRecoveryEvent = {
      breakpointId,
      signature,
      hitCount: tracked.count,
      timestamp: Date.now(),
      actions,
      error,
    };
    this.breakpointLoopTracker.delete(signature);
  }

  getLastAutoRecoveryEvent(maxAgeMs = 30000): AutoRecoveryEvent | null {
    return this.#lastAutoRecoveryEvent &&
      Date.now() - this.#lastAutoRecoveryEvent.timestamp <= maxAgeMs
      ? this.#lastAutoRecoveryEvent
      : null;
  }

  async close(): Promise<void> {
    if (this.enabled) await this.disable();
    if (this.cdpSession) {
      try {
        await this.cdpSession.detach();
      } catch (e) {
        logger.warn('Failed to detach CDP session in close():', e);
      }
      this.cdpSession = null;
    }
  }
}
