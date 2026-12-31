/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * ScriptEvaluator — 页面脚本求值领域服务（L1）。
 * 迁移自 `src/tools/script.ts`，消除工具层膨胀与跨工具依赖。
 */

import {readFile} from 'node:fs/promises';
import path from 'node:path';
import {fileURLToPath} from 'node:url';

import type {
  CDPSession,
  Frame,
  JSHandle,
  Locator,
} from '../../third_party/index.js';
import {createToolError, ErrorCodes, ToolError} from '../../utils/errors.js';
import {withTimeout} from '../../utils/withTimeout.js';
import {
  evaluateInCdpContext,
  resolveFrameId,
} from '../debugger/evaluateInPageRuntime.js';
import {
  type ExecutionContextInfo,
  selectExecutionContext,
} from '../debugger/ExecutionContext.js';

import {checkScriptSyntaxBalance} from './syntaxBalance.js';

export const DEFAULT_SCRIPT_TIMEOUT = 30000;

export type DesiredContext = 'page' | 'content-script';
export type ScriptFormat = 'function' | 'script';

export interface ScriptStructuredResult {
  success: boolean;
  message: string;
  tooltype: string;
  result?: string;
  data?: {value: unknown};
}

export interface ScriptDebuggerLike {
  getExecutionContexts(): ExecutionContextInfo[];
  getClient(): CDPSession | null;
}

export interface ScriptPageServices {
  ensureDebugger?(): Promise<ScriptDebuggerLike>;
  getSelectedFrameOrNull(): Frame | null;
  getLocatorByUid(uid: string): Promise<Locator>;
}

export type ScriptSaveFileFn = (
  data: Uint8Array,
  filePath: string,
) => Promise<{filename: string}>;

interface RuntimeEvaluateResult {
  exceptionDetails?: {
    text?: string;
    exception?: {description?: string; value?: unknown};
  };
  result: {
    value?: string;
    description?: string;
  };
}

function buildContextEvaluationExpression(
  functionCode: string,
  format: ScriptFormat = 'function',
): string {
  if (format === 'script') {
    return `(async () => { const value = (0, eval)(${JSON.stringify(functionCode)}); return JSON.stringify(value instanceof Promise ? await value : value); })()`;
  }
  return `(async () => { const value = await (${functionCode}); return JSON.stringify(typeof value === 'function' ? await value() : value); })()`;
}

function getUnknownErrorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * 把选中的 Frame 解析成 CDP 的 frameId。
 */
export function describeContextSelectionFailure(
  executionContexts: ExecutionContextInfo[],
  desiredContext: DesiredContext,
  selectedFrameId?: string,
  explicitFrameId?: string,
): string {
  const worldMatches = executionContexts.filter(
    ctx => ctx.world === desiredContext,
  );

  if (worldMatches.length === 0) {
    return `脚本执行失败：当前页面没有可用的 ${desiredContext} 执行上下文`;
  }

  const candidateLines = worldMatches
    .slice(0, 8)
    .map(
      ctx =>
        `  - frameId=${ctx.frameId ?? '(null)'} origin=${ctx.origin || '(empty)'} name=${ctx.name || '(empty)'}`,
    )
    .join('\n');

  if (explicitFrameId) {
    return (
      `脚本执行失败：显式指定的 frameId=${explicitFrameId} 未在 ${desiredContext} 上下文中命中。\n` +
      `可选 ${desiredContext} 上下文：\n${candidateLines}`
    );
  }

  if (selectedFrameId) {
    return (
      `脚本执行失败：未找到与当前选中 Frame(${selectedFrameId}) 匹配的 ${desiredContext} 执行上下文。\n` +
      `可选 ${desiredContext} 上下文：\n${candidateLines}\n` +
      `提示：改用 --frameId <id> 显式指定，或 --allowAnyFrame true 回退到第一个可用上下文。`
    );
  }

  if (worldMatches.length > 1) {
    return (
      `脚本执行失败：存在 ${worldMatches.length} 个 ${desiredContext} 执行上下文，无法自动映射到唯一目标。\n` +
      `可选 ${desiredContext} 上下文：\n${candidateLines}\n` +
      `提示：改用 --frameId <id> 显式指定，或 --allowAnyFrame true 回退到第一个可用上下文。`
    );
  }

  return `脚本执行失败：无法选择 ${desiredContext} 执行上下文`;
}

