/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import path from 'node:path';

import type {PageSelector} from '../modules/browser/PageIdentity.js';
import type {DebuggerManager} from '../modules/debugger/DebuggerManager.js';
import {
  DEFAULT_MONITOR_EVENTS,
  installEventMonitor,
  stopEventMonitor,
} from '../modules/debugger/EventMonitor.js';
import {
  formatLogpoints,
  LOGPOINT_FORMAT,
  LogpointError,
  parseLogpoint,
} from '../modules/debugger/LogpointManager.js';
import {buildPausedInfoData} from '../modules/debugger/PausedStateBuilder.js';
import {
  inspectRuntimeObject,
  readBrowserStorage,
} from '../modules/debugger/RuntimeInspector.js';
import {
  searchAcrossScripts,
  searchSingleScript,
} from '../modules/debugger/SourceSearchOrchestrator.js';
import {
  installFunctionTrace,
  sendXhrBreakpointCommand,
  setBreakpointByText,
} from '../modules/debugger/TraceAndBreakpointService.js';
import type {BreakpointInfo} from '../modules/debugger/types.js';
import {type Frame, zod} from '../third_party/index.js';
import {
  createToolError,
  ErrorCodes,
  getErrorMessage,
  ToolError,
} from '../utils/errors.js';
import {writeScriptFileAtomic} from '../utils/fsSafe.js';

import {ToolCategory} from './categories.js';
import type {DomainManifest} from './manifest.js';
import {toElementError} from './shared/elementLocator.js';
import {resolveScript} from './shared/scriptResolver.js';
import {
  type ContextPage,
  definePageTool,
  type Response,
} from './ToolDefinition.js';

// ─── evaluateAndRespond.ts ───────────────────────────────

/**
 * 获取当前选中的 Frame，若不存在则抛出 ToolError。
 */
export function getFrameOrRespond(
  context: ContextPage,
  _response: Response,
  tooltype: string,
): Frame {
  const frame = context.getSelectedFrameOrNull();
  if (!frame) {
    throw createToolError(
      ErrorCodes.FRAME_REQUIRED,
      '当前没有可用的页面或 Frame',
      {toolName: tooltype},
    );
  }
  return frame;
}

/**
 * Debugger 工具公共执行流程：获取 Frame → 执行页面代码 → 分发结果 → 异常兜底。
 *
 * 消除了以下重复模式：
 * 1. Frame 空值守卫（6 行 × 6 个工具）
 * 2. try/catch 错误包装（7 行 × 6 个工具）
 * 3. result 类型检查与成功/失败分发（12 行 × 5 个工具）
 */
export async function evaluateAndRespond<T>(options: {
  context: ContextPage;
  response: Response;
  tooltype: string;
  evaluate: (frame: Frame) => Promise<T>;
  onSuccess: (result: T) => void;
  onEvaluateFail: (result: T) => void;
}): Promise<void> {
  const {context, response, tooltype, evaluate, onSuccess, onEvaluateFail} =
    options;

  const frame = getFrameOrRespond(context, response, tooltype);

  try {
    const result = await evaluate(frame);

    if (result !== null && typeof result === 'object') {
      const typed = result as Record<string, unknown>;
      if (typed.error) {
        throw createToolError(
          ErrorCodes.RUNTIME,
          String(typed.error) || '操作失败',
          {toolName: tooltype},
        );
      }
      onSuccess(result);
    } else {
      onEvaluateFail(result);
    }
  } catch (error) {
    if (error instanceof ToolError) throw error;
    throw createToolError(
      ErrorCodes.RUNTIME,
      `错误：${error instanceof Error ? error.message : String(error)}`,
      {toolName: tooltype},
    );
  }
}

// ─── runtime-helpers.ts ──────────────────────────────────

export async function getDebuggerFromContext(
  runtime: unknown,
): Promise<DebuggerManager> {
  if (
    !runtime ||
    typeof (runtime as ContextPage).ensureDebugger !== 'function'
  ) {
    throw createToolError(
      ErrorCodes.PAGE_REQUIRED,
      '缺少调试运行时上下文。请确保：1) 已选中页面；2) 工具通过 definePageTool 上下文调用（ToolExecutor）。',
    );
  }
  try {
    return await (runtime as ContextPage).ensureDebugger();
  } catch (err) {
    if (err instanceof ToolError) throw err;
    throw createToolError(
      ErrorCodes.RUNTIME,
      `获取调试上下文失败: ${getErrorMessage(err)}`,
    );
  }
}

export async function runTool<P = unknown>(
  _response: Pick<Response, 'emit'>,
  request: {params: P},
  tooltype: string,
  run: () => Promise<void>,
  options: {
    errorData?: (params: P) => Record<string, unknown>;
    errorPrefix?: string;
  } = {},
): Promise<void> {
  const {errorData = () => ({}), errorPrefix} = options;
  try {
    await run();
  } catch (error) {
    if (error instanceof ToolError) throw error;
    const raw = getErrorMessage(error);
    const message = errorPrefix ? `${errorPrefix}: ${raw}` : raw;
    throw createToolError(ErrorCodes.RUNTIME, message, {
      toolName: tooltype,
      ...errorData(request.params),
    });
  }
}

// ─── getStorage.ts ───────────────────────────────────────

/**
 * 获取浏览器存储数据（cookies、localStorage、sessionStorage）。
 */
export const getStorage = definePageTool({
  name: 'get_storage',
  description:
    '获取浏览器存储数据，包括 HttpOnly cookies、可复制的 Cookie 请求头、localStorage 与 sessionStorage。',
  annotations: {
    title: '获取存储',
    category: ToolCategory.REVERSE_ENGINEERING,
    readOnlyHint: true,
  },
  schema: {
    type: zod
      .enum(['all', 'cookies', 'localStorage', 'sessionStorage'])
      .optional()
      .default('all')
      .describe('要获取的存储类型（默认: all）。'),
    filter: zod.string().optional().describe('按键名过滤（不区分大小写）。'),
  },
  handler: async (request, response, _context) => {
    const {type, filter} = request.params;
    try {
      const data = await readBrowserStorage({
        page: request.page.rawPage,
        getFrame: () =>
          getFrameOrRespond(request.page, response, 'get_storage'),
        type: type || 'all',
        filter,
      });

      response.emit({
        kind: 'debugger',
        success: true,
        message: `存储数据${filter ? ` (过滤: "${filter}")` : ''}`,
        tooltype: 'get_storage',
        data,
      });
    } catch (error) {
      if (error instanceof ToolError) throw error;
      throw createToolError(
        ErrorCodes.RUNTIME,
        `错误：${error instanceof Error ? error.message : String(error)}`,
        {
          toolName: 'get_storage',
          type: request.params.type || 'all',
          filter: request.params.filter || null,
        },
      );
    }
  },
});

// ─── inspectObject.ts ────────────────────────────────────

/**
 * 深度检查一个 JavaScript 对象，展示其属性、原型链和方法。
 */
