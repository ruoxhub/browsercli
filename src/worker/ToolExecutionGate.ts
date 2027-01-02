/**
 * @license
 * Copyright 2026 Browser-CLI
 * SPDX-License-Identifier: Apache-2.0
 */

import type {AnyToolDefinition} from '../tools/ToolDefinition.js';
import type {
  ToolPrerequisite,
  ToolRuntimeRequirements,
} from '../types/tool-manifest.js';
import {createToolError, ErrorCodes} from '../utils/errors.js';

import type {PageHealthTracker} from './context/PageHealthTracker.js';

export interface GateSessionView {
  isBrowserConnected(): boolean;
}

export interface GateTargetPage {
  readonly id: string;
  readonly rawPage: unknown;
  isClosed?(): boolean;
  getSelectedFrameOrNull(): unknown | null;
  getExistingDebugger(): {isPaused(): boolean} | undefined;
  getDialog?(): {type(): string; message(): string} | undefined;
  ensureDebugger?(): Promise<unknown>;
}

export interface ExecutionGateInput {
  readonly toolName: string;
  readonly tool: Pick<AnyToolDefinition, 'scope' | 'blockedByDialog'> & {
    readonly requirePage?: boolean;
  };
  readonly requirements?: ToolRuntimeRequirements;
  readonly legacyPrerequisites?: readonly ToolPrerequisite[];
  readonly targetPage?: GateTargetPage;
  readonly isServiceWorkerQuery?: boolean;
}

export class ToolExecutionGate {
  constructor(
    private readonly session: GateSessionView,
    private readonly healthTracker: PageHealthTracker,
  ) {}

  assertCanExecute({
    toolName,
    tool,
    requirements,
    legacyPrerequisites,
    targetPage,
    isServiceWorkerQuery,
  }: ExecutionGateInput): void {
    if (requirements?.browser === 'connected') this.requireBrowser(toolName);

    const requiresPage =
      requirements?.page === 'selected' ||
      (tool.scope === 'page' && tool.requirePage !== false) ||
      legacyPrerequisites?.some(p => p.condition === 'requiresPage');
    if (!isServiceWorkerQuery && requiresPage)
      this.requirePage(toolName, targetPage);

    if (
      requirements?.frame === 'selected' &&
      !targetPage?.getSelectedFrameOrNull()
    ) {
      throw createToolError(
        ErrorCodes.FRAME_REQUIRED,
        `Tool "${toolName}" requires a selected frame.`,
        {toolName},
        {retryable: false},
      );
    }

    if (requirements?.recovery !== true && targetPage) {
      const pageId = targetPage.id;
      if (!this.healthTracker.isPageHealthy(pageId)) {
        const record = this.healthTracker.getRecord(pageId);
        throw createToolError(
          ErrorCodes.PAGE_UNRESPONSIVE,
          `页面 [${pageId}] 当前处于卡死状态 (UNRESPONSIVE: 连续 ${record?.consecutiveTimeouts ?? 0} 次超时)。请先调用 check_browser_health 探测页面状态，或通过浏览器重连恢复。`,
          {toolName, pageId, healthRecord: record},
          {retryable: true},
        );
      }
    }

    const state = requirements?.debugger;
    if (state === 'running' || state === 'paused') {
      const isPaused = targetPage?.getExistingDebugger()?.isPaused() ?? false;
      if (state === 'running' && isPaused) {
        throw createToolError(
          ErrorCodes.DEBUGGER_PAUSED,
          `Page execution is currently paused by the debugger. Tool "${toolName}" requires the page to be running.`,
          {toolName},
          {
            retryable: true,
            recovery: {
              tool: 'resume',
              command: 'browsercli resume',
              reason: 'Resume execution or evaluate the current call frame.',
            },
          },
        );
      }

      if (state === 'paused' && !isPaused) {
        throw createToolError(
          ErrorCodes.DEBUGGER_NOT_PAUSED,
          `Page execution is not paused. Tool "${toolName}" requires the debugger to be paused.`,
          {toolName},
          {
            retryable: false,
            recovery: {
              tool: 'pause',
              command: 'browsercli pause',
              reason: 'Pause page execution before inspecting call frames.',
            },
          },
        );
      }
    }

    if (
      !isServiceWorkerQuery &&
      (state === 'available' ||
        legacyPrerequisites?.some(p => p.condition === 'requiresDebugger'))
    ) {
      if (!requirements?.browser) this.requireBrowser(toolName);
      if (!requiresPage) this.requirePage(toolName, targetPage);
      // Only the handler may attach a debugger or enable CDP.
      if (
        typeof targetPage?.ensureDebugger !== 'function' &&
        !targetPage?.getExistingDebugger()
      ) {
        throw createToolError(
          ErrorCodes.PREREQUISITE,
          'Debugger unavailable for this page.',
          {toolName},
          {retryable: false},
        );
      }
    }

    if (tool.blockedByDialog !== true) {
      return;
    }
    const dialog = targetPage?.getDialog?.();
    if (dialog) {
      throw createToolError(
        ErrorCodes.PREREQUISITE,
        `Page has an open "${dialog.type()}" dialog ("${dialog.message()}"). Handle it with handle_dialog before calling "${toolName}".`,
        {toolName, dialogType: dialog.type()},
        {
          retryable: false,
          recovery: {
            tool: 'handle_dialog',
            command: 'browsercli handle_dialog --action accept',
            reason: 'Accept or dismiss the open dialog before retrying.',
          },
        },
      );
    }
  }

  private requireBrowser(toolName: string): void {
    if (!this.session.isBrowserConnected()) {
      throw createToolError(
        ErrorCodes.BROWSER_REQUIRED,
        `Tool "${toolName}" requires a connected browser.`,
        {toolName},
        {retryable: false},
      );
    }
  }

  private requirePage(toolName: string, targetPage?: GateTargetPage): void {
    if (!targetPage || targetPage.isClosed?.() === true) {
      throw createToolError(
        ErrorCodes.PAGE_REQUIRED,
        '当前没有选中的页面，请先调用 new_page 或 select_page',
        {toolName},
        {
          retryable: false,
          recovery: {
            tool: 'list_pages',
            command: 'browsercli list_pages',
            reason: 'List or open a page first.',
          },
        },
      );
    }
  }
}
