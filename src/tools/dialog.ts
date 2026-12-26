/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import type {Dialog} from 'patchright';

import {type Page, zod} from '../third_party/index.js';
import {createToolError, ErrorCodes} from '../utils/errors.js';

import {ToolCategory} from './categories.js';
import type {DomainManifest} from './manifest.js';
import {type Context, definePageTool} from './ToolDefinition.js';

// ─── types.ts ────────────────────────────────────────────

/** Dialog 处理动作 */
export type DialogAction = 'accept' | 'dismiss';

export type {Page};

// ─── handleDialog.ts ─────────────────────────────────────

/**
 * 等待并获取页面上当前打开的 dialog。
 */
async function waitForDialog(
  page: Context['getSelectedPage'] extends () => infer R ? R : never,
  timeoutMs = 5000,
): Promise<Dialog | null> {
  return new Promise(resolve => {
    let settled = false;

    const handler = (dialog: Dialog) => {
      if (!settled) {
        settled = true;
        page.off('dialog', handler);
        resolve(dialog);
      }
    };

    page.on('dialog', handler);

    setTimeout(() => {
      if (!settled) {
        settled = true;
        page.off('dialog', handler);
        resolve(null);
      }
    }, timeoutMs);
  });
}

/**
 * 处理浏览器弹窗（alert/confirm/prompt）。
 */
export const handleDialog = definePageTool({
  name: 'handle_dialog',
  description: '处理浏览器弹窗（alert/confirm/prompt），可接收或取消。',
  annotations: {category: ToolCategory.INPUT, readOnlyHint: false},
  blockedByDialog: false,
  concurrency: 'none',
  schema: {
    action: zod.enum(['accept', 'dismiss']).describe('对弹窗采取的操作。'),
    promptText: zod
      .string()
      .optional()
      .describe('为 prompt 弹窗输入的文本（仅 accept 时生效）。'),
  },
  handler: async (request, response) => {
    const {action, promptText} = request.params;
    const tooltype = 'handle_dialog';

    const page = request.page.rawPage;

    const dialog = request.page.getDialog() ?? (await waitForDialog(page));
    if (!dialog) {
      throw createToolError(
        ErrorCodes.NOT_FOUND,
        'No open dialog found. Use an action that triggers a dialog first, then call this function.',
        {toolName: 'handle_dialog'},
      );
    }

    try {
      if (action === 'accept') {
        await dialog.accept(promptText);
        request.page.clearDialog();
        response.setStructuredContent({
          success: true,
          message: promptText
            ? `Successfully accepted the dialog with text: ${promptText}`
            : 'Successfully accepted the dialog',
          tooltype,
          data: {
            action: 'accept',
            dialogType: dialog.type(),
            promptText: promptText ?? null,
          },
        });
        return;
      }
      await dialog.dismiss();
      request.page.clearDialog();
      response.setStructuredContent({
        success: true,
        message: 'Successfully dismissed the dialog',
        tooltype,
        data: {
          action: 'dismiss',
          dialogType: dialog.type(),
        },
      });
    } catch (error) {
      // 部分浏览器（如 fingerprint 版 Chromium）会自行关闭 JS 弹窗，
      // 此时 accept/dismiss 会报 “No dialog is showing”。清理已失效的 dialog 状态，
      // 避免后续工具被幽灵弹窗阻断。
      const message = error instanceof Error ? error.message : String(error);
      if (
        /No dialog is showing|already handled|Cannot find dialog/i.test(message)
      ) {
        request.page.clearDialog();
        let dialogType: string | undefined;
        try {
          dialogType = dialog.type();
        } catch {
          dialogType = undefined;
        }
        response.setStructuredContent({
          success: true,
          message: 'Dialog was already closed externally by the browser',
          tooltype,
          data: {
            action,
            ...(dialogType !== undefined ? {dialogType} : {}),
            alreadyDismissed: true,
          },
        });
        return;
      }
      throw createToolError(
        ErrorCodes.RUNTIME,
        'Dialog may have already been handled externally',
        {toolName: 'handle_dialog', action},
      );
    }
  },
});

// ─── manifest.ts ─────────────────────────────────────────

export const manifest = {
  name: 'dialog',
  description: 'Browser dialog handling tools.',
  profile: 'workflow',
  tools: [{modulePath: './dialog.js', handlerName: 'handleDialog'}],
} satisfies DomainManifest;
