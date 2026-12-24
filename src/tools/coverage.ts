/**
 * @license
 * Copyright 2026 Browser-CLI
 * SPDX-License-Identifier: Apache-2.0
 */

import type {Page} from 'patchright';

import {getPersistentCdpSession} from '../modules/browser/cdpUtils.js';
import {
  projectCoverage,
  startPreciseCoverage,
  stopPreciseCoverage,
  takePreciseCoverage,
  type CdpClient,
  type CoverageOptions,
  type ScriptCoverage,
} from '../modules/coverage/CoverageManager.js';
import {projectEventListeners} from '../modules/coverage/eventListeners.js';
import {zod} from '../third_party/index.js';
import {createToolError, ErrorCodes} from '../utils/errors.js';

import {ToolCategory} from './categories.js';
import type {DomainManifest} from './manifest.js';
import {resolveTargetLocator} from './shared/elementLocator.js';
import {detailSchema} from './shared/scriptSources.js';
import {definePageTool} from './ToolDefinition.js';

interface CoverageState {
  startedAt: number;
  callCount: boolean;
  detailed: boolean;
}

// 覆盖率采集状态按 Page 实例隔离（WeakMap 随页面回收自动清理）。
const coverageStates = new WeakMap<Page, CoverageState>();

function asClient(session: unknown): CdpClient {
  return session as unknown as CdpClient;
}

const coverageOptionsSchema = {
  callCount: zod
    .boolean()
    .optional()
    .describe('是否统计调用次数（默认 true）。'),
  detailed: zod
    .boolean()
    .optional()
    .describe(
      '是否采集块级覆盖率（默认 true，需要浏览器支持 block coverage）。',
    ),
};

const takeOptionsSchema = {
  onlyUncovered: zod
    .boolean()
    .optional()
    .describe('仅返回存在未覆盖区间的脚本（默认 false）。'),
  urlFilter: zod.string().optional().describe('按脚本 URL 的正则表达式过滤。'),
  maxScripts: zod
    .number()
    .int()
    .min(1)
    .max(5000)
    .optional()
    .describe('返回脚本数量上限（默认 200）。'),
  detail: detailSchema,
};

function buildTakeData(
  scripts: ScriptCoverage[],
  params: {
    detail?: 'summary' | 'full';
    onlyUncovered?: boolean;
    urlFilter?: string;
    maxScripts?: number;
  },
  timestamp?: number,
) {
  const detail = params.detail ?? 'full';
  let projection;
  try {
    projection = projectCoverage(scripts, {
      onlyUncovered: params.onlyUncovered ?? false,
      ...(params.urlFilter !== undefined ? {urlFilter: params.urlFilter} : {}),
      ...(params.maxScripts !== undefined
        ? {maxScripts: params.maxScripts}
        : {}),
      includeFunctions: detail === 'full',
    });
  } catch (error) {
    throw createToolError(
      ErrorCodes.VALIDATION,
      `urlFilter 不是合法的正则表达式: ${error instanceof Error ? error.message : String(error)}`,
      {toolName: 'take_coverage'},
    );
  }
  return {
    ...projection,
    ...(timestamp !== undefined ? {timestamp} : {}),
  };
}

export const startCoverageTool = definePageTool({
  name: 'start_coverage',
  description:
    '启动当前页面的精确 V8 覆盖率采集（CDP Profiler.startPreciseCoverage），可跨多次 take_coverage 累计。',
  annotations: {
    category: ToolCategory.DEBUGGING,
    readOnlyHint: false,
    requirements: {browser: 'connected', page: 'selected'},
  },
  schema: {...coverageOptionsSchema},
  handler: async (request, response) => {
    const rawPage = request.page.rawPage;
    if (coverageStates.has(rawPage)) {
      const state = coverageStates.get(rawPage) as CoverageState;
      throw createToolError(
        ErrorCodes.VALIDATION,
        `当前页面已启动覆盖率采集（startedAt=${new Date(state.startedAt).toISOString()}），请先 stop_coverage。`,
        {toolName: 'start_coverage'},
      );
    }
    const session = await getPersistentCdpSession(rawPage);
    const options: CoverageOptions = {
      callCount: request.params.callCount ?? true,
      detailed: request.params.detailed ?? true,
    };
    try {
      const state = await startPreciseCoverage(asClient(session), options);
      coverageStates.set(rawPage, state);
      response.setStructuredContent({
        success: true,
        message: `已启动覆盖率采集（callCount=${state.callCount}, detailed=${state.detailed}）`,
        tooltype: 'start_coverage',
        data: state,
      });
    } catch (error) {
      throw createToolError(
        ErrorCodes.RUNTIME,
        `启动覆盖率采集失败: ${error instanceof Error ? error.message : String(error)}`,
        {toolName: 'start_coverage'},
      );
    }
  },
});

