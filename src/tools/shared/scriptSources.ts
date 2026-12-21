/**
 * @license
 * Copyright 2026 Browser-CLI
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  loadLocalScriptSources,
  sourcesFromCollectedFiles,
  type LoadScriptsOptions,
  type LoadScriptsResult,
} from '../../modules/webStatic/scriptSources.js';
import {zod} from '../../third_party/index.js';
import {createToolError, ErrorCodes} from '../../utils/errors.js';
import type {Context} from '../ToolDefinition.js';

export const detailSchema = zod
  .enum(['summary', 'full'])
  .optional()
  .describe('输出详细程度：summary 返回摘要，full 返回完整结果（默认 full）。');

export const pathsSchema = zod
  .array(zod.string().min(1))
  .optional()
  .describe('本地脚本文件或目录路径列表；目录会递归收集脚本文件。');

export const fromCollectedSchema = zod
  .boolean()
  .optional()
  .describe('为 true 时引用最近一次 collect_code 收集的脚本快照。');

export const limitsSchema = {
  maxFiles: zod.number().int().min(1).max(2000).optional(),
  maxFileBytes: zod.number().int().min(1).optional(),
  maxTotalBytes: zod.number().int().min(1).optional(),
};

export interface ResolveScriptSourcesParams {
  paths?: string[];
  fromCollected?: boolean;
  maxFiles?: number;
  maxFileBytes?: number;
  maxTotalBytes?: number;
}

export async function resolveScriptSources(
  params: ResolveScriptSourcesParams,
  context: Context,
  toolName: string,
): Promise<LoadScriptsResult> {
  const hasPaths = (params.paths?.length ?? 0) > 0;
  if (!hasPaths && !params.fromCollected) {
    throw createToolError(
      ErrorCodes.VALIDATION,
      '必须提供 paths 或设置 fromCollected=true。',
      {toolName},
    );
  }
  const limits: LoadScriptsOptions = {
    ...(params.maxFiles !== undefined ? {maxFiles: params.maxFiles} : {}),
    ...(params.maxFileBytes !== undefined
      ? {maxFileBytes: params.maxFileBytes}
      : {}),
    ...(params.maxTotalBytes !== undefined
      ? {maxTotalBytes: params.maxTotalBytes}
      : {}),
  };

  const local = hasPaths
    ? await loadLocalScriptSources(params.paths as string[], limits)
    : {sources: [], skipped: [], truncated: false, totalBytes: 0};

  if (!params.fromCollected) return local;

  const collector = context.getCodeCollector?.();
  if (!collector) {
    throw createToolError(
      ErrorCodes.RUNTIME,
      '当前会话没有可用的 CodeCollector，无法引用 collect_code 快照。',
      {toolName},
    );
  }
  const collected = collector.getFilesByPattern(
    '.*',
    params.maxFiles ?? 200,
    params.maxTotalBytes ?? 50 * 1024 * 1024,
  );
  const fromSnapshot = sourcesFromCollectedFiles(
    collected.files.map(file => ({
      url: file.url,
      content: file.content,
      size: file.size,
    })),
    limits,
  );

  return {
    sources: [...local.sources, ...fromSnapshot.sources],
    skipped: [...local.skipped, ...fromSnapshot.skipped],
    truncated: local.truncated || fromSnapshot.truncated,
    totalBytes: local.totalBytes + fromSnapshot.totalBytes,
  };
}