export const inspectObject = definePageTool({
  name: 'inspect_object',
  aliases: ['debugger_get_object_properties'],
  description:
    '深度检查一个 JavaScript 对象，展示其属性、原型链与方法，便于理解对象结构。',
  annotations: {
    title: '检查对象',
    category: ToolCategory.REVERSE_ENGINEERING,
    readOnlyHint: true,
  },
  blockedByDialog: false,
  concurrency: 'page',
  schema: {
    expression: zod
      .string()
      .describe(
        'JavaScript 表达式（如 "window.app", "document.body", "myObject"）.',
      ),
    depth: zod
      .number()
      .int()
      .optional()
      .default(2)
      .describe('嵌套检查深度（默认: 2）。'),
    showMethods: zod
      .boolean()
      .optional()
      .default(true)
      .describe('是否展示方法（默认: true）。'),
    showPrototype: zod
      .boolean()
      .optional()
      .default(true)
      .describe('是否展示原型链（默认: true）。'),
  },
  handler: async (request, response, _context) => {
    const {expression, depth, showMethods, showPrototype} = request.params;
    try {
      const frame = getFrameOrRespond(
        request.page,
        response,
        'evaluate_script',
      );
      const result = await inspectRuntimeObject(frame, {
        expression,
        depth,
        showMethods,
        showPrototype,
      });

      response.emit({
        kind: 'debugger',
        success: true,
        message: `对象检查：${expression}`,
        tooltype: 'inspect_object',
        data: {
          expression,
          result,
        },
      });
    } catch (error) {
      if (error && typeof error === 'object' && 'code' in error) throw error;
      throw createToolError(
        ErrorCodes.RUNTIME,
        `错误：${error instanceof Error ? error.message : String(error)}`,
        {toolName: 'inspect_object', expression: request.params.expression},
      );
    }
  },
});

// ─── monitorEvents.ts ────────────────────────────────────

/**
 * 监控指定元素或 window 上的 DOM 事件，事件将输出到控制台。
 */
export const monitorEvents = definePageTool({
  name: 'monitor_events',
  description: '监控指定元素或 window 上的 DOM 事件，事件将输出到控制台。',
  annotations: {
    title: '监控事件',
    category: ToolCategory.REVERSE_ENGINEERING,
    readOnlyHint: false,
  },
  schema: {
    selector: zod
      .string()
      .optional()
      .default('window')
      .describe(
        '定位器：CSS（#id、.cls）、role=button[name="提交"]、text=登录、xpath=//button。多匹配时用 >> nth=N 消歧。不可与 CSS 逗号混写。保留值: "window" 与 "document"（默认: window）。',
      ),
    events: zod
      .array(zod.string())
      .optional()
      .describe(
        '要监控的事件列表（如 ["click", "keydown"]）。不指定则监控常用事件。',
      ),
    monitorId: zod
      .string()
      .optional()
      .describe('自定义监控 ID，用于后续停止监控。'),
  },
  handler: async (request, response, _context) => {
    const {selector = 'window', events, monitorId} = request.params;
    const id = monitorId || selector.replace(/[^a-zA-Z0-9]/g, '_') || 'window';
    const eventList = events || DEFAULT_MONITOR_EVENTS;

    await evaluateAndRespond<{
      error?: string;
      monitorId?: string;
      eventCount?: number;
    }>({
      context: request.page,
      response,
      tooltype: 'monitor_events',
      evaluate: async frame => {
        try {
          return await installEventMonitor(frame, {
            selector,
            monitorId: id,
            events: eventList,
          });
        } catch (error) {
          throw toElementError(error, {toolName: 'monitor_events', selector});
        }
      },
      onSuccess: result => {
        response.emit({
          kind: 'debugger',
          success: true,
          message: `事件监控已启动：${selector}`,
          tooltype: 'monitor_events',
          data: {
            monitorId: result.monitorId ?? id,
            selector,
            eventCount: result.eventCount ?? 0,
            hint: '事件将被记录到控制台。使用 list_console_messages 查看。',
            stopCommand: `stop_monitor(monitorId: "${result.monitorId ?? id}")`,
          },
        });
      },
      onEvaluateFail: () => {
        throw createToolError(ErrorCodes.RUNTIME, '事件监控启动失败', {
          toolName: 'monitor_events',
          selector,
        });
      },
    });
  },
});

// ─── setLogpoints.ts ─────────────────────────────────────

/**
 * 全量设置当前页面的非暂停日志点（Logpoints）。
 */
export const setLogpoints = definePageTool({
  name: 'set_logpoints',
  description: `Set the complete set of logpoints on the selected page: logpoints not in the list are removed, new ones are added, and an empty list removes all. Format: ${LOGPOINT_FORMAT}. Output appears in list_console_messages.`,
  annotations: {
    title: '设置日志点',
    category: ToolCategory.DEBUGGING,
    readOnlyHint: false,
  },
  blockedByDialog: false,
  concurrency: 'page',
  schema: {
    logpoints: zod
      .array(zod.string())
      .describe(
        `Logpoints formatted as ${LOGPOINT_FORMAT}. Example: "app.js:42 'total:', cart.total". Pass an empty array to remove all logpoints.`,
      ),
  },
  handler: async (request, response, context) => {
    try {
      const parsed = request.params.logpoints.map(parseLogpoint);
      const logpoints = await request.page.setLogpoints(parsed);
      const formatted = formatLogpoints(logpoints);
      response.emit({
        kind: 'debugger',
        success: true,
        message: `Configured ${logpoints.length} logpoint(s).`,
        tooltype: 'set_logpoints',
        data: {logpoints, summary: formatted},
      });
    } catch (error) {
      if (error instanceof LogpointError) {
        throw createToolError(ErrorCodes.RUNTIME, error.message, {
          toolName: 'set_logpoints',
          logpoints: error.logpoints,
        });
      }
      throw createToolError(
        ErrorCodes.VALIDATION,
        error instanceof Error ? error.message : String(error),
        {toolName: 'set_logpoints'},
      );
    }
  },
});

// ─── stopMonitor.ts ──────────────────────────────────────

/**
 * 停止指定的事件监控。
 */
export const stopMonitor = definePageTool({
  name: 'stop_monitor',
  description: '停止指定的事件监控。',
  annotations: {
    title: '停止监控',
    category: ToolCategory.REVERSE_ENGINEERING,
    readOnlyHint: false,
  },
  schema: {
    monitorId: zod.string().describe('要停止的监控 ID。'),
  },
  handler: async (request, response, context) => {
    const {monitorId} = request.params;

    await evaluateAndRespond<{error?: string}>({
      context: request.page,
      response,
      tooltype: 'stop_monitor',
      evaluate: frame => stopEventMonitor(frame, monitorId),
      onSuccess: () => {
        response.emit({
          kind: 'debugger',
          success: true,
          message: `监控 "${monitorId}" 已停止`,
          tooltype: 'stop_monitor',
          data: {monitorId},
        });
      },
      onEvaluateFail: () => {
        throw createToolError(
          ErrorCodes.NOT_FOUND,
          `监控未找到：${monitorId}`,
          {toolName: 'stop_monitor', monitorId},
        );
      },
    });
  },
});

// ─── index.ts ────────────────────────────────────────────

// ─── 辅助函数 ───────────────────────────────────────────────

/**
 * scriptId 参数 Schema：脚本 ID 可能是字符串或数字（CDP 返回 number），
 * 统一收敛为字符串。list_scripts / search_in_sources / get_script_source / set_breakpoint 共用。
 */
const scriptIdSchema = zod
  .union([zod.string(), zod.number()])
  .transform(value => String(value));

/**
 * 脚本定位器 Schema：页面刷新后 CDP scriptId 会重新分配，旧 scriptId 失效，
 * 此时可用 get_script_source 返回的 locator 重新定位同一脚本。
 */
const scriptLocatorSchema = zod.object({
  pageId: zod
    .string()
    .optional()
    .describe('关联的稳定页面 ID（仅存在性校验，不用于缩小候选）。'),
  url: zod.string().optional().describe('脚本 URL（精确匹配）。'),
  domIndex: zod
    .number()
    .int()
    .optional()
    .describe('在候选脚本中的下标（0-based，用于同名 URL 消歧）。'),
  contentHash: zod
    .string()
    .optional()
    .describe('脚本源码 SHA-256（十六进制），用于精确匹配。'),
  sourceLength: zod
    .number()
    .int()
    .optional()
    .describe('脚本源码字节长度（UTF-8）。'),
});

/**
 * step_into / step_over / step_out 三工具共享逻辑：校验暂停态、执行
 * 单步动作、组装 pausedInfo 响应。
 */
