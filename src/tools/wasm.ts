/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import {zod} from '../third_party/index.js';
import {createToolError, ErrorCodes} from '../utils/errors.js';

import {ToolCategory} from './categories.js';
import type {DomainManifest} from './manifest.js';
import {definePageTool} from './ToolDefinition.js';

// ─── types.ts ────────────────────────────────────────────

// ─── 基础结果类型 ────────────────────────────────────

// ─── 数据类型 ──────────────────────────────────────────

// ─── 结果类型 ──────────────────────────────────────────

// ─── collectWasm.ts ──────────────────────────────────────

export const collectWasm = definePageTool({
  name: 'collect_wasm',
  description:
    '重新导航到目标 URL，并捕获网络加载与运行时创建的 WebAssembly 模块。',
  annotations: {
    category: ToolCategory.REVERSE_ENGINEERING,
    readOnlyHint: false,
  },
  schema: {
    url: zod.string().url().describe('要重新加载并捕获 WASM 的目标 URL'),
    timeout: zod
      .number()
      .int()
      .positive()
      .optional()
      .describe('页面导航超时时间（毫秒，默认 30000）'),
    waitAfterLoadMs: zod
      .number()
      .int()
      .nonnegative()
      .optional()
      .describe('页面加载后继续等待捕获的时间（毫秒，默认 1000）'),
    includeRuntimeEvents: zod
      .boolean()
      .optional()
      .describe('是否收集运行时事件（默认 true）'),
    maxModules: zod
      .number()
      .int()
      .positive()
      .optional()
      .describe('结果中最多返回的模块数（默认 20）'),
    captureBase64: zod
      .boolean()
      .optional()
      .describe('是否在模块记录中包含 Base64 二进制（默认 false）'),
    clearPrevious: zod
      .boolean()
      .optional()
      .describe(
        '采集前是否清空目标页面已累积的 WASM 模块与运行时事件（默认 false）',
      ),
  },
  handler: async (request, response) => {
    try {
      const {url} = request.params;
      if (!url) {
        throw createToolError(
          ErrorCodes.VALIDATION,
          '收集 WASM 失败：url 不能为空',
          {toolName: 'collect_wasm'},
        );
      }
      const result = await request.page
        .getPageWasmCollector()
        .collect({...request.params, url}, request.signal);
      response.emit({
        kind: 'wasm',
        success: true,
        message: `捕获 ${result.totalModules} 个 WASM 模块、${result.totalRuntimeEvents} 个运行时事件`,
        tooltype: 'collect_wasm',
        logFormat: 'json',
        data: result,
      });
    } catch (error) {
      if (error && typeof error === 'object' && 'code' in error) throw error;
      throw createToolError(
        ErrorCodes.RUNTIME,
        `收集 WASM 失败：${error instanceof Error ? error.message : String(error)}`,
        {toolName: 'collect_wasm'},
      );
    }
  },
});

// ─── wasmDump.ts ─────────────────────────────────────────

export const wasmDump = definePageTool({
  name: 'wasm_dump',
  description:
    '将目标页面（缺省为当前选中页）捕获的 Wasm 模块导出为磁盘上的 .wasm 文件。',
  annotations: {
    category: ToolCategory.REVERSE_ENGINEERING,
    readOnlyHint: false,
  },
  schema: {
    moduleIndex: zod
      .number()
      .int()
      .nonnegative()
      .optional()
      .describe('捕获模块的索引（默认 0）'),
    outputPath: zod
      .string()
      .optional()
      .describe('.wasm 二进制文件的输出路径（相对路径不得越出输出目录）'),
  },
  handler: async (request, response, context) => {
    const {moduleIndex = 0, outputPath: userOutputPath} = request.params;

    try {
      const wasmCollector = request.page.getPageWasmCollector();
      const modules = wasmCollector.getModules();

      if (modules.length === 0) {
        throw createToolError(
          ErrorCodes.NOT_FOUND,
          '目标页面未捕获任何 WASM 模块，请先对该页使用 collect_wasm 捕获',
          {toolName: 'wasm_dump'},
        );
      }

      if (moduleIndex < 0 || moduleIndex >= modules.length) {
        throw createToolError(
          ErrorCodes.VALIDATION,
          `模块索引 ${moduleIndex} 超出范围（共 ${modules.length} 个模块）`,
          {toolName: 'wasm_dump'},
        );
      }

      const module = modules[moduleIndex];
      const bytes = wasmCollector.getModuleBytes(module.id);

      if (!bytes) {
        throw createToolError(
          ErrorCodes.NOT_FOUND,
          `模块 ${module.id} 的二进制数据不可用`,
          {toolName: 'wasm_dump'},
        );
      }

      let outputPath: string;
      try {
        ({filename: outputPath} = await context.saveFile(
          bytes,
          userOutputPath ??
            `wasm_dump_${moduleIndex}_${module.hash.slice(0, 8)}.wasm`,
        ));
      } catch (error) {
        if (
          error instanceof Error &&
          /Path traversal blocked/.test(error.message)
        ) {
          throw createToolError(ErrorCodes.VALIDATION, error.message, {
            toolName: 'wasm_dump',
          });
        }
        throw error;
      }

      response.emit({
        kind: 'wasm',
        success: true,
        message: `已导出模块 ${module.id}（${bytes.byteLength} 字节）到 ${outputPath}`,
        tooltype: 'wasm_dump',
        logFormat: 'json',
        data: {
          moduleId: module.id,
          hash: module.hash,
          size: bytes.byteLength,
          outputPath,
          sourceUrl: module.sourceUrl,
        },
      });
    } catch (error) {
      if (error && typeof error === 'object' && 'code' in error) throw error;
      throw createToolError(
        ErrorCodes.RUNTIME,
        `导出 WASM 模块失败：${error instanceof Error ? error.message : String(error)}`,
        {toolName: 'wasm_dump'},
      );
    }
  },
});