export const takeCoverageTool = definePageTool({
  name: 'take_coverage',
  description:
    '抓取当前累计的 V8 精确覆盖率（不停止采集）：返回每个脚本的函数/区间覆盖统计，full 模式附带函数级区间明细。',
  annotations: {
    category: ToolCategory.DEBUGGING,
    readOnlyHint: true,
    requirements: {browser: 'connected', page: 'selected'},
  },
  schema: {...takeOptionsSchema},
  handler: async (request, response) => {
    const rawPage = request.page.rawPage;
    if (!coverageStates.has(rawPage)) {
      throw createToolError(
        ErrorCodes.VALIDATION,
        '覆盖率采集尚未启动，请先调用 start_coverage。',
        {toolName: 'take_coverage'},
      );
    }
    try {
      const session = await getPersistentCdpSession(rawPage);
      const result = await takePreciseCoverage(asClient(session));
      const data = buildTakeData(
        result.scripts,
        request.params,
        result.timestamp,
      );
      response.setStructuredContent({
        success: true,
        message: `已抓取覆盖率：${data.summary.scriptCount} 个脚本，${data.summary.coveredRanges}/${data.summary.rangeCount} 个区间已覆盖`,
        tooltype: 'take_coverage',
        data,
      });
    } catch (error) {
      if (error instanceof Error && error.name === 'ToolError') throw error;
      throw createToolError(
        ErrorCodes.RUNTIME,
        `抓取覆盖率失败: ${error instanceof Error ? error.message : String(error)}`,
        {toolName: 'take_coverage'},
      );
    }
  },
});

export const stopCoverageTool = definePageTool({
  name: 'stop_coverage',
  description:
    '抓取最后一次 V8 覆盖率并停止采集（Profiler.stopPreciseCoverage + disable），清理当前页面的覆盖率状态。',
  annotations: {
    category: ToolCategory.DEBUGGING,
    readOnlyHint: false,
    requirements: {browser: 'connected', page: 'selected'},
  },
  schema: {...takeOptionsSchema},
  handler: async (request, response) => {
    const rawPage = request.page.rawPage;
    if (!coverageStates.has(rawPage)) {
      throw createToolError(
        ErrorCodes.VALIDATION,
        '覆盖率采集尚未启动，请先调用 start_coverage。',
        {toolName: 'stop_coverage'},
      );
    }
    try {
      const session = await getPersistentCdpSession(rawPage);
      const result = await stopPreciseCoverage(asClient(session));
      coverageStates.delete(rawPage);
      const data = buildTakeData(
        result.scripts,
        request.params,
        result.timestamp,
      );
      response.setStructuredContent({
        success: true,
        message: `已停止覆盖率采集：${data.summary.scriptCount} 个脚本，${data.summary.coveredRanges}/${data.summary.rangeCount} 个区间已覆盖`,
        tooltype: 'stop_coverage',
        data,
      });
    } catch (error) {
      if (error instanceof Error && error.name === 'ToolError') throw error;
      coverageStates.delete(rawPage);
      throw createToolError(
        ErrorCodes.RUNTIME,
        `停止覆盖率采集失败: ${error instanceof Error ? error.message : String(error)}`,
        {toolName: 'stop_coverage'},
      );
    }
  },
});

const LISTENER_GLOBAL_KEY = '__browsercliEventListenerTarget';