/**
 * break_on_xhr / remove_xhr_breakpoint 共享的
 * CDP 调用与响应结构。
 */
function defineXhrBreakpointTool(config: {
  name: string;
  description: string;
  title: string;
  cdpMethod: string;
  buildSuccessMessage: (url: string) => string;
  successData: (url: string) => Record<string, unknown>;
  failurePrefix: string;
}) {
  return definePageTool({
    name: config.name,
    description: config.description,
    annotations: {
      title: config.title,
      category: ToolCategory.REVERSE_ENGINEERING,
      readOnlyHint: false,
    },
    schema: {
      url: zod.string().optional().describe('XHR URL 模式（部分匹配）。'),
    },
    handler: async (request, response, context) => {
      const url = request.params.url ?? '';

      await runTool(
        response,
        request,
        config.name,
        async () => {
          const debuggerContext = await getDebuggerFromContext(request.page);
          await sendXhrBreakpointCommand(
            debuggerContext,
            config.name,
            config.cdpMethod,
            url,
          );
          response.emit({
            kind: 'debugger',
            success: true,
            message: config.buildSuccessMessage(url || '*'),
            tooltype: config.name,
            data: config.successData(url || '*'),
          });
        },
        {
          errorPrefix: config.failurePrefix,
          errorData: () => ({url: request.params.url}),
        },
      );
    },
  });
}

// ─── 工具定义（definePageTool 格式）───────────────────────────────

/**
 * 设置断点。
 */
export const setBreakpoint = definePageTool({
  name: 'set_breakpoint',
  aliases: ['debugger_set_breakpoint'],
  description:
    '设置 JavaScript 断点。支持按脚本 URL 或 scriptId（来自 list_scripts / search_in_sources）加行号设置，可选条件表达式。注意：优先使用 create_hook(type="function", inject=true) 或 trace_function 进行监控，断点需要暂停/恢复协调，在自动化流程中容易出错。',
  annotations: {
    title: '设置断点',
    category: ToolCategory.DEBUGGING,
    readOnlyHint: false,
  },
  blockedByDialog: false,
  concurrency: 'page',
  schema: {
    url: zod
      .string()
      .optional()
      .describe(
        'JavaScript 文件的 URL（支持部分匹配或正则）。与 scriptId 二选一，优先使用 scriptId 精确定位。',
      ),
    scriptId: scriptIdSchema
      .optional()
      .describe(
        '脚本 ID（来自 list_scripts / search_in_sources）。按 scriptId 定位可避免 URL 歧义，要求该脚本在当前调试会话中仍已加载。',
      ),
    lineNumber: zod.number().int().describe('断点行号（1-based）.'),
    columnNumber: zod
      .number()
      .int()
      .optional()
      .default(0)
      .describe('列号（0-based，可选）.'),
    condition: zod
      .string()
      .optional()
      .describe('条件表达式，满足条件时断点才触发（可选）.'),
    isRegex: zod
      .boolean()
      .optional()
      .default(false)
      .describe('是否将 URL 视为正则表达式（仅在使用 url 时生效）.'),
  },
  handler: async (request, response, context) => {
    const url = request.params.url;
    const scriptId = request.params.scriptId;
    const lineNumber = request.params.lineNumber;
    const columnNumber = request.params.columnNumber;
    const condition = request.params.condition;
    const isRegex = request.params.isRegex;

    // url 与 scriptId 必须提供其一。
    const hasUrl = !!url && typeof url === 'string' && url.trim() !== '';
    const hasScriptId = !!scriptId && scriptId.trim() !== '';
    if (!hasUrl && !hasScriptId) {
      throw createToolError(
        ErrorCodes.VALIDATION,
        'url 与 scriptId 至少提供一个。',
        {toolName: 'set_breakpoint'},
      );
    }

    const lineNum = typeof lineNumber === 'number' ? lineNumber : 1;

    try {
      const debuggerContext = await getDebuggerFromContext(request.page);
      let breakpoint: BreakpointInfo;
      if (hasScriptId) {
        breakpoint = await debuggerContext.setBreakpoint({
          scriptId,
          lineNumber: lineNum - 1,
          columnNumber: columnNumber ?? 0,
          condition,
        });
      } else if (isRegex) {
        breakpoint = await debuggerContext.setBreakpointByUrlRegex({
          urlRegex: url,
          lineNumber: lineNum - 1,
          columnNumber: columnNumber ?? 0,
          condition,
        });
      } else {
        breakpoint = await debuggerContext.setBreakpointByUrl({
          url,
          lineNumber: lineNum - 1,
          columnNumber: columnNumber ?? 0,
          condition,
        });
      }

      response.emit({
        kind: 'debugger',
        success: true,
        message: '断点已设置',
        tooltype: 'set_breakpoint',
        data: {
          breakpointId: breakpoint.breakpointId,
          url: hasUrl ? url : null,
          scriptId: hasScriptId ? scriptId : null,
          lineNumber: lineNum,
          columnNumber: columnNumber ?? 0,
          condition: condition,
          hint: '如果执行卡住，先运行 resume。如果总是在同一位置暂停，移除断点后改用 trace_function 或 create_hook(type="function", inject=true)。',
        },
      });
    } catch (error) {
      if (error instanceof ToolError) throw error;
      throw createToolError(
        ErrorCodes.RUNTIME,
        `设置断点失败: ${error instanceof Error ? error.message : String(error)}`,
        {toolName: 'set_breakpoint'},
      );
    }
  },
});

/**
 * 移除断点。
 */
export const removeBreakpoint = definePageTool({
  name: 'remove_breakpoint',
  aliases: ['debugger_remove_breakpoint'],
  description: '移除指定 ID 的断点。使用 list_breakpoints 查看活跃断点。',
  annotations: {
    title: '移除断点',
    category: ToolCategory.DEBUGGING,
    readOnlyHint: false,
  },
  blockedByDialog: false,
  concurrency: 'page',
  schema: {
    breakpointId: zod
      .string()
      .describe('要移除的断点 ID（来自 list_breakpoints 或 set_breakpoint）。'),
  },
  handler: async (request, response, context) => {
    const breakpointId = request.params.breakpointId;

    if (
      !breakpointId ||
      typeof breakpointId !== 'string' ||
      breakpointId.trim() === ''
    ) {
      throw createToolError(
        ErrorCodes.VALIDATION,
        'breakpointId 参数不能为空。',
        {toolName: 'remove_breakpoint'},
      );
    }

    try {
      const debuggerContext = await getDebuggerFromContext(request.page);
      await debuggerContext.removeBreakpoint(breakpointId);
      response.emit({
        kind: 'debugger',
        success: true,
        message: '断点已移除',
        tooltype: 'remove_breakpoint',
        data: {breakpointId},
      });
    } catch (error) {
      if (error instanceof ToolError) throw error;
      throw createToolError(
        ErrorCodes.RUNTIME,
        `移除断点失败: ${error instanceof Error ? error.message : String(error)}`,
        {toolName: 'remove_breakpoint', breakpointId},
      );
    }
  },
});

/**
 * 列出所有断点。
 */