export function getIsolationHint(
  functionCode: string,
  context: DesiredContext,
  errorMessage: string,
): string | null {
  if (context !== 'page') {
    return null;
  }

  const looksLikeExtensionObject =
    /(window|globalThis|self)\.__[A-Za-z0-9_$]+/.test(functionCode);
  const looksLikeIsolationMiss =
    /undefined|not defined|not a function|Cannot read properties/i.test(
      errorMessage,
    );

  if (!looksLikeExtensionObject || !looksLikeIsolationMiss) {
    return null;
  }

  return '执行失败：目标对象可能位于扩展 content script 隔离上下文，页面主上下文无法直接访问；请改用 --context content-script 或先分析扩展源码';
}

export function buildScriptStructuredPayload(
  tooltype: string,
  success: boolean,
  message: string,
  result?: string,
): ScriptStructuredResult {
  if (result === undefined) {
    return {success, message, tooltype};
  }

  if (!success) {
    return {success, message, tooltype, result};
  }

  let value: unknown = result;
  try {
    value = JSON.parse(result) as unknown;
  } catch {
    // Keep non-JSON output usable while preserving the legacy result string.
  }
  return {success, message, tooltype, result, data: {value}};
}

async function formatEvaluationOutput(
  resultString: string | undefined,
  options: {filePath?: string; saveFile?: ScriptSaveFileFn},
): Promise<ScriptStructuredResult> {
  if (options.filePath && options.saveFile) {
    const data = new TextEncoder().encode(resultString ?? 'undefined');
    const {filename} = await options.saveFile(data, options.filePath);
    return {
      success: true,
      message: `Script ran. Output saved to ${filename}.`,
      tooltype: 'evaluate_script',
    };
  }

  return buildScriptStructuredPayload(
    'evaluate_script',
    true,
    'Script ran on page and returned',
    resultString,
  );
}

async function evaluateScriptInExecutionContext(
  client: CDPSession,
  executionContext: ExecutionContextInfo,
  functionCode: string,
  timeoutMs: number,
  format: ScriptFormat = 'function',
  signal?: AbortSignal,
): Promise<string | undefined> {
  signal?.throwIfAborted();
  const runtimeResult = {
    result: {
      value: await evaluateInCdpContext<string>(
        client,
        buildContextEvaluationExpression(functionCode, format),
        {
          contextId: executionContext.id,
          timeoutMs,
          timeoutMessage: 'Script execution timed out',
          signal,
        },
      ),
    },
  } as RuntimeEvaluateResult;

  if (runtimeResult.exceptionDetails) {
    throw new Error(
      runtimeResult.exceptionDetails.exception?.description ||
        runtimeResult.exceptionDetails.text ||
        runtimeResult.result.description ||
        'Runtime.evaluate failed',
    );
  }

  return runtimeResult.result.value;
}

async function evaluateFrameScript(
  frame: Frame,
  functionCode: string,
  timeoutMs = DEFAULT_SCRIPT_TIMEOUT,
  options: {
    format?: ScriptFormat;
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    args?: Array<JSHandle<any>>;
    signal?: AbortSignal;
  } = {},
): Promise<ScriptStructuredResult> {
  options.signal?.throwIfAborted();
  const format = options.format ?? 'function';
  const evalArgs = options.args ?? [];
  let fn: JSHandle<unknown> | undefined;
  try {
    if (format === 'script') {
      const result = await withTimeout(
        frame.evaluate(async (source: string) => {
          const value = (0, eval)(source);
          const resolved = value instanceof Promise ? await value : value;
          return JSON.stringify(resolved);
        }, functionCode),
        timeoutMs,
        'Script evaluation timed out',
        options.signal,
      );
      return buildScriptStructuredPayload(
        'evaluate_script',
        true,
        'Script ran on page and returned',
        result as string | undefined,
      );
    }

    fn = await withTimeout(
      frame.evaluateHandle(`(${functionCode})`),
      timeoutMs,
      'Script evaluation timed out',
      options.signal,
    );
    options.signal?.throwIfAborted();
    const result = await withTimeout(
      evalArgs.length === 0
        ? frame.evaluate(async (value: unknown) => {
            const res =
              typeof value === 'function'
                ? await (value as () => unknown)()
                : await value;
            return JSON.stringify(res);
          }, fn)
        : frame.evaluate(
            async ([value, ...passedArgs]: [unknown, ...unknown[]]) => {
              const res =
                typeof value === 'function'
                  ? await (value as (...a: unknown[]) => unknown)(...passedArgs)
                  : await value;
              return JSON.stringify(res);
            },
            [fn, ...evalArgs] as unknown as [unknown, ...unknown[]],
          ),
      timeoutMs,
      'Script evaluation timed out',
      options.signal,
    );

    return buildScriptStructuredPayload(
      'evaluate_script',
      true,
      'Script ran on page and returned',
      result as string | undefined,
    );
  } catch (error) {
    if (error instanceof ToolError) throw error;
    throw createToolError(
      ErrorCodes.RUNTIME,
      `脚本执行失败：${getUnknownErrorMessage(error)}`,
      {toolName: 'evaluate_script'},
    );
  } finally {
    if (fn) {
      void fn.dispose().catch(() => undefined);
    }
  }
}