export const listEventListenersTool = definePageTool({
  name: 'list_event_listeners',
  description:
    '列出指定元素上注册的 DOM 事件监听器（CDP DOMDebugger.getEventListeners），支持 uid 或 selector（CSS / role= / text= / xpath= / >> nth=N）。',
  annotations: {
    category: ToolCategory.DEBUGGING,
    readOnlyHint: true,
    requirements: {browser: 'connected', page: 'selected'},
  },
  schema: {
    uid: zod.string().optional().describe('来自 take_snapshot 的元素 uid。'),
    selector: zod
      .string()
      .optional()
      .describe(
        '元素选择器（CSS / role= / text= / xpath= / >> nth=N），与 uid 二选一。',
      ),
    depth: zod
      .number()
      .int()
      .min(0)
      .max(10)
      .optional()
      .describe('监听器遍历深度（默认 1）。'),
    types: zod
      .array(zod.string())
      .optional()
      .describe('仅保留指定事件类型（如 ["click","input"]）。'),
    maxListeners: zod
      .number()
      .int()
      .min(1)
      .max(2000)
      .optional()
      .describe('返回监听器数量上限（默认 200）。'),
    detail: detailSchema,
  },
  handler: async (request, response) => {
    const toolName = 'list_event_listeners';
    const {uid, selector} = request.params;
    if (!uid && !selector) {
      throw createToolError(
        ErrorCodes.VALIDATION,
        '必须提供 uid 或 selector 之一。',
        {toolName},
      );
    }
    if (uid && selector) {
      throw createToolError(
        ErrorCodes.VALIDATION,
        'uid 与 selector 只能提供一个。',
        {toolName},
      );
    }
    const rawPage = request.page.rawPage;
    const {locator, targetDescription} = await resolveTargetLocator(
      request.page,
      {
        uid,
        selector,
        toolName,
      },
    );
    let handle;
    try {
      handle = await locator.elementHandle({timeout: 5000});
    } catch (error) {
      throw createToolError(
        ErrorCodes.RUNTIME,
        `解析目标元素失败（${targetDescription}）: ${error instanceof Error ? error.message : String(error)}`,
        {toolName},
      );
    }
    if (!handle) {
      throw createToolError(
        ErrorCodes.RUNTIME,
        `未找到目标元素（${targetDescription}）`,
        {toolName},
      );
    }
    try {
      await handle.evaluate((el, key) => {
        (window as unknown as Record<string, unknown>)[key] = el;
      }, LISTENER_GLOBAL_KEY);
      const session = await getPersistentCdpSession(rawPage);
      const evaluated = (await session.send('Runtime.evaluate', {
        expression: `window[${JSON.stringify(LISTENER_GLOBAL_KEY)}]`,
        returnByValue: false,
      })) as {result?: {objectId?: string}};
      const objectId = evaluated?.result?.objectId;
      if (!objectId) {
        throw createToolError(
          ErrorCodes.RUNTIME,
          `无法获取目标元素的 CDP 对象引用（${targetDescription}）`,
          {toolName},
        );
      }
      const raw = (await session.send('DOMDebugger.getEventListeners', {
        objectId,
        depth: request.params.depth ?? 1,
        pierce: true,
      })) as {listeners?: unknown[]};
      const projection = projectEventListeners(raw?.listeners ?? [], {
        ...(request.params.maxListeners !== undefined
          ? {maxListeners: request.params.maxListeners}
          : {}),
        ...(request.params.types !== undefined
          ? {types: request.params.types}
          : {}),
      });
      const detail = request.params.detail ?? 'full';
      const data =
        detail === 'summary'
          ? {
              target: {uid, selector, description: targetDescription},
              summary: projection.summary,
              truncated: projection.truncated,
            }
          : {
              target: {uid, selector, description: targetDescription},
              ...projection,
            };
      response.setStructuredContent({
        success: true,
        message: `目标 ${targetDescription} 上共 ${projection.summary.total} 个事件监听器`,
        tooltype: 'list_event_listeners',
        data,
      });
    } catch (error) {
      if (error instanceof Error && error.name === 'ToolError') throw error;
      throw createToolError(
        ErrorCodes.RUNTIME,
        `读取事件监听器失败: ${error instanceof Error ? error.message : String(error)}`,
        {toolName},
      );
    } finally {
      await handle
        .evaluate((_el, key) => {
          delete (window as unknown as Record<string, unknown>)[key];
        }, LISTENER_GLOBAL_KEY)
        .catch(() => undefined);
      await handle.dispose().catch(() => undefined);
    }
  },
});

export const manifest = {
  name: 'coverage',
  description:
    'JavaScript precise coverage and event listener inspection tools.',
  profile: 'workflow',
  tools: [
    {
      modulePath: './coverage.js',
      handlerName: 'startCoverageTool',
    },
    {
      modulePath: './coverage.js',
      handlerName: 'takeCoverageTool',
    },
    {
      modulePath: './coverage.js',
      handlerName: 'stopCoverageTool',
    },
    {
      modulePath: './coverage.js',
      handlerName: 'listEventListenersTool',
    },
  ],
} satisfies DomainManifest;