export const listBreakpoints = definePageTool({
  name: 'list_breakpoints',
  aliases: ['debugger_list_breakpoints'],
  description: '列出当前调试会话中的所有活跃断点。',
  annotations: {
    title: '列出断点',
    category: ToolCategory.DEBUGGING,
    readOnlyHint: true,
  },
  blockedByDialog: false,
  concurrency: 'page',
  schema: {},
  handler: async (request, response, context) => {
    try {
      const debuggerContext = await getDebuggerFromContext(request.page);
      const breakpoints = debuggerContext.getBreakpoints();

      if (breakpoints.length === 0) {
        response.emit({
          kind: 'debugger',
          success: true,
          message: '当前无活跃断点。',
          tooltype: 'list_breakpoints',
          data: {breakpoints: []},
        });
        return;
      }

      const breakpointData = breakpoints.map(bp => {
        const loc =
          bp.location ??
          (
            bp as unknown as {
              location?: {
                url?: string;
                lineNumber?: number;
                columnNumber?: number;
              };
            }
          ).location;
        const url = loc?.url || (bp as unknown as {url?: string}).url || null;
        const lineNumber =
          (loc?.lineNumber ??
            (bp as unknown as {lineNumber?: number}).lineNumber ??
            0) + 1;
        const columnNumber =
          loc?.columnNumber ??
          (bp as unknown as {columnNumber?: number}).columnNumber ??
          0;
        return {
          breakpointId: bp.breakpointId,
          url,
          lineNumber,
          columnNumber,
          condition: bp.condition || null,
        };
      });

      response.emit({
        kind: 'debugger',
        success: true,
        message: `找到 ${breakpoints.length} 个活跃断点`,
        tooltype: 'list_breakpoints',
        data: {breakpoints: breakpointData},
      });
    } catch (error) {
      if (error instanceof ToolError) throw error;
      throw createToolError(
        ErrorCodes.RUNTIME,
        `列出断点失败: ${error instanceof Error ? error.message : String(error)}`,
        {toolName: 'list_breakpoints'},
      );
    }
  },
});

/**
 * 继续执行。
 */
export const resume = definePageTool({
  name: 'resume',
  aliases: ['debugger_resume'],
  description: '从暂停状态恢复执行，直到下一个断点或执行结束。',
  annotations: {
    title: '恢复执行',
    category: ToolCategory.DEBUGGING,
    readOnlyHint: false,
    requirements: {
      browser: 'connected',
      page: 'selected',
      debugger: 'available',
      recovery: true,
    },
  },
  blockedByDialog: false,
  concurrency: 'page',
  schema: {},
  handler: async (request, response, context) => {
    try {
      const debuggerContext = await getDebuggerFromContext(request.page);
      await debuggerContext.resume();
      response.emit({
        kind: 'debugger',
        success: true,
        message: '执行已恢复',
        tooltype: 'resume',
        data: {action: 'resume'},
      });
    } catch (error) {
      if (error instanceof ToolError) throw error;
      throw createToolError(
        ErrorCodes.RUNTIME,
        `恢复执行失败: ${error instanceof Error ? error.message : String(error)}`,
        {toolName: 'resume'},
      );
    }
  },
});

/**
 * 暂停执行。
 */
export const pause = definePageTool({
  name: 'pause',
  aliases: ['debugger_pause'],
  description: '暂停 JavaScript 执行。用于中断运行中的代码。',
  annotations: {
    title: '暂停执行',
    category: ToolCategory.DEBUGGING,
    readOnlyHint: false,
  },
  blockedByDialog: false,
  concurrency: 'page',
  schema: {},
  handler: async (request, response, context) => {
    try {
      const debuggerContext = await getDebuggerFromContext(request.page);
      const client = debuggerContext.getClient();
      if (!client) {
        throw createToolError(
          ErrorCodes.CONNECTION,
          'Debugger 尚未启用，无法暂停执行',
          {toolName: 'pause'},
        );
      }
      await debuggerContext.pause();
      let reason: string;
      try {
        const pausedState = await debuggerContext.waitForPaused(5000);
        reason = pausedState.reason;
      } catch {
        const current = debuggerContext.getPausedState();
        if (!current) {
          response.emit({
            kind: 'debugger',
            success: true,
            message:
              '暂停请求已下发，但页面 5 秒内未执行 JavaScript（可能处于空闲状态）。' +
              '请求仍然生效，下次 JS 执行时会暂停；可调用 resume 取消。',
            tooltype: 'pause',
            data: {action: 'pause', pending: true},
          });
          return;
        }
        reason = current.reason;
      }
      response.emit({
        kind: 'debugger',
        success: true,
        message: '执行已暂停',
        tooltype: 'pause',
        data: {action: 'pause', reason},
      });
    } catch (error) {
      if (error instanceof ToolError) throw error;
      throw createToolError(
        ErrorCodes.RUNTIME,
        `暂停执行失败: ${error instanceof Error ? error.message : String(error)}`,
        {toolName: 'pause'},
      );
    }
  },
});

/**
 * 列出所有已加载的脚本。
 */
export const listScripts = definePageTool({
  name: 'list_scripts',
  description:
    '列出当前页面加载的所有 JavaScript 脚本。返回脚本 ID、URL 和 Source Map 信息。在设置断点或搜索前使用此工具查找脚本。',
  annotations: {
    title: '列出脚本',
    category: ToolCategory.REVERSE_ENGINEERING,
    readOnlyHint: true,
    requirements: {
      browser: 'connected',
      page: 'selected',
      debugger: 'available',
    },
  },
  schema: {
    filter: zod
      .string()
      .optional()
      .describe('可选的过滤字符串，匹配脚本 URL（不区分大小写）.'),
  },
  handler: async (request, response, context) => {
    try {
      const debuggerContext = await getDebuggerFromContext(request.page);
      let scripts = debuggerContext.getScripts();

      // 应用过滤
      if (request.params.filter) {
        scripts = await debuggerContext.getScriptsByUrlPattern(
          request.params.filter,
        );
      }

      // 只保留 http(s) 协议的脚本（目标站点），排除 chrome-extension:// 等扩展脚本。
      const filteredScripts = scripts.filter(
        s => !!s.url && s.url.startsWith('http'),
      );

      // 过滤掉没有 URL 的脚本（内联/eval 脚本），除非它们是唯一的
      const scriptsWithUrls = filteredScripts.filter(s => s.url);
      const displayScripts =
        scriptsWithUrls.length > 0 ? scriptsWithUrls : scripts;

      if (displayScripts.length === 0) {
        response.emit({
          kind: 'debugger',
          success: true,
          message: '未找到脚本。',
          tooltype: 'list_scripts',
          data: {scripts: [], filter: request.params.filter || null},
        });
        return;
      }

      const scriptData = displayScripts.map(script => ({
        scriptId: script.scriptId,
        url: script.url || null,
        sourceMapURL: script.sourceMapURL || null,
      }));

      response.emit({
        kind: 'debugger',
        success: true,
        message: `找到 ${displayScripts.length} 个脚本`,
        tooltype: 'list_scripts',
        data: {scripts: scriptData, filter: request.params.filter || null},
      });
    } catch (error) {
      if (error instanceof ToolError) throw error;
      throw createToolError(
        ErrorCodes.RUNTIME,
        `列出脚本失败: ${error instanceof Error ? error.message : String(error)}`,
        {toolName: 'list_scripts'},
      );
    }
  },
});

/**
 * 获取脚本源码。
 */