export interface ScriptEvaluationRequest {
  signal?: AbortSignal;
  functionCode: string;
  format: ScriptFormat;
  uidArgs?: string[];
  desiredContext: DesiredContext;
  explicitFrameId?: string;
  allowAnyFrame: boolean;
  filePath?: string;
  timeoutMs: number;
}

async function evaluateWithDebugger(
  ctx: ScriptPageServices,
  request: ScriptEvaluationRequest,
  saveFile?: ScriptSaveFileFn,
): Promise<
  | {outcome: 'handled'; output: ScriptStructuredResult}
  | {outcome: 'unavailable'}
> {
  if (typeof ctx.ensureDebugger !== 'function') {
    return {outcome: 'unavailable'};
  }
  try {
    const debuggerContext = await ctx.ensureDebugger();
    const executionContexts = debuggerContext.getExecutionContexts();
    const selectedFrame = ctx.getSelectedFrameOrNull();
    const client = debuggerContext.getClient();
    const selectedFrameId = selectedFrame
      ? await resolveFrameId(selectedFrame, client ?? undefined)
      : undefined;
    const effectiveFrameId = request.explicitFrameId ?? selectedFrameId;
    const executionContext = selectExecutionContext(executionContexts, {
      context: request.desiredContext,
      frameId: effectiveFrameId,
      fallbackToFirst: request.allowAnyFrame,
    });

    if (!executionContext) {
      throw createToolError(
        ErrorCodes.RUNTIME,
        describeContextSelectionFailure(
          executionContexts,
          request.desiredContext,
          selectedFrameId,
          request.explicitFrameId,
        ),
        {toolName: 'evaluate_script'},
      );
    }

    if (!client) {
      throw createToolError(
        ErrorCodes.RUNTIME,
        '脚本执行失败：Debugger CDP 会话不可用',
        {toolName: 'evaluate_script'},
      );
    }

    try {
      const evalResult = await evaluateScriptInExecutionContext(
        client,
        executionContext,
        request.functionCode,
        request.timeoutMs,
        request.format,
        request.signal,
      );
      request.signal?.throwIfAborted();
      const output = await formatEvaluationOutput(evalResult, {
        filePath: request.filePath,
        saveFile,
      });
      return {outcome: 'handled', output};
    } catch (error) {
      if (request.signal?.aborted) throw error;
      const raw = getUnknownErrorMessage(error);
      const isolationHint = getIsolationHint(
        request.functionCode,
        request.desiredContext,
        raw,
      );
      throw createToolError(
        ErrorCodes.RUNTIME,
        isolationHint ?? `脚本执行失败：${raw}`,
        {toolName: 'evaluate_script'},
      );
    }
  } catch (error) {
    if (error instanceof ToolError) throw error;
    throw createToolError(
      ErrorCodes.RUNTIME,
      `脚本执行失败：${getUnknownErrorMessage(error)}`,
      {toolName: 'evaluate_script'},
    );
  }
}

async function evaluateWithFrame(
  ctx: ScriptPageServices,
  request: ScriptEvaluationRequest,
  saveFile?: ScriptSaveFileFn,
): Promise<ScriptStructuredResult> {
  if (request.desiredContext === 'content-script') {
    throw createToolError(
      ErrorCodes.NOT_FOUND,
      '当前页面没有可用的 content-script 执行上下文',
      {toolName: 'evaluate_script'},
    );
  }

  const frame = ctx.getSelectedFrameOrNull();
  if (!frame) {
    throw createToolError(ErrorCodes.FRAME_REQUIRED, '当前没有可用的 Frame', {
      toolName: 'evaluate_script',
    });
  }

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const handles: Array<JSHandle<any>> = [];
  try {
    if (request.uidArgs?.length) {
      for (const uid of request.uidArgs) {
        request.signal?.throwIfAborted();
        const locator = await ctx.getLocatorByUid(uid);
        const handle = await locator.elementHandle();
        if (!handle) {
          throw createToolError(
            ErrorCodes.NOT_FOUND,
            `无法解析元素句柄：uid=${uid}`,
            {toolName: 'evaluate_script', uid},
          );
        }
        handles.push(handle);
      }
    }

    const result = await evaluateFrameScript(
      frame,
      request.functionCode,
      request.timeoutMs,
      {format: request.format, args: handles, signal: request.signal},
    );
    request.signal?.throwIfAborted();
    if (request.filePath && saveFile) {
      return await formatEvaluationOutput(result.result, {
        filePath: request.filePath,
        saveFile,
      });
    }
    return result;
  } catch (error) {
    const raw = getUnknownErrorMessage(error);
    const hint = getIsolationHint(
      request.functionCode,
      request.desiredContext,
      raw,
    );
    if (hint) {
      throw createToolError(ErrorCodes.RUNTIME, hint, {
        toolName: 'evaluate_script',
      });
    }
    throw error;
  } finally {
    for (const handle of handles) {
      void handle.dispose().catch(() => undefined);
    }
  }
}

