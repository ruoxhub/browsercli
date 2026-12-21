/**
 * @license
 * Copyright 2026 Browser-CLI
 * SPDX-License-Identifier: Apache-2.0
 */

import {readFile} from 'node:fs/promises';
import path from 'node:path';

import {
  compareCaptures,
  type CaptureCompareResult,
} from '../modules/captureCompare/diff.js';
import {zod} from '../third_party/index.js';
import {createToolError, ErrorCodes} from '../utils/errors.js';

import {ToolCategory} from './categories.js';
import type {DomainManifest} from './manifest.js';
import {detailSchema} from './shared/scriptSources.js';
import {defineStatelessTool} from './ToolDefinition.js';

async function loadJsonInput(
  input: string,
  label: string,
  toolName: string,
): Promise<unknown> {
  const trimmed = input.trim();
  if (trimmed.startsWith('{') || trimmed.startsWith('[')) {
    try {
      return JSON.parse(trimmed);
    } catch (error) {
      throw createToolError(
        ErrorCodes.VALIDATION,
        `${label} 内联 JSON 解析失败: ${error instanceof Error ? error.message : String(error)}`,
        {toolName},
      );
    }
  }
  const resolved = path.resolve(process.cwd(), trimmed);
  let text: string;
  try {
    text = await readFile(resolved, 'utf8');
  } catch (error) {
    throw createToolError(
      ErrorCodes.VALIDATION,
      `无法读取 ${label} 文件: ${resolved} (${error instanceof Error ? error.message : String(error)})`,
      {toolName},
    );
  }
  try {
    return JSON.parse(text);
  } catch (error) {
    throw createToolError(
      ErrorCodes.VALIDATION,
      `${label} JSON 解析失败: ${error instanceof Error ? error.message : String(error)}`,
      {toolName},
    );
  }
}

function summarizeComparison(
  result: CaptureCompareResult,
): CaptureCompareResult {
  const max = 20;
  return {
    ...result,
    added: result.added.slice(0, max),
    removed: result.removed.slice(0, max),
    changed: result.changed.slice(0, max),
    truncated:
      result.truncated ||
      result.added.length > max ||
      result.removed.length > max ||
      result.changed.length > max,
  };
}

export const compareCapturesTool = defineStatelessTool({
  name: 'compare_captures',
  description:
    '对比两份采集结果（inspect_page 快照、run_scenario 结果、或网络 api-surface），输出确定性投影的 added/removed/changed；默认忽略时间戳/耗时/请求 id 等 volatile 字段。',
  annotations: {
    category: ToolCategory.REVERSE_ENGINEERING,
    readOnlyHint: true,
  },
  schema: {
    before: zod
      .string()
      .min(1)
      .describe('对比基准采集：内联 JSON 字符串，或 JSON 文件路径。'),
    after: zod
      .string()
      .min(1)
      .describe('对比目标采集：内联 JSON 字符串，或 JSON 文件路径。'),
    ignoreKeys: zod
      .array(zod.string())
      .optional()
      .describe('额外忽略的字段名（任意深度）。'),
    ignorePaths: zod
      .array(zod.string())
      .optional()
      .describe('额外忽略的路径前缀（点号分隔，如 "storage.cookies"）。'),
    maxEntries: zod
      .number()
      .int()
      .min(1)
      .max(5000)
      .optional()
      .describe('每个列表最多返回的条目数（默认 200）。'),
    detail: detailSchema,
  },
  handler: async (request, response) => {
    const toolName = 'compare_captures';
    const params = request.params;
    const before = await loadJsonInput(params.before, 'before', toolName);
    const after = await loadJsonInput(params.after, 'after', toolName);
    let result: CaptureCompareResult;
    try {
      result = compareCaptures(before, after, {
        ...(params.ignoreKeys !== undefined
          ? {ignoreKeys: params.ignoreKeys}
          : {}),
        ...(params.ignorePaths !== undefined
          ? {ignorePaths: params.ignorePaths}
          : {}),
        ...(params.maxEntries !== undefined
          ? {maxEntries: params.maxEntries}
          : {}),
      });
    } catch (error) {
      throw createToolError(
        ErrorCodes.RUNTIME,
        `采集对比失败: ${error instanceof Error ? error.message : String(error)}`,
        {toolName},
      );
    }
    const detail = params.detail ?? 'full';
    const data = detail === 'summary' ? summarizeComparison(result) : result;
    response.setStructuredContent({
      success: true,
      message: `采集对比完成：新增 ${result.summary.added}，删除 ${result.summary.removed}，变更 ${result.summary.changed}`,
      tooltype: 'compare_captures',
      data,
    });
  },
});

export const manifest = {
  name: 'capture_compare',
  description: 'Deterministic capture comparison tools.',
  profile: 'full',
  tools: [
    {
      modulePath: './capture_compare.js',
      handlerName: 'compareCapturesTool',
    },
  ],
} satisfies DomainManifest;