export const getScriptSource = definePageTool({
  name: 'get_script_source',
  description:
    '根据脚本 ID 获取 JavaScript 脚本源码的本地缓存路径。触发 CDP 加载并写入临时文件，返回文件路径供后续直接读取。先使用 list_scripts 查找脚本 ID。可选 filePath 参数可将源码写入自定义路径并返回该绝对路径。',
  annotations: {
    title: '获取脚本源码',
    category: ToolCategory.REVERSE_ENGINEERING,
    readOnlyHint: true,
  },
  schema: {
    // 接受字符串或数字：纯远程 CLI（browsercli）会把纯数字 ID 自动推断为
    // number，这里统一归一化为 string，避免 [VALIDATION] 校验失败。
    scriptId: scriptIdSchema
      .optional()
      .describe(
        '脚本 ID（来自 list_scripts）用于获取源码缓存路径。页面刷新后 scriptId 会重新分配，可搭配 locator 恢复定位。',
      ),
    locator: scriptLocatorSchema
      .optional()
      .describe(
        '脚本定位器（来自 get_script_source 返回的 locator 字段）。当 scriptId 失效或省略时，用于按 URL/长度/hash 重新定位同一脚本。',
      ),
    filePath: zod
      .string()
      .optional()
      .describe(
        '可选的自定义保存路径。提供时将源码写入该文件并返回其绝对路径；不传则使用内置临时缓存路径。',
      ),
    startLine: zod
      .number()
      .int()
      .positive()
      .optional()
      .describe('可选的起始行号（从 1 开始，须与 endLine 同时提供）。'),
    endLine: zod
      .number()
      .int()
      .positive()
      .optional()
      .describe(
        '可选的结束行号（从 1 开始，包含该行，须与 startLine 同时提供）。',
      ),
  },
  handler: async (request, response, context) => {
    const {filePath, startLine, endLine, locator} = request.params;
    // scriptId 可能被 browsercli 推断为 number，统一归一化为 string。
    // schema 的 transform 在生产管线会生效，但单测直接调用 handler 时不会经过
    // schema，这里再做一次兜底，保证 resolveScript 的精确匹配。scriptId 与
    // locator 均为可选，由 resolver 校验至少提供其一。
    const scriptId =
      request.params.scriptId !== undefined
        ? String(request.params.scriptId)
        : undefined;

    try {
      if ((startLine === undefined) !== (endLine === undefined)) {
        throw new Error('startLine 与 endLine 必须同时提供');
      }
      if (
        startLine !== undefined &&
        endLine !== undefined &&
        startLine > endLine
      ) {
        throw new Error('startLine 不能大于 endLine');
      }

      const debuggerContext = await getDebuggerFromContext(request.page);
      const resolved = await resolveScript(
        {
          getScripts: () => debuggerContext.getScripts(),
          getScriptSource: (id: string) => debuggerContext.getScriptSource(id),
          // DebuggerManager 自身不含 resolvePage，pageId 存在性校验须复用
          // 工具上下文的页面解析能力。
          resolvePage: (selector: PageSelector) =>
            context.resolvePage(selector),
        },
        {
          scriptId,
          locator,
        },
      );

      let sourcePath: string;
      let bytesWritten: number | undefined;
      if (filePath) {
        // 显式 filePath：走原子写入器，完整落盘 + 字节长度/SHA-256 校验。
        const target = path.resolve(filePath);
        const written = await writeScriptFileAtomic(target, resolved.source);
        sourcePath = target;
        bytesWritten = written.bytesWritten;
      } else {
        // 未传 filePath：保持原有行为，返回内置缓存路径。
        const cachePath = await debuggerContext.getScriptSourcePath(
          resolved.scriptId,
        );
        if (!cachePath) {
          throw createToolError(
            ErrorCodes.NOT_FOUND,
            `未找到脚本 ${resolved.scriptId} 的源码或加载失败。`,
            {toolName: 'get_script_source', scriptId: resolved.scriptId},
          );
        }
        sourcePath = cachePath;
      }

      const excerpt =
        startLine !== undefined && endLine !== undefined
          ? resolved.source
              .split(/\r?\n/)
              .slice(startLine - 1, endLine)
              .join('\n')
          : undefined;

      const selectedPage = request.page.rawPage;

      response.emit({
        kind: 'debugger',
        success: true,
        message: `脚本 ${resolved.scriptId} 源码已缓存至 ${sourcePath}`,
        tooltype: 'get_script_source',
        data: {
          scriptId: resolved.scriptId,
          url: resolved.url || null,
          sourceLength: resolved.sourceLength,
          sourcePath,
          sha256: resolved.sha256,
          // 该工具返回文件路径而非内联源码，磁盘文件始终是经 sha256 校验的完整源码，
          // 因此 responseTruncated 恒为 false（startLine/endLine 是用户显式请求的区间，非预算截断）。
          responseTruncated: false,
          matchedBy: resolved.matchedBy,
          locator: {
            ...(selectedPage ? {pageId: context.getPageId(selectedPage)} : {}),
            // url 保留原始值（内联/eval 脚本为 ''），确保 locator 可往返精确匹配；
            // 顶层 url 字段仍归一化为 null 供展示。
            url: resolved.url,
            sourceLength: resolved.sourceLength,
            contentHash: resolved.sha256,
          },
          ...(resolved.staleScriptIdRecovered
            ? {staleScriptIdRecovered: true}
            : {}),
          ...(bytesWritten === undefined ? {} : {bytesWritten}),
          ...(excerpt === undefined
            ? {}
            : {startLine, endLine, source: excerpt}),
        },
      });
    } catch (error) {
      if (error instanceof ToolError) throw error;
      throw createToolError(
        ErrorCodes.RUNTIME,
        `获取脚本源码路径失败: ${error instanceof Error ? error.message : String(error)}`,
        {
          toolName: 'get_script_source',
          ...(scriptId !== undefined ? {scriptId} : {}),
        },
      );
    }
  },
});

/**
 * 中间截断 URL：保留头部（origin + 路径起点）与尾部（末段路径/查询），
 * 比单纯末尾截断更利于识别 combo/合并服务脚本的来源。
 */
/**
 * 在源码中搜索。
 */
export const searchInSources = definePageTool({
  name: 'search_in_sources',
  description:
    '在已加载的 JavaScript 源码中搜索字符串或正则表达式。全局搜索每条匹配返回脚本 ID、行号与源码缓存路径（sourcePath）；传入 scriptId 时进入单脚本精确定位模式，返回精确列号（columnNumber）、字符偏移与上下文片段（适用于压缩单行文件设断点）。可选 filePath 参数（目录）可将每个匹配脚本的源码写入该目录（<filePath>/<scriptId>.js）并返回绝对路径。',
  annotations: {
    title: '在源码中搜索',
    category: ToolCategory.REVERSE_ENGINEERING,
    readOnlyHint: true,
  },
  blockedByDialog: false,
  concurrency: 'page',
  schema: {
    query: zod.string().describe('搜索查询（字符串或正则表达式）。'),
    scriptId: scriptIdSchema
      .optional()
      .describe(
        '可选：限定在指定脚本 ID（来自 list_scripts）内精确定位，返回精确列号与前后字符上下文。',
      ),
    occurrence: zod
      .number()
      .int()
      .positive()
      .optional()
      .default(1)
      .describe(
        '单脚本搜索（提供 scriptId 时）要定位的第几个匹配（1=第一个，2=第二个，默认: 1）。',
      ),
    contextChars: zod
      .number()
      .int()
      .nonnegative()
      .optional()
      .default(100)
      .describe(
        '单脚本搜索（提供 scriptId 时）匹配前后显示的字符数（默认: 100）。',
      ),
    caseSensitive: zod
      .boolean()
      .optional()
      .default(false)
      .describe('搜索是否区分大小写。'),
    isRegex: zod
      .boolean()
      .optional()
      .default(false)
      .describe('是否将查询视为正则表达式。'),
    maxResults: zod
      .number()
      .int()
      .optional()
      .default(30)
      .describe('返回的最大结果数（默认: 30）。'),
    excludeMinified: zod
      .boolean()
      .optional()
      .default(false)
      .describe('跳过压缩文件（行长度 > 10000 字符）。默认: false。'),
    urlFilter: zod
      .string()
      .optional()
      .describe('只搜索 URL 包含此字符串的脚本（不区分大小写）。'),
    source: zod
      .enum(['live', 'cache', 'auto'])
      .optional()
      .default('auto')
      .describe(
        "搜索来源：'live' 只走 CDP，'cache' 只走本地缓存，'auto' 先尝试 CDP 失败时 fallback 到缓存",
      ),
    filePath: zod
      .string()
      .optional()
      .describe(
        '可选的目录路径。提供时把每个匹配脚本的源码写入该目录下以脚本 ID 命名的文件（<filePath>/<scriptId>.js）并返回其绝对路径；不传则使用内置临时缓存路径。',
      ),
  },
  handler: async (request, response, context) => {
    const {
      query,
      scriptId: rawScriptId,
      occurrence = 1,
      contextChars = 100,
      caseSensitive,
      isRegex,
      maxResults,
      excludeMinified,
      urlFilter,
      source,
      filePath,
    } = request.params;

    const targetScriptId =
      rawScriptId !== undefined ? String(rawScriptId) : undefined;

    if (targetScriptId) {
      try {
        const debuggerContext = await getDebuggerFromContext(request.page);
        const output = await searchSingleScript(debuggerContext, {
          scriptId: targetScriptId,
          query,
          occurrence,
          contextChars,
          caseSensitive,
          isRegex,
          filePath,
        });
        response.emit({
          kind: 'debugger',
          success: true,
          message: output.message,
          tooltype: 'search_in_sources',
          data: output.data,
        });
        return;
      } catch (error) {
        if (error instanceof ToolError) throw error;
        throw createToolError(
          ErrorCodes.RUNTIME,
          `搜索失败: ${error instanceof Error ? error.message : String(error)}`,
          {toolName: 'search_in_sources', scriptId: targetScriptId, query},
        );
      }
    }

    const output = await searchAcrossScripts({
      query,
      caseSensitive,
      isRegex,
      maxResults,
      excludeMinified,
      urlFilter,
      source,
      filePath,
      getDebugger: () => getDebuggerFromContext(request.page),
    });
    response.emit({
      kind: 'debugger',
      success: true,
      message: output.message,
      tooltype: 'search_in_sources',
      data: output.data,
    });
  },
});

