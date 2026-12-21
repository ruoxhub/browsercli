/**
 * @license
 * Copyright 2026 Browser-CLI
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  analyzeBundle,
  exportScripts,
  traceModuleImports,
  traceSourceLocation,
} from '../modules/webStatic/operations.js';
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

export const exportScriptsTool = defineStatelessTool({
  name: 'export_scripts',
  description:
    '导出本地或 collect_code 快照中的脚本到目录，并写入含 SHA-256/字节数的 manifest（默认 artifacts/outputs 下新目录）。',
  annotations: {
    category: ToolCategory.REVERSE_ENGINEERING,
    readOnlyHint: false,
  },
  schema: {
    paths: pathsSchema,
    fromCollected: fromCollectedSchema,
    outputDir: zod
      .string()
      .min(1)
      .optional()
      .describe(
        '导出目录（相对当前工作目录）；缺省为 artifacts/outputs/scripts-<时间戳>。',
      ),
    detail: detailSchema,
    ...limitsSchema,
  },
  handler: async (request, response, context) => {
    const loaded = await resolveScriptSources(
      request.params,
      context,
      'export_scripts',
    );
    const result = await exportScripts(loaded, {
      ...(request.params.outputDir !== undefined
        ? {outputDir: request.params.outputDir}
        : {}),
    });
    const detail = request.params.detail ?? 'full';
    const data =
      detail === 'summary'
        ? {
            outputDir: result.outputDir,
            manifestPath: result.manifestPath,
            count: result.scripts.length,
            totalBytes: result.totalBytes,
            truncated: result.truncated,
            skippedCount: result.skipped.length,
            scripts: result.scripts.slice(0, 20),
          }
        : result;
    response.setStructuredContent({
      success: true,
      message: `已导出 ${result.scripts.length} 个脚本到 ${result.outputDir}`,
      tooltype: 'export_scripts',
      data,
    });
  },
});

export const analyzeBundleTool = defineStatelessTool({
  name: 'analyze_bundle',
  description:
    '对本地或 collect_code 快照中的脚本执行零依赖词法扫描：提取 ES import/re-export 边、sourceMappingURL、路由/端点候选与常见库指纹（不做 AST 求值，标注提取置信度）。',
  annotations: {
    category: ToolCategory.REVERSE_ENGINEERING,
    readOnlyHint: true,
  },
  schema: {
    paths: pathsSchema,
    fromCollected: fromCollectedSchema,
    detail: detailSchema,
    maxEndpoints: zod.number().int().min(1).max(5000).optional(),
    ...limitsSchema,
  },
  handler: async (request, response, context) => {
    const loaded = await resolveScriptSources(
      request.params,
      context,
      'analyze_bundle',
    );
    const result = analyzeBundle(loaded, {
      ...(request.params.maxEndpoints !== undefined
        ? {maxEndpoints: request.params.maxEndpoints}
        : {}),
    });
    const detail = request.params.detail ?? 'full';
    const data =
      detail === 'summary'
        ? {
            summary: {
              ...result.summary,
              endpoints: result.summary.endpoints.slice(0, 100),
            },
            skippedCount: result.skipped.length,
            truncated: result.truncated,
            extraction: {
              method: 'lexical-regex',
              confidence: 'medium',
              notes: ['基于词法/正则扫描，不做 AST 求值。'],
            },
          }
        : {
            ...result,
            extraction: {
              method: 'lexical-regex',
              confidence: 'medium',
              notes: ['基于词法/正则扫描，不做 AST 求值。'],
            },
          };
    response.setStructuredContent({
      success: true,
      message: `已分析 ${result.summary.fileCount} 个脚本，发现 ${result.summary.importCount} 条导入、${result.summary.endpoints.length} 个端点候选、${result.summary.fingerprints.length} 个库指纹`,
      tooltype: 'analyze_bundle',
      data,
    });
  },
});

export const traceModuleImportsTool = defineStatelessTool({
  name: 'trace_module_imports',
  description:
    '追踪单脚本的 ES import / re-export 关系：解析本地相对导入并校验存在性，可用 export_scripts 的 manifest 校验 SHA-256 并保留浏览器 URL 身份。',
  annotations: {
    category: ToolCategory.REVERSE_ENGINEERING,
    readOnlyHint: true,
  },
  schema: {
    file: zod.string().min(1).describe('脚本文件路径。'),
    manifestPath: zod
      .string()
      .optional()
      .describe(
        '可选：export_scripts 生成的 manifest.json 路径，用于身份校验与 URL 关联。',
      ),
    url: zod
      .string()
      .optional()
      .describe('可选：脚本的浏览器 URL 身份（配合 manifest 匹配条目）。'),
    depth: zod
      .number()
      .int()
      .min(1)
      .max(5)
      .optional()
      .describe('相对导入递归深度，默认 1（仅直接导入）。'),
    detail: detailSchema,
  },
  handler: async (request, response) => {
    let result;
    try {
      result = await traceModuleImports(request.params.file, {
        ...(request.params.manifestPath
          ? {manifestPath: request.params.manifestPath}
          : {}),
        ...(request.params.url ? {url: request.params.url} : {}),
        ...(request.params.depth !== undefined
          ? {depth: request.params.depth}
          : {}),
      });
    } catch (error) {
      throw createToolError(
        ErrorCodes.RUNTIME,
        `模块导入追踪失败: ${error instanceof Error ? error.message : String(error)}`,
        {toolName: 'trace_module_imports'},
      );
    }
    const importCount = result.nodes.reduce(
      (sum, node) => sum + node.imports.length,
      0,
    );
    const detail = request.params.detail ?? 'full';
    const data =
      detail === 'summary'
        ? {
            root: result.root,
            depth: result.depth,
            nodeCount: result.nodes.length,
            importCount,
            unresolvedCount: result.unresolvedImports.length,
            truncated: result.truncated,
            nodes: result.nodes.map(node => ({
              path: node.path,
              sha256: node.sha256,
              bytes: node.bytes,
              importCount: node.imports.length,
              manifestVerification: node.manifestVerification,
            })),
          }
        : result;
    response.setStructuredContent({
      success: true,
      message: `已追踪 ${result.nodes.length} 个模块，${importCount} 条导入`,
      tooltype: 'trace_module_imports',
      data,
    });
  },
});

export const traceSourceLocationTool = defineStatelessTool({
  name: 'trace_source_location',
  description:
    '用显式本地 .map 文件把脚本位置映射回原始源码位置（校验 SHA-256/字节身份，内联 sourcesContent，不联网抓取）。',
  annotations: {
    category: ToolCategory.REVERSE_ENGINEERING,
    readOnlyHint: true,
  },
  schema: {
    file: zod.string().min(1).describe('生成的脚本文件路径。'),
    sourceMap: zod
      .string()
      .min(1)
      .describe('本地 .map 文件路径（不会自动抓取 sourceMappingURL）。'),
    line: zod.number().int().min(1).describe('生成位置行号（1 起始）。'),
    column: zod.number().int().min(0).describe('生成位置列号（0 起始）。'),
    manifestPath: zod
      .string()
      .optional()
      .describe(
        '可选：export_scripts 生成的 manifest 路径，用于校验脚本 SHA-256/字节数。',
      ),
    url: zod
      .string()
      .optional()
      .describe('可选：配合 manifest 匹配的脚本 URL。'),
    detail: detailSchema,
  },
  handler: async (request, response) => {
    let result;
    try {
      result = await traceSourceLocation({
        file: request.params.file,
        sourceMap: request.params.sourceMap,
        line: request.params.line,
        column: request.params.column,
        ...(request.params.manifestPath
          ? {manifestPath: request.params.manifestPath}
          : {}),
        ...(request.params.url ? {url: request.params.url} : {}),
      });
    } catch (error) {
      throw createToolError(
        ErrorCodes.RUNTIME,
        `SourceMap 位置映射失败: ${error instanceof Error ? error.message : String(error)}`,
        {toolName: 'trace_source_location'},
      );
    }
    const detail = request.params.detail ?? 'full';
    const data =
      detail === 'summary'
        ? {
            ...result,
            inlineSource:
              typeof result.inlineSource === 'string'
                ? result.inlineSource.slice(0, 500)
                : result.inlineSource,
            inlineSourceTruncated: typeof result.inlineSource === 'string',
          }
        : result;
    response.setStructuredContent({
      success: true,
      message: result.message,
      tooltype: 'trace_source_location',
      data,
    });
  },
});

export const manifest = {
  name: 'web_static',
  description:
    'Static script/bundle analysis and SourceMap traceability tools.',
  profile: 'full',
  tools: [
    {
      modulePath: './web_static.js',
      handlerName: 'exportScriptsTool',
    },
    {
      modulePath: './web_static.js',
      handlerName: 'analyzeBundleTool',
    },
    {
      modulePath: './web_static.js',
      handlerName: 'traceModuleImportsTool',
    },
    {
      modulePath: './web_static.js',
      handlerName: 'traceSourceLocationTool',
    },
  ],
} satisfies DomainManifest;
