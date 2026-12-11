/**
 * @license
 * Copyright 2026 Browser-CLI
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * ToolAdapter — 工具执行适配层（ADR-0008 / ADR-0009）
 *
 * 所有标准 defineTool / definePageTool / defineBrowserTool / defineStatelessTool
 * 均直连单一直线引擎 ToolExecutor。
 */

import type {ToolInvokeEvent} from '../ipc/eventHub.js';
import {ToolPrerequisiteChecker} from '../tools/prerequisites/ToolPrerequisiteChecker.js';
import type {ToolMeta} from '../tools/tools-meta.js';

import type {SessionContext} from './SessionContext.js';
import {ToolCallContextGuard} from './ToolCallContextGuard.js';
import {ToolExecutor, type ToolExecutorOptions} from './ToolExecutor.js';
import {ToolResponseProcessor, ToolTelemetry} from './ToolResponse.js';

export type ToolInvokeListener = (event: ToolInvokeEvent) => void;

export class ToolAdapter {
  private readonly executor: ToolExecutor;
  private readonly contextProvider: SessionContext;
  private readonly processor: ToolResponseProcessor;
  private readonly telemetry: ToolTelemetry;
  private readonly contextGuard: ToolCallContextGuard;
  private readonly prerequisiteChecker: ToolPrerequisiteChecker;

  constructor(
    contextProvider: SessionContext,
    options?: Pick<ToolExecutorOptions, 'staticHandlers'>,
  ) {
    this.contextProvider = contextProvider;
    this.processor = new ToolResponseProcessor();
    this.telemetry = new ToolTelemetry(contextProvider);
    this.contextGuard = new ToolCallContextGuard(() => contextProvider);
    this.prerequisiteChecker = new ToolPrerequisiteChecker(
      contextProvider,
      contextProvider.healthTracker,
    );

    this.executor = new ToolExecutor({
      session: contextProvider,
      processor: this.processor,
      telemetry: this.telemetry,
      contextGuard: this.contextGuard,
      prerequisiteChecker: this.prerequisiteChecker,
      healthTracker: contextProvider.healthTracker,
      staticHandlers: options?.staticHandlers,
    });
  }

  /**
   * 直接经内部 ToolExecutor 执行工具。
   */
  async executeTool(
    meta: ToolMeta,
    params: Record<string, unknown>,
    sessionId?: string,
    signal?: AbortSignal,
  ): Promise<unknown> {
    if (sessionId) {
      this.contextProvider.setActiveSession?.(sessionId);
    }
    try {
      return await this.executor.execute(meta, params, signal);
    } finally {
      if (sessionId) {
        this.contextProvider.clearActiveSession?.();
      }
    }
  }

  /**
   * 订阅 tool 调用事件。
   */
  onInvoke(listener: ToolInvokeListener): () => void {
    const unsubscribeCalled = this.contextProvider.eventBus.on(
      'tool:called',
      payload => {
        listener({
          traceId: payload.traceId,
          toolName: payload.name,
          phase: 'end',
          ts: Date.now(),
          durationMs: payload.durationMs,
          success: true,
        });
      },
    );
    const unsubscribeError = this.contextProvider.eventBus.on(
      'tool:error',
      payload => {
        listener({
          traceId: payload.traceId,
          toolName: payload.name,
          phase: 'end',
          ts: Date.now(),
          success: false,
          error: {code: payload.code, message: payload.message},
        });
      },
    );
    return () => {
      unsubscribeCalled();
      unsubscribeError();
    };
  }
}