/**
 * 设置 XHR 断点。
 */
export const breakOnXhr = defineXhrBreakpointTool({
  name: 'break_on_xhr',
  description: '在 XHR/Fetch 请求 URL 包含指定字符串时触发断点。',
  title: '设置 XHR 断点',
  cdpMethod: 'DOMDebugger.setXHRBreakpoint',
  buildSuccessMessage: url => `XHR 断点已设置，URL 模式: "${url}"`,
  successData: url => ({url, hint: '匹配的 XHR/Fetch 请求发出时将暂停执行。'}),
  failurePrefix: '设置 XHR 断点失败',
});

/**
 * 移除 XHR 断点。
 */
export const removeXhrBreakpoint = defineXhrBreakpointTool({
  name: 'remove_xhr_breakpoint',
  description: '移除 XHR/Fetch 断点。',
  title: '移除 XHR 断点',
  cdpMethod: 'DOMDebugger.removeXHRBreakpoint',
  buildSuccessMessage: url => `XHR 断点已移除: "${url}"`,
  successData: url => ({url}),
  failurePrefix: '移除 XHR 断点失败',
});

/**
 * 追踪函数调用。
 */
export const traceFunction = definePageTool({
  name: 'trace_function',
  description:
    '追踪源码中指定名称的函数调用。适用于任何函数（包括 webpack/rollup 打包的内部函数）。使用"日志点"（条件断点）记录参数而不暂停执行。',
  annotations: {
    title: '追踪函数',
    category: ToolCategory.REVERSE_ENGINEERING,
    readOnlyHint: false,
  },
  schema: {
    target: zod
      .string()
      .describe(
        '要追踪的函数名。将搜索 "function NAME" 或 "NAME = function" 或 "NAME(" 模式。',
      ),
    urlFilter: zod
      .string()
      .optional()
      .describe('只搜索 URL 包含此字符串的脚本（不区分大小写）。'),
    logArgs: zod
      .boolean()
      .optional()
      .default(true)
      .describe('是否记录函数参数（默认: true）。'),
    logResult: zod
      .boolean()
      .optional()
      .default(true)
      .describe('是否记录返回值（默认: true）。'),
    logStack: zod
      .boolean()
      .optional()
      .default(false)
      .describe('是否记录调用栈（默认: false）。'),
    hookId: zod
      .string()
      .optional()
      .describe('自定义追踪 ID，用于后续识别日志。'),
  },
  handler: async (request, response, _context) => {
    const {target, urlFilter, logArgs, logStack, hookId} = request.params;
    if (!target || typeof target !== 'string') {
      throw createToolError(
        ErrorCodes.VALIDATION,
        'target 参数不能为空。需要提供一个函数名。',
        {toolName: 'trace_function'},
      );
    }
    try {
      const debugger_ = await getDebuggerFromContext(request.page);
      const data = await installFunctionTrace(debugger_, {
        target,
        urlFilter,
        logArgs,
        logStack,
        hookId,
      });
      response.emit({
        kind: 'debugger',
        success: true,
        message: '函数追踪已安装！',
        tooltype: 'trace_function',
        data,
      });
    } catch (error) {
      if (error instanceof ToolError) throw error;
      throw createToolError(
        ErrorCodes.RUNTIME,
        `错误: ${error instanceof Error ? error.message : String(error)}`,
        {toolName: 'trace_function', target: request.params.target},
      );
    }
  },
});

/**
 * 获取请求发起者信息。
 */
export const getRequestInitiator = definePageTool({
  name: 'get_request_initiator',
  description:
    '获取网络请求的 JavaScript 调用栈（发起者）。帮助追踪哪个代码触发了 API 调用。',
  annotations: {
    title: '获取请求发起者',
    category: ToolCategory.REVERSE_ENGINEERING,
    readOnlyHint: true,
  },
  schema: {
    requestId: zod
      .number()
      .int()
      .describe('请求 ID（来自 list_network_requests）用于获取发起者。'),
  },
  handler: async (request, response, context) => {
    const {requestId} = request.params;

    try {
      const httpRequest = request.page.getNetworkRequestById(requestId);
      const initiator = request.page.getRequestInitiator(httpRequest);

      if (!initiator) {
        throw createToolError(
          ErrorCodes.NOT_FOUND,
          `未找到请求 ${requestId} 的发起者信息。`,
          {
            toolName: 'get_request_initiator',
            requestId,
            hint: '这可能是导航请求或发起者未被捕获。',
          },
        );
      }

      const stackFrames =
        initiator.stack?.callFrames?.map((frame, i) => ({
          index: i + 1,
          functionName: frame.functionName || '(匿名)',
          url: frame.url,
          lineNumber: frame.lineNumber + 1,
          columnNumber: frame.columnNumber,
        })) || [];

      response.emit({
        kind: 'debugger',
        success: true,
        message: `请求 ${httpRequest.url()} 的发起者信息获取完成`,
        tooltype: 'get_request_initiator',
        data: {
          requestId,
          requestUrl: httpRequest.url(),
          type: initiator.type,
          url: initiator.url || null,
          lineNumber:
            initiator.lineNumber !== undefined
              ? initiator.lineNumber + 1
              : null,
          columnNumber:
            initiator.columnNumber !== undefined
              ? initiator.columnNumber
              : null,
          stackFrames,
          hasStack: stackFrames.length > 0,
        },
      });
    } catch (error) {
      if (error instanceof ToolError) throw error;
      throw createToolError(
        ErrorCodes.RUNTIME,
        `获取发起者失败: ${error instanceof Error ? error.message : String(error)}`,
        {
          toolName: 'get_request_initiator',
          requestId: request.params.requestId,
        },
      );
    }
  },
});

/**
 * 获取当前暂停信息。
 */
