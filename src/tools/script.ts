/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  DEFAULT_SCRIPT_TIMEOUT,
  type DesiredContext,
  resolveScriptSource,
  runOnDebuggerContext,
  runOnFrame,
  type ScriptFormat,
} from '../modules/script/ScriptEvaluator.js';
import {checkScriptSyntaxBalance} from '../modules/script/syntaxBalance.js';
import {zod} from '../third_party/index.js';
import {createToolError, ErrorCodes} from '../utils/errors.js';

import {ToolCategory} from './categories.js';
import type {DomainManifest} from './manifest.js';
import {
  browserTimeoutSchema,
  withDebuggerTrapBypass,
} from './shared/browserRuntime.js';
import {definePageTool} from './ToolDefinition.js';

export const evaluateScript = definePageTool({
  name: 'evaluate_script',
  description:
    '在页面上执行 JavaScript（支持 inline function 或本地 sourcePath 文件，支持按 function / script 模式解释、传入元素 uid args 及保存到文件）。未指定 dialogAction 时返回待处理的弹窗，空字符串会提交空回答。',
  annotations: {category: ToolCategory.DEBUGGING, readOnlyHint: false},
  blockedByDialog: false,
  concurrency: 'exclusive',
  schema: {
    function: zod
      .string()
      .optional()
      .describe(
        'A complete, syntactically balanced JavaScript expression (与 sourcePath 二选一). ' +
          '函数表达式会被调用，其他表达式会直接返回求值结果。' +
          '示例：`document.title`、`(() => document.title)()`、`() => 1 + 1`、`async (el) => el.innerText`。',
      ),
    sourcePath: zod
      .string()
      .optional()
      .describe('本地 JavaScript 文件路径（与 function 互斥，不可同时提供）。'),
    format: zod
      .enum(['function', 'script'])
      .optional()
      .describe(
        '源码解释方式："function" 按函数/表达式执行并支持 args（默认）；"script" 按经典脚本顺序求值，不支持 args。',
      ),
    args: zod
      .array(zod.string())
      .optional()
      .describe(
        '可选：由 take_snapshot 返回的元素 uid 列表，作为参数传给 function。',
      ),
    context: zod
      .enum(['page', 'content-script'])
      .optional()
      .describe('执行上下文（默认："page"）'),
    frameId: zod
      .string()
      .optional()
      .describe(
        '显式指定要执行的 frame 的 frameId。多 iframe（如跨域登录、Cookie 检测）场景必填，否则可能因上下文歧义失败。优先级高于 selectedFrame。',
      ),
    allowAnyFrame: zod
      .boolean()
      .optional()
      .describe(
        '当存在多个匹配的执行上下文且无法精确定位时，是否回退到第一个可用上下文。默认 false。',
      ),
    verbose: zod.boolean().optional().describe('启用详细输出'),
    filePath: zod
      .string()
      .optional()
      .describe(
        '用于保存脚本输出的文件绝对或相对路径。省略时输出以内联方式返回。',
      ),
    dialogAction: zod
      .string()
      .optional()
      .describe(
        '脚本执行期间若触发弹窗的处理方式："accept"、"dismiss" 或作为 prompt 回答的文本（可为空）。省略时返回 events.dialogOpened，再用 handle_dialog 处理。',
      ),
    waitForStableDom: zod
      .boolean()
      .optional()
      .describe(
        '脚本执行后是否等待 DOM 稳定（默认 false；DOM 变更脚本可传 true）。',
      ),
    timeoutMs: browserTimeoutSchema('脚本执行超时（毫秒，默认 30000）。'),
  },
  handler: async (request, response, toolContext) => {
    const desiredContext = (request.params.context ?? 'page') as DesiredContext;
    const explicitFrameId = request.params.frameId;
    const allowAnyFrame = request.params.allowAnyFrame ?? false;
    const filePath = request.params.filePath;
    const timeoutMs = request.params.timeoutMs ?? DEFAULT_SCRIPT_TIMEOUT;
    const format: ScriptFormat = request.params.format ?? 'function';
    const uidArgs = request.params.args;
    const dialogAction = request.params.dialogAction;
    const waitForStableDom = request.params.waitForStableDom;

    if (format === 'script' && uidArgs && uidArgs.length > 0) {
      throw createToolError(
        ErrorCodes.VALIDATION,
        'args cannot be used when format is "script".',
        {toolName: 'evaluate_script'},
      );
    }

    const functionCode = await resolveScriptSource(
      request.params.function,
      request.params.sourcePath,
    );

    const syntaxIssue = checkScriptSyntaxBalance(functionCode);
    if (syntaxIssue) {
      throw createToolError(
        ErrorCodes.VALIDATION,
        `脚本未送入页面执行：${syntaxIssue.reason}。请先补全 function 体后再调用 evaluate_script，不要逐字符重试。CLI 中的复杂或多行脚本请改用 --file <script.js> 或 --sourcePath <path>，或通过 --stdin 传入 JSON 参数。`,
        {toolName: 'evaluate_script'},
      );
    }

    const ctx = request.page;
    const executeEval = (signal: AbortSignal) =>
      withDebuggerTrapBypass(ctx, async () => {
        const evalRequest = {
          signal,
          functionCode,
          format,
          uidArgs,
          desiredContext,
          explicitFrameId,
          allowAnyFrame,
          filePath,
          timeoutMs,
        };
        const saveFile = toolContext.saveFile
          ? (data: Uint8Array, target: string) =>
              toolContext.saveFile(data, target)
          : undefined;

        signal?.throwIfAborted();
        if (!uidArgs?.length) {
          const outcome = await runOnDebuggerContext(
            ctx,
            evalRequest,
            saveFile,
          );
          if (outcome.outcome === 'handled') {
            response.emit({
              kind: 'script',
              ...outcome.output,
            });
            return;
          }
        }
        const output = await runOnFrame(ctx, evalRequest, saveFile);
        response.emit({
          kind: 'script',
          ...output,
        });
      });

    const waitResult = await request.page.waitForEventsAfterAction(
      executeEval,
      {
        signal: request.signal,
        timeout: timeoutMs,
        waitForStableDom: Boolean(waitForStableDom),
        trackDocumentNavigation: true,
        handleDialog: dialogAction,
      },
    );
    if (waitResult) response.attachWaitForResult?.(waitResult);
  },
});

export const manifest = {
  name: 'script',
  description: 'Page script evaluation tools.',
  profile: 'workflow',
  tools: [{modulePath: './script.js', handlerName: 'evaluateScript'}],
} satisfies DomainManifest;
