/**
 * @license
 * Copyright 2026 Browser-CLI
 * SPDX-License-Identifier: Apache-2.0
 */

import {readFile} from 'node:fs/promises';
import path from 'node:path';

import {
  buildApiSurface,
  summarizeCapture,
} from '../modules/captureInspect/apiSurface.js';
import {compareStaticAndObserved} from '../modules/captureInspect/compareEndpoints.js';
import {
  parseHar,
  type CapturedRecord,
  type NetworkCaptureInspection,
} from '../modules/captureInspect/har.js';
import {parseSaz} from '../modules/captureInspect/saz.js';
import {analyzeBundle} from '../modules/webStatic/operations.js';
import {zod} from '../third_party/index.js';
import {createToolError, ErrorCodes} from '../utils/errors.js';

import {ToolCategory} from './categories.js';
import type {DomainManifest} from './manifest.js';
import {
  detailSchema,
  fromCollectedSchema,
  limitsSchema,
  pathsSchema,
  resolveScriptSources,
} from './shared/scriptSources.js';
import {defineStatelessTool} from './ToolDefinition.js';

async function readCaptureFile(
  filePath: string,
  toolName: string,
): Promise<Buffer> {
  const resolved = path.resolve(process.cwd(), filePath);
  try {
    return await readFile(resolved);
  } catch (error) {
    throw createToolError(
      ErrorCodes.VALIDATION,
      `无法读取抓包文件: ${resolved} (${error instanceof Error ? error.message : String(error)})`,
      {toolName},
    );
  }
}

function parseCapture(
  buffer: Buffer,
  format: 'har' | 'saz',
  options: {includeBodies?: boolean},
  toolName: string,
): NetworkCaptureInspection {
  try {
    if (format === 'saz') {
      return parseSaz(buffer, options);
    }
    const text = buffer.toString('utf8');
    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch (error) {
      throw createToolError(
        ErrorCodes.VALIDATION,
        `HAR JSON 解析失败: ${error instanceof Error ? error.message : String(error)}`,
        {toolName},
      );
    }
    return parseHar(parsed, options);
  } catch (error) {
    if (error instanceof Error && error.name === 'ToolError') throw error;
    throw createToolError(
      ErrorCodes.RUNTIME,
      `解析 ${format.toUpperCase()} 失败: ${error instanceof Error ? error.message : String(error)}`,
      {toolName},
    );
  }
}

function summarizeRecord(record: CapturedRecord): Record<string, unknown> {
  return {
    index: record.index,
    source: record.source,
    startedDateTime: record.startedDateTime,
    timeMs: record.timeMs,
    resourceType: record.resourceType,
    request: {
      method: record.request.method,
      url: record.request.url,
      bodySize: record.request.bodySize,
      headerCount: record.request.headers?.length ?? 0,
    },
    response: {
      status: record.response.status,
      statusText: record.response.statusText,
      mimeType: record.response.mimeType,
      contentSize: record.response.contentSize,
      headerCount: record.response.headers?.length ?? 0,
    },
  };
}

export const inspectNetworkCaptureTool = defineStatelessTool({
  name: 'inspect_network_capture',
  description:
    '离线检查保存的网络抓包（HAR 1.2 或 Fiddler .saz）：summary 摘要、api-surface 分组，或指定 record 的明细。不发起任何网络请求。',
  annotations: {
    category: ToolCategory.REVERSE_ENGINEERING,
    readOnlyHint: true,
  },
  schema: {
    file: zod.string().min(1).describe('抓包文件路径（.har / .saz）。'),
    format: zod
      .enum(['har', 'saz'])
      .describe(
        '抓包格式：har（HAR 1.2）或 saz（Fiddler Session Archive Zip）。',
      ),
    view: zod
      .enum(['summary', 'api-surface', 'record'])
      .optional()
      .describe(
        '视图：summary（默认摘要）、api-surface（API 分组）、record（单条明细）。',
      ),
    record: zod
      .number()
      .int()
      .min(0)
      .optional()
      .describe('view=record 时的记录下标（从 0 开始）。'),
    offset: zod
      .number()
      .int()
      .min(0)
      .optional()
      .describe('api-surface 分组偏移（默认 0）。'),
    limit: zod
      .number()
      .int()
      .min(1)
      .max(5000)
      .optional()
      .describe('api-surface 分组数量上限（默认 50）。'),
    includeQueryParameterNames: zod
      .boolean()
      .optional()
      .describe('api-surface 是否包含每个分组的 query 参数名（默认 false）。'),
    includeBodies: zod
      .boolean()
      .optional()
      .describe(
        'record 明细中是否包含请求/响应 body 预览（默认 false，最多 2000 字符）。',
      ),
    detail: detailSchema,
  },
  handler: async (request, response) => {
    const params = request.params;
    const buffer = await readCaptureFile(
      params.file,
      'inspect_network_capture',
    );
    const capture = parseCapture(
      buffer,
      params.format,
      {includeBodies: params.includeBodies ?? false},
      'inspect_network_capture',
    );
    const view = params.view ?? 'summary';
    const detail = params.detail ?? 'full';
    let data: unknown;
    if (view === 'summary') {
      data = summarizeCapture(capture);
    } else if (view === 'api-surface') {
      data = buildApiSurface(capture, {
        ...(params.offset !== undefined ? {offset: params.offset} : {}),
        ...(params.limit !== undefined ? {limit: params.limit} : {}),
        ...(params.includeQueryParameterNames !== undefined
          ? {includeQueryParameterNames: params.includeQueryParameterNames}
          : {}),
      });
    } else {
      if (params.record === undefined) {
        throw createToolError(
          ErrorCodes.VALIDATION,
          'view=record 时必须提供 record 下标。',
          {toolName: 'inspect_network_capture'},
        );
      }
      const record = capture.records.find(item => item.index === params.record);
      if (!record) {
        throw createToolError(
          ErrorCodes.VALIDATION,
          `找不到 record=${params.record}（共 ${capture.records.length} 条）。`,
          {toolName: 'inspect_network_capture'},
        );
      }
      data = detail === 'summary' ? summarizeRecord(record) : record;
    }
    response.setStructuredContent({
      success: true,
      message: `已解析 ${capture.format.toUpperCase()} 抓包：${capture.recordCount} 条记录（view=${view}）`,
      tooltype: 'inspect_network_capture',
      data,
    });
  },
});