export const getPausedInfo = definePageTool({
  name: 'get_paused_info',
  aliases: ['debugger_get_paused_state'],
  description:
    '获取当前暂停状态信息，包括调用栈、当前位置和作用域变量。在断点命中后使用此工具了解执行上下文；设置 scopeFrames="all" 可额外展开全部调用帧的 local 局部变量摘要。',
  annotations: {
    title: '获取暂停信息',
    category: ToolCategory.DEBUGGING,
    readOnlyHint: true,
  },
  blockedByDialog: false,
  concurrency: 'page',
  schema: {
    includeScopes: zod
      .boolean()
      .optional()
      .default(true)
      .describe('是否包含作用域变量（默认: true）。'),
    scopeFrames: zod
      .enum(['top', 'all'])
      .optional()
      .default('top')
      .describe(
        '作用域变量的提取范围："top" 仅展开顶层帧非全局作用域（默认）；"all" 额外展开全部调用帧的 local 局部变量摘要。',
      ),
  },
  handler: async (request, response, context) => {
    try {
      const debuggerContext = await getDebuggerFromContext(request.page);
      const pausedInfo = await buildPausedInfoData(debuggerContext, {
        includeScopes: request.params.includeScopes,
        scopeFrames: request.params.scopeFrames,
      });

      if (!pausedInfo) {
        throw createToolError(
          ErrorCodes.DEBUGGER_NOT_PAUSED,
          '执行未暂停。',
          {toolName: 'get_paused_info'},
          {
            recovery: {
              tool: 'pause',
              command: 'browsercli pause',
              reason: 'Pause execution first',
            },
          },
        );
      }

      response.emit({
        kind: 'debugger',
        success: true,
        message: '执行已暂停',
        tooltype: 'get_paused_info',
        data: pausedInfo,
      });
    } catch (error) {
      if (error instanceof ToolError) throw error;
      throw createToolError(
        ErrorCodes.RUNTIME,
        `获取暂停信息失败: ${error instanceof Error ? error.message : String(error)}`,
        {toolName: 'get_paused_info'},
      );
    }
  },
});

/**
 * 在调用帧上执行表达式。
 */
export const evaluateOnCallframe = definePageTool({
  name: 'evaluate_on_callframe',
  aliases: ['debugger_evaluate'],
  description:
    '在暂停时的指定调用帧上下文中执行 JavaScript 表达式。允许检查变量和执行代码。',
  annotations: {
    title: '在调用帧上执行',
    category: ToolCategory.DEBUGGING,
    readOnlyHint: true,
    requirements: {
      browser: 'connected',
      page: 'selected',
      debugger: 'paused',
    },
  },
  blockedByDialog: false,
  concurrency: 'page',
  schema: {
    expression: zod.string().describe('要执行的 JavaScript 表达式。'),
    frameIndex: zod
      .number()
      .int()
      .optional()
      .default(0)
      .describe('要执行表达式的调用帧索引（0=顶层帧，默认: 0）。'),
  },
  handler: async (request, response, context) => {
    const {expression, frameIndex: rawFrameIndex} = request.params;
    const frameIndex = rawFrameIndex ?? 0;

    try {
      const debuggerContext = await getDebuggerFromContext(request.page);
      const pausedState = debuggerContext.getPausedState();

      if (!pausedState) {
        throw createToolError(
          ErrorCodes.DEBUGGER_NOT_PAUSED,
          '执行未暂停，无法执行表达式。',
          {toolName: 'evaluate_on_callframe'},
          {
            recovery: {
              tool: 'pause',
              command: 'browsercli pause',
              reason: 'Pause execution first',
            },
          },
        );
      }

      if (frameIndex >= pausedState.callFrames.length) {
        throw createToolError(
          ErrorCodes.VALIDATION,
          `无效的帧索引 ${frameIndex}。可用帧: 0-${pausedState.callFrames.length - 1}`,
          {
            toolName: 'evaluate_on_callframe',
            frameIndex,
            availableFrames: pausedState.callFrames.length,
          },
        );
      }

      const callFrameId = pausedState.callFrames[frameIndex].callFrameId;

      const result = await debuggerContext.evaluateOnCallFrame({
        callFrameId,
        expression,
        returnByValue: true,
        generatePreview: true,
      });

      if (result.exceptionDetails) {
        throw createToolError(
          ErrorCodes.RUNTIME,
          `错误: ${result.exceptionDetails.text}`,
          {
            toolName: 'evaluate_on_callframe',
            expression,
            frameIndex,
            exception: result.exceptionDetails.exception?.description || null,
          },
        );
      } else {
        response.emit({
          kind: 'debugger',
          success: true,
          message: '执行成功',
          tooltype: 'evaluate_on_callframe',
          data: {
            expression,
            frameIndex,
            result:
              result.result.value !== undefined
                ? result.result.value
                : result.result.description || `[${result.result.type}]`,
          },
        });
      }
    } catch (error) {
      if (error instanceof ToolError) throw error;
      throw createToolError(
        ErrorCodes.RUNTIME,
        `执行失败: ${error instanceof Error ? error.message : String(error)}`,
        {
          toolName: 'evaluate_on_callframe',
          expression: request.params.expression,
        },
      );
    }
  },
});

/**
 * 在文本上设置断点。
 */
export const setBreakpointOnText = definePageTool({
  name: 'set_breakpoint_on_text',
  description:
    '在指定代码文本（函数名、语句等）上设置断点，通过搜索自动确定精确位置。适用于正常和压缩文件。注意：优先使用 create_hook(type="function", inject=true) 监控函数调用 — 它无需暂停执行即可捕获参数/返回值。仅在需要检查特定代码位置的局部变量时使用此工具。',
  annotations: {
    title: '在文本上设置断点',
    category: ToolCategory.REVERSE_ENGINEERING,
    readOnlyHint: false,
  },
  schema: {
    text: zod
      .string()
      .describe(
        '要查找并设置断点的代码文本（如 "function myFunc", "fetchData(", "apiCall"）。',
      ),
    urlFilter: zod
      .string()
      .optional()
      .describe('只搜索 URL 包含此字符串的脚本（不区分大小写）。'),
    occurrence: zod
      .number()
      .int()
      .optional()
      .default(1)
      .describe('要断点的第几个匹配（1=第一个，2=第二个，等）。'),
    condition: zod
      .string()
      .optional()
      .describe('条件表达式，断点仅在表达式求值为 true 时触发。'),
  },
  handler: async (request, response, _context) => {
    const {text, urlFilter, occurrence = 1, condition} = request.params;
    try {
      const debuggerContext = await getDebuggerFromContext(request.page);
      const data = await setBreakpointByText(debuggerContext, {
        text,
        urlFilter,
        occurrence,
        condition,
      });
      response.emit({
        kind: 'debugger',
        success: true,
        message: '断点设置成功！',
        tooltype: 'set_breakpoint_on_text',
        data,
      });
    } catch (error) {
      if (error instanceof ToolError) throw error;
      throw createToolError(
        ErrorCodes.RUNTIME,
        `错误: ${error instanceof Error ? error.message : String(error)}`,
        {toolName: 'set_breakpoint_on_text', text: request.params.text},
      );
    }
  },
});

const STEP_DIRECTION_ACTIONS = {
  into: 'stepInto',
  over: 'stepOver',
  out: 'stepOut',
} as const;

/**
 * 统一步进工具（对齐 chrome-devtools-mcp debugger_step）。
 */