// ─── wasmVmpTrace.ts ─────────────────────────────────────

export const wasmVmpTrace = definePageTool({
  name: 'wasm_vmp_trace',
  description:
    '追踪由 JS-Wasm 边界 hook 捕获的 Wasm 运行时事件，默认从当前页面增量拉取最新事件，可选按模块过滤。',
  annotations: {
    category: ToolCategory.REVERSE_ENGINEERING,
    readOnlyHint: true,
  },
  schema: {
    maxEvents: zod
      .number()
      .int()
      .positive()
      .optional()
      .describe('返回的最大事件数（默认 5000）'),
    filterModule: zod.string().optional().describe('按指定模块 ID 过滤事件'),
    refresh: zod
      .boolean()
      .optional()
      .describe('是否先从当前选中页面拉取最新增量运行时事件（默认 true）'),
  },
  handler: async (request, response) => {
    const {maxEvents = 5000, filterModule, refresh = true} = request.params;

    try {
      const wasmCollector = request.page.getPageWasmCollector();
      const refreshed = refresh
        ? await wasmCollector.refresh({signal: request.signal})
        : undefined;
      const diagnostic =
        refreshed && !refreshed.preloadInstalled
          ? `目标页面当前文档未安装 WASM 拦截器（未采集或已重新加载），请先对该页执行 collect_wasm${
              refreshed.evaluationError
                ? `；读取失败：${refreshed.evaluationError}`
                : ''
            }`
          : undefined;
      const allEvents = wasmCollector.getRuntimeEvents();
      const modules = wasmCollector.getModules();

      const filtered = allEvents
        .filter(event => {
          if (filterModule && event.moduleId !== filterModule) {
            return false;
          }
          return true;
        })
        .slice(0, maxEvents);

      response.emit({
        kind: 'wasm',
        success: true,
        message: `捕获到 ${filtered.length} 个运行时事件（共 ${allEvents.length} 个，${modules.length} 个模块）${
          diagnostic ? `。${diagnostic}` : ''
        }`,
        tooltype: 'wasm_vmp_trace',
        logFormat: 'json',
        data: {
          totalEvents: allEvents.length,
          filteredEvents: filtered.length,
          events: filtered,
          modules: modules.map(m => ({id: m.id, hash: m.hash, size: m.size})),
          ...(refreshed ? {preloadInstalled: refreshed.preloadInstalled} : {}),
          ...(diagnostic ? {diagnostic} : {}),
        },
      });
    } catch (error) {
      if (error && typeof error === 'object' && 'code' in error) throw error;
      throw createToolError(
        ErrorCodes.RUNTIME,
        `获取 VMP trace 失败：${error instanceof Error ? error.message : String(error)}`,
        {toolName: 'wasm_vmp_trace'},
      );
    }
  },
});

// ─── manifest.ts ─────────────────────────────────────────

export const manifest = {
  name: 'wasm',
  description: 'WebAssembly reverse engineering tools.',
  profile: 'full',
  tools: [
    {modulePath: './wasm.js', handlerName: 'collectWasm'},
    {modulePath: './wasm.js', handlerName: 'wasmDump'},
    {modulePath: './wasm.js', handlerName: 'wasmVmpTrace'},
  ],
} satisfies DomainManifest;