export const compareStaticAndObservedEndpointsTool = defineStatelessTool({
  name: 'compare_static_and_observed_endpoints',
  description:
    '将静态 JS 中抽取的端点候选与 HAR/.saz 抓包派生的 API surface 对拍：输出 matched、staticOnly、observedOnly。',
  annotations: {
    category: ToolCategory.REVERSE_ENGINEERING,
    readOnlyHint: true,
  },
  schema: {
    file: zod.string().min(1).describe('抓包文件路径（HAR 1.2 或 .saz）。'),
    format: zod
      .enum(['har', 'saz'])
      .optional()
      .describe('抓包格式（默认 har）。'),
    staticEndpoints: zod
      .array(zod.string().min(1))
      .optional()
      .describe(
        '直接提供的静态端点候选列表；省略时由 paths/fromCollected 从脚本中抽取。',
      ),
    paths: pathsSchema,
    fromCollected: fromCollectedSchema,
    ...limitsSchema,
    detail: detailSchema,
  },
  handler: async (request, response, context) => {
    const params = request.params;
    const toolName = 'compare_static_and_observed_endpoints';
    const format = params.format ?? 'har';
    const buffer = await readCaptureFile(params.file, toolName);
    const capture = parseCapture(buffer, format, {}, toolName);

    let staticEndpoints: string[];
    let staticExtraction:
      | {
          truncated: boolean;
          truncatedFiles: string[];
          skipped: Array<{path: string; reason: string}>;
          incomplete: boolean;
          warnings: string[];
        }
      | undefined;

    if (params.staticEndpoints) {
      staticEndpoints = params.staticEndpoints;
    } else {
      const loaded = await resolveScriptSources(params, context, toolName);
      const analysis = analyzeBundle(loaded);
      staticEndpoints = analysis.files.flatMap(file =>
        file.endpoints.map(endpoint => endpoint.value),
      );
      const truncatedFiles = analysis.files
        .filter(file => file.extraction.truncatedEndpoints)
        .map(file => file.file);
      const skipped = analysis.skipped;
      const truncated = analysis.truncated || truncatedFiles.length > 0;
      const incomplete = truncated || skipped.length > 0;
      const warnings: string[] = [];
      if (loaded.truncated) {
        warnings.push(
          '脚本加载达到上限被截断，静态端点候选可能不完整，observedOnly 可能包含误报',
        );
      }
      if (truncatedFiles.length > 0) {
        warnings.push(
          `${truncatedFiles.length} 个脚本文件的端点抽取达到上限被截断，observedOnly 可能包含误报`,
        );
      }
      if (skipped.length > 0) {
        warnings.push(
          `跳过了 ${skipped.length} 个脚本源，静态端点候选可能不完整，observedOnly 可能包含误报`,
        );
      }
      staticExtraction = {
        truncated,
        truncatedFiles,
        skipped,
        incomplete,
        warnings,
      };
    }

    const surface = buildApiSurface(capture, {
      offset: 0,
      limit: 100000,
      includeQueryParameterNames: false,
    });
    const comparison = compareStaticAndObserved(
      staticEndpoints,
      surface.groups,
    );
    const detail = params.detail ?? 'full';
    const data =
      detail === 'summary'
        ? {
            summary: comparison.summary,
            matched: comparison.matched.slice(0, 50),
            staticOnly: comparison.staticOnly.slice(0, 50),
            observedOnly: comparison.observedOnly.slice(0, 50),
            ...(staticExtraction ? {staticExtraction} : {}),
          }
        : {
            ...comparison,
            ...(staticExtraction ? {staticExtraction} : {}),
          };

    const incompleteNote = staticExtraction?.incomplete
      ? '（静态脚本抽取不完整，observedOnly 可能包含误报）'
      : '';
    response.setStructuredContent({
      success: true,
      message: `端点点对拍完成：匹配 ${comparison.summary.matchedCount} 项，仅静态 ${comparison.summary.staticOnlyCount} 项，仅抓包 ${comparison.summary.observedOnlyCount} 组${incompleteNote}`,
      tooltype: 'compare_static_and_observed_endpoints',
      data,
    });
  },
});

export const manifest = {
  name: 'capture_inspect',
  description:
    'Offline network capture inspection and endpoint comparison tools.',
  profile: 'full',
  tools: [
    {
      modulePath: './capture_inspect.js',
      handlerName: 'inspectNetworkCaptureTool',
    },
    {
      modulePath: './capture_inspect.js',
      handlerName: 'compareStaticAndObservedEndpointsTool',
    },
  ],
} satisfies DomainManifest;