export async function resolveScriptSource(
  fnString: unknown,
  sourcePath: string | undefined,
): Promise<string> {
  if (fnString !== undefined && typeof fnString !== 'string') {
    throw createToolError(
      ErrorCodes.VALIDATION,
      `function 参数必须是字符串，但收到 ${typeof fnString}。请确保传入完整的函数表达式，如 () => { ... }`,
      {toolName: 'evaluate_script'},
    );
  }
  const hasFn = typeof fnString === 'string' && fnString.trim().length > 0;
  const hasPath =
    typeof sourcePath === 'string' && sourcePath.trim().length > 0;

  if (hasFn && hasPath) {
    throw createToolError(
      ErrorCodes.VALIDATION,
      'function 与 sourcePath 互斥，请仅提供其中一项。',
      {toolName: 'evaluate_script'},
    );
  }
  if (!hasFn && !hasPath) {
    throw createToolError(
      ErrorCodes.VALIDATION,
      '必须提供 function 或 sourcePath 参数，且不能为空。',
      {toolName: 'evaluate_script'},
    );
  }

  if (hasFn) {
    return fnString as string;
  }

  const trimmed = sourcePath!.trim();
  const fsPath = trimmed.startsWith('file://')
    ? fileURLToPath(trimmed)
    : path.resolve(trimmed);
  try {
    const content = await readFile(fsPath, 'utf-8');
    if (content.trim().length === 0) {
      throw createToolError(ErrorCodes.VALIDATION, `脚本文件为空：${fsPath}`, {
        toolName: 'evaluate_script',
        sourcePath,
      });
    }
    return content;
  } catch (error) {
    if (
      error &&
      typeof error === 'object' &&
      'code' in error &&
      (error as {code: unknown}).code === ErrorCodes.VALIDATION
    ) {
      throw error;
    }
    throw createToolError(
      ErrorCodes.NOT_FOUND,
      `读取脚本文件失败 (${fsPath})：${getUnknownErrorMessage(error)}`,
      {toolName: 'evaluate_script', sourcePath},
    );
  }
}

export interface EvaluatePageScriptOptions {
  signal?: AbortSignal;
  saveFile?: ScriptSaveFileFn;
  wrapExecution?: (
    run: (signal?: AbortSignal) => Promise<void>,
  ) => Promise<void>;
}

export async function evaluatePageScript(
  page: ScriptPageServices,
  request: ScriptEvaluationRequest & {
    function?: unknown;
    sourcePath?: string;
    waitForStableDom?: boolean;
  },
  options: EvaluatePageScriptOptions = {},
): Promise<ScriptStructuredResult> {
  if (request.format === 'script' && request.uidArgs?.length) {
    throw createToolError(
      ErrorCodes.VALIDATION,
      'args cannot be used when format is "script".',
      {toolName: 'evaluate_script'},
    );
  }
  const functionCode = await resolveScriptSource(
    request.function ?? request.functionCode,
    request.sourcePath,
  );
  const syntaxIssue = checkScriptSyntaxBalance(functionCode);
  if (syntaxIssue)
    throw createToolError(
      ErrorCodes.VALIDATION,
      `脚本未送入页面执行：${syntaxIssue.reason}。请先补全 function 体后再调用 evaluate_script，不要逐字符重试。CLI 中的复杂或多行脚本请改用 --file <script.js> 或 --sourcePath <path>，或通过 --stdin 传入 JSON 参数。`,
      {toolName: 'evaluate_script'},
    );
  let output: ScriptStructuredResult | undefined;
  const run = async (signal?: AbortSignal): Promise<void> => {
    const effective = {
      ...request,
      functionCode,
      signal: signal ?? options.signal,
    };
    if (!effective.uidArgs?.length && page.ensureDebugger) {
      const outcome = await evaluateWithDebugger(
        page,
        effective,
        options.saveFile,
      );
      if (outcome.outcome === 'handled') {
        output = outcome.output;
        return;
      }
    }
    output = await evaluateWithFrame(page, effective, options.saveFile);
  };
  if (options.wrapExecution) await options.wrapExecution(run);
  else await run(options.signal);
  return output as ScriptStructuredResult;
}