export const debuggerStep = definePageTool({
  name: 'debugger_step',
  description:
    '在当前暂停的调用帧上执行单步调试（into / over / out），并返回更新后的暂停状态与调用栈。',
  annotations: {
    title: '单步调试',
    category: ToolCategory.DEBUGGING,
    readOnlyHint: false,
  },
  blockedByDialog: false,
  concurrency: 'page',
  schema: {
    direction: zod
      .enum(['into', 'over', 'out'])
      .describe('单步方向：into（步入）、over（步过）或 out（步出）。'),
    includePausedInfo: zod
      .boolean()
      .optional()
      .default(true)
      .describe('返回值是否携带暂停后的 callFrames/scopes（默认 true）。'),
    includeScopes: zod
      .boolean()
      .optional()
      .default(true)
      .describe('暂停信息中是否包含作用域变量（默认 true）。'),
    timeout: zod
      .number()
      .int()
      .min(1)
      .max(30000)
      .optional()
      .describe(
        '若步进后尚未命中下一次暂停，最多额外等待的毫秒数（1-30000）。',
      ),
  },
  handler: async (request, response, context) => {
    const {direction, includePausedInfo, includeScopes, timeout} =
      request.params;
    const action = STEP_DIRECTION_ACTIONS[direction];

    await runTool(
      response,
      request,
      'debugger_step',
      async () => {
        const debuggerContext = await getDebuggerFromContext(request.page);
        if (!debuggerContext.isPaused()) {
          throw createToolError(
            ErrorCodes.DEBUGGER_NOT_PAUSED,
            '执行未暂停，无法单步调试。请先设置断点或调用 pause。',
            {toolName: 'debugger_step', direction},
            {
              recovery: {
                tool: 'pause',
                command: 'browsercli pause',
                reason: 'Pause execution first',
              },
            },
          );
        }
        await debuggerContext[action]();
        if (!debuggerContext.isPaused() && timeout !== undefined) {
          await debuggerContext.waitForPaused(timeout).catch(() => null);
        }
        const pausedInfo =
          includePausedInfo !== false
            ? await buildPausedInfoData(debuggerContext, {includeScopes})
            : null;
        response.emit({
          kind: 'debugger',
          success: true,
          message: `已执行单步 ${direction}。`,
          tooltype: 'debugger_step',
          data: {
            direction,
            action,
            isPaused: debuggerContext.isPaused(),
            pausedInfo: pausedInfo ?? undefined,
          },
        });
      },
      {errorPrefix: `单步 ${direction} 失败`},
    );
  },
});

/**
 * 不占用页面队列地等待下一次 JavaScript 暂停。
 */
export const debuggerWaitForPaused = definePageTool({
  name: 'debugger_wait_for_paused',
  description:
    '不占用页面执行队列地等待下一次 JavaScript 暂停事件（如断点触发或待决 pause），返回暂停原因、命中断点与调用栈。',
  annotations: {
    title: '等待断点暂停',
    category: ToolCategory.DEBUGGING,
    readOnlyHint: true,
  },
  blockedByDialog: false,
  concurrency: 'none',
  schema: {
    timeout: zod
      .number()
      .int()
      .min(1)
      .max(30000)
      .optional()
      .default(30000)
      .describe('最长等待毫秒数（1-30000，默认 30000）。'),
    includeScopes: zod
      .boolean()
      .optional()
      .default(true)
      .describe('暂停信息中是否包含作用域变量（默认 true）。'),
  },
  handler: async (request, response, context) => {
    const {timeout, includeScopes} = request.params;
    const timeoutMs = timeout ?? 30000;

    await runTool(
      response,
      request,
      'debugger_wait_for_paused',
      async () => {
        const debuggerContext = await getDebuggerFromContext(request.page);
        if (!debuggerContext.isPaused()) {
          try {
            await debuggerContext.waitForPaused(timeoutMs);
          } catch (error) {
            throw createToolError(
              ErrorCodes.TIMEOUT,
              error instanceof Error
                ? error.message
                : `等待暂停超时（${timeoutMs}ms）`,
              {toolName: 'debugger_wait_for_paused', timeout: timeoutMs},
            );
          }
        }
        const pausedInfo = await buildPausedInfoData(debuggerContext, {
          includeScopes,
        });
        response.emit({
          kind: 'debugger',
          success: true,
          message: 'JavaScript 执行已暂停。',
          tooltype: 'debugger_wait_for_paused',
          data: {
            isPaused: true,
            pausedInfo: pausedInfo ?? undefined,
          },
        });
      },
      {errorPrefix: '等待暂停失败'},
    );
  },
});

/**
 * 关闭调试会话并恢复页面运行态。
 */
export const debuggerDisable = definePageTool({
  name: 'debugger_disable',
  description:
    '关闭当前调试会话，自动恢复暂停中的页面并移除断点、清理调试监听器。',
  annotations: {
    title: '关闭调试器',
    category: ToolCategory.DEBUGGING,
    readOnlyHint: false,
  },
  blockedByDialog: false,
  concurrency: 'page',
  schema: {},
  handler: async (request, response, context) => {
    await runTool(
      response,
      request,
      'debugger_disable',
      async () => {
        const debuggerContext = await getDebuggerFromContext(request.page);
        if (debuggerContext.isPaused()) {
          await debuggerContext.resume().catch(() => undefined);
        }
        await debuggerContext.disable();
        response.emit({
          kind: 'debugger',
          success: true,
          message: '调试会话已关闭。',
          tooltype: 'debugger_disable',
          data: {disabled: true},
        });
      },
      {errorPrefix: '关闭调试会话失败'},
    );
  },
});

// ─── manifest.ts ─────────────────────────────────────────

export const manifest = {
  name: 'debugger',
  description: 'Debugger protocol inspection and breakpoint tools.',
  profile: 'full',
  prerequisites: {
    setBreakpoint: [
      {condition: 'requiresPage', fix: 'Start or attach a browser page first.'},
      {
        condition: 'requiresDebugger',
        fix: 'Ensure debugger context is available.',
      },
    ],
    listScripts: [
      {condition: 'requiresPage', fix: 'Start or attach a browser page first.'},
      {
        condition: 'requiresDebugger',
        fix: 'Ensure debugger context is available.',
      },
    ],
    traceFunction: [
      {condition: 'requiresPage', fix: 'Start or attach a browser page first.'},
      {
        condition: 'requiresDebugger',
        fix: 'Ensure debugger context is available.',
      },
    ],
  },
  tools: [
    {modulePath: './debugger.js', handlerName: 'setBreakpoint'},
    {modulePath: './debugger.js', handlerName: 'removeBreakpoint'},
    {modulePath: './debugger.js', handlerName: 'listBreakpoints'},
    {
      modulePath: './debugger.js',
      handlerName: 'resume',
      requirements: {
        browser: 'connected',
        page: 'selected',
        debugger: 'available',
        recovery: true,
      },
    },
    {modulePath: './debugger.js', handlerName: 'pause'},
    {
      modulePath: './debugger.js',
      handlerName: 'listScripts',
      requirements: {
        browser: 'connected',
        page: 'selected',
        debugger: 'available',
      },
    },
    {modulePath: './debugger.js', handlerName: 'getScriptSource'},
    {modulePath: './debugger.js', handlerName: 'searchInSources'},
    {modulePath: './debugger.js', handlerName: 'getStorage'},
    {modulePath: './debugger.js', handlerName: 'breakOnXhr'},
    {modulePath: './debugger.js', handlerName: 'removeXhrBreakpoint'},
    {modulePath: './debugger.js', handlerName: 'monitorEvents'},
    {modulePath: './debugger.js', handlerName: 'stopMonitor'},
    {modulePath: './debugger.js', handlerName: 'traceFunction'},
    {modulePath: './debugger.js', handlerName: 'inspectObject'},
    {modulePath: './debugger.js', handlerName: 'getRequestInitiator'},
    {modulePath: './debugger.js', handlerName: 'getPausedInfo'},
    {
      modulePath: './debugger.js',
      handlerName: 'evaluateOnCallframe',
      requirements: {
        browser: 'connected',
        page: 'selected',
        debugger: 'paused',
      },
    },
    {modulePath: './debugger.js', handlerName: 'setBreakpointOnText'},
    {modulePath: './debugger.js', handlerName: 'setLogpoints'},
    {modulePath: './debugger.js', handlerName: 'debuggerStep'},
    {modulePath: './debugger.js', handlerName: 'debuggerWaitForPaused'},
    {modulePath: './debugger.js', handlerName: 'debuggerDisable'},
  ],
} satisfies DomainManifest;
