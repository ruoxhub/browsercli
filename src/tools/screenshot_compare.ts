/**
 * @license
 * Copyright 2026 Browser-CLI
 * SPDX-License-Identifier: Apache-2.0
 */

import {readFile, stat} from 'node:fs/promises';
import path from 'node:path';

import {
  compareScreenshotBuffers,
  DEFAULT_MAX_MEMORY_BYTES,
  MAX_COMPARE_REGIONS,
  ScreenshotCompareError,
  type ScreenshotCompareResult,
  type ScreenshotRegionInput,
} from '../modules/screenshotDiff/compare.js';
import {PngFormatError} from '../modules/screenshotDiff/png.js';
import {zod} from '../third_party/index.js';
import {createToolError, ErrorCodes} from '../utils/errors.js';

import {ToolCategory} from './categories.js';
import type {DomainManifest} from './manifest.js';
import {defineStatelessTool} from './ToolDefinition.js';

const regionSchema = zod.object({
  x: zod.number().int().min(0),
  y: zod.number().int().min(0),
  width: zod.number().int().min(1),
  height: zod.number().int().min(1),
});

async function readPngFile(
  filePath: string,
  label: string,
  maxFileBytes: number,
): Promise<Buffer> {
  const resolved = path.resolve(process.cwd(), filePath);
  let info;
  try {
    info = await stat(resolved);
  } catch (error) {
    throw createToolError(
      ErrorCodes.VALIDATION,
      `无法读取${label} PNG: ${resolved} (${error instanceof Error ? error.message : String(error)})`,
      {toolName: 'compare_screenshots'},
    );
  }
  if (!info.isFile()) {
    throw createToolError(
      ErrorCodes.VALIDATION,
      `${label}路径不是普通文件: ${resolved}`,
      {toolName: 'compare_screenshots'},
    );
  }
  if (info.size > maxFileBytes) {
    throw createToolError(
      ErrorCodes.VALIDATION,
      `${label} PNG 文件大小超出上限：${(info.size / (1024 * 1024)).toFixed(1)} MiB，上限 ${(maxFileBytes / (1024 * 1024)).toFixed(1)} MiB`,
      {toolName: 'compare_screenshots'},
    );
  }
  try {
    return await readFile(resolved);
  } catch (error) {
    throw createToolError(
      ErrorCodes.VALIDATION,
      `无法读取${label} PNG: ${resolved} (${error instanceof Error ? error.message : String(error)})`,
      {toolName: 'compare_screenshots'},
    );
  }
}

function summarizeResult(
  result: ScreenshotCompareResult,
): Record<string, unknown> {
  return {
    sameDimensions: result.sameDimensions,
    dimensions: result.dimensions,
    width: result.width,
    height: result.height,
    channelThreshold: result.channelThreshold,
    totalPixels: result.totalPixels,
    changedPixels: result.changedPixels,
    ratio: result.ratio,
    maxDelta: result.maxDelta,
    changedBounds: result.changedBounds,
    regionCount: result.regions.length,
    changedRegionCount: result.regions.filter(r => r.changedPixels > 0).length,
    outOfBoundsRegionCount: result.regions.filter(
      r => r.status === 'out_of_bounds',
    ).length,
    memory: result.memory,
  };
}

export const compareScreenshotsTool = defineStatelessTool({
  name: 'compare_screenshots',
  description:
    '对比两张本地 PNG 截图的像素差异：输出 changedBounds、差异像素数/比例与可选区域 diff。仅支持 8-bit RGB/RGBA 非隔行 PNG，解码前做内存预算准入。',
  annotations: {
    category: ToolCategory.SCREENSHOT,
    readOnlyHint: true,
  },
  schema: {
    before: zod.string().min(1).describe('变更前 PNG 文件路径。'),
    after: zod.string().min(1).describe('变更后 PNG 文件路径。'),
    channelThreshold: zod
      .number()
      .int()
      .min(0)
      .max(255)
      .optional()
      .describe(
        '像素变化判定阈值：任一 RGBA 通道差值大于该值才算变化（默认 0）。',
      ),
    regions: zod
      .array(regionSchema)
      .max(MAX_COMPARE_REGIONS)
      .optional()
      .describe(
        `可选区域列表（整图坐标，最多 ${MAX_COMPARE_REGIONS} 个），逐区域统计差异。`,
      ),
    maxMemoryBytes: zod
      .number()
      .int()
      .min(1)
      .optional()
      .describe(
        `解码工作内存预算（字节，默认 ${DEFAULT_MAX_MEMORY_BYTES} = 256 MiB）。`,
      ),
    detail: zod
      .enum(['summary', 'full'])
      .optional()
      .describe('输出详细程度（默认 full）。'),
  },
  handler: async (request, response) => {
    const budget = request.params.maxMemoryBytes ?? DEFAULT_MAX_MEMORY_BYTES;
    const beforeBuffer = await readPngFile(
      request.params.before,
      '变更前',
      budget,
    );
    const afterBuffer = await readPngFile(
      request.params.after,
      '变更后',
      budget,
    );
    let result: ScreenshotCompareResult;
    try {
      result = compareScreenshotBuffers(beforeBuffer, afterBuffer, {
        ...(request.params.channelThreshold !== undefined
          ? {channelThreshold: request.params.channelThreshold}
          : {}),
        ...(request.params.regions
          ? {regions: request.params.regions as ScreenshotRegionInput[]}
          : {}),
        ...(request.params.maxMemoryBytes !== undefined
          ? {maxMemoryBytes: request.params.maxMemoryBytes}
          : {}),
      });
    } catch (error) {
      const isValidationError =
        error instanceof PngFormatError ||
        error instanceof ScreenshotCompareError;
      throw createToolError(
        isValidationError ? ErrorCodes.VALIDATION : ErrorCodes.RUNTIME,
        `截图对比失败: ${error instanceof Error ? error.message : String(error)}`,
        {toolName: 'compare_screenshots'},
      );
    }
    const detail = request.params.detail ?? 'full';
    const data = detail === 'summary' ? summarizeResult(result) : result;
    const message = result.sameDimensions
      ? `截图对比完成：${result.changedPixels}/${result.totalPixels} 像素变化（${(result.ratio * 100).toFixed(2)}%）`
      : `截图对比完成（尺寸不一致 ${result.dimensions.before.width}x${result.dimensions.before.height} -> ${result.dimensions.after.width}x${result.dimensions.after.height}，按并集统计）：${result.changedPixels}/${result.totalPixels} 像素变化（${(result.ratio * 100).toFixed(2)}%）`;
    response.setStructuredContent({
      success: true,
      message,
      tooltype: 'compare_screenshots',
      data,
    });
  },
});

export const manifest = {
  name: 'screenshot_compare',
  description: 'Local PNG screenshot pixel comparison tools.',
  profile: 'workflow',
  tools: [
    {
      modulePath: './screenshot_compare.js',
      handlerName: 'compareScreenshotsTool',
    },
  ],
} satisfies DomainManifest;
