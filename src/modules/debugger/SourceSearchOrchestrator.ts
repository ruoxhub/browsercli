/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * SourceSearchOrchestrator — 单脚本/多脚本源码搜索与 sourcePath 批处理（L1）。
 */

import path from 'node:path';

import {createToolError, ErrorCodes, ToolError} from '../../utils/errors.js';

import type {DebuggerManager} from './DebuggerManager.js';
import {
  executeMultiScriptSearch,
  filterAndDedupeSourceMatches,
  findOccurrenceInScript,
  InvalidSearchRegexError,
  trimMatchesToSizeBudget,
} from './SourceSearchService.js';

export interface SearchOrchestratorResult {
  message: string;
  data: Record<string, unknown>;
}

export async function searchSingleScript(
  debuggerContext: DebuggerManager,
  params: {
    scriptId: string;
    query: string;
    occurrence: number;
    contextChars: number;
    caseSensitive: boolean;
    isRegex: boolean;
    filePath?: string;
  },
): Promise<SearchOrchestratorResult> {
  const {
    scriptId,
    query,
    occurrence,
    contextChars,
    caseSensitive,
    isRegex,
    filePath,
  } = params;

  const scriptSource = await debuggerContext.getScriptSource(scriptId);
  if (!scriptSource) {
    throw createToolError(
      ErrorCodes.NOT_FOUND,
      `未找到脚本 ${scriptId} 的源码。`,
      {toolName: 'search_in_sources', scriptId},
    );
  }

  let matchResult;
  try {
    matchResult = findOccurrenceInScript(scriptSource, {
      query,
      occurrence,
      contextChars,
      caseSensitive,
      isRegex,
    });
  } catch (searchError) {
    if (searchError instanceof InvalidSearchRegexError) {
      throw createToolError(ErrorCodes.VALIDATION, searchError.message, {
        toolName: 'search_in_sources',
        scriptId,
        query,
      });
    }
    throw searchError;
  }

  if (!matchResult) {
    throw createToolError(
      ErrorCodes.NOT_FOUND,
      `"${query}" 未在脚本 ${scriptId} 中找到${occurrence > 1 ? ` (第 ${occurrence} 个匹配)` : ''}。`,
      {toolName: 'search_in_sources', scriptId, query, occurrence},
    );
  }

  const script = debuggerContext.getScriptById(scriptId);
  const url = script?.url || '(内联)';
  let sourcePath: string | null = null;
  try {
    const savePath = filePath
      ? path.join(path.resolve(filePath), `${scriptId}.js`)
      : undefined;
    sourcePath = await debuggerContext.getScriptSourcePath(scriptId, savePath);
  } catch {
    sourcePath = null;
  }

  const {
    lineNumber,
    columnNumber,
    charOffset,
    context: contextData,
  } = matchResult;

  return {
    message: `在脚本 ${scriptId} 中找到 "${query}"`,
    data: {
      scriptId,
      url,
      query,
      occurrence,
      lineNumber,
      columnNumber,
      charOffset,
      sourcePath,
      context: contextData,
      matches: [
        {
          scriptId,
          lineNumber,
          columnNumber,
          charOffset,
          sourcePath,
          context: contextData,
        },
      ],
      totalMatches: 1,
      displayedMatches: 1,
      setBreakpointCommand: `set_breakpoint(scriptId: "${scriptId}", lineNumber: ${lineNumber}, columnNumber: ${columnNumber})`,
    },
  };
}

export async function searchAcrossScripts(params: {
  query: string;
  caseSensitive: boolean;
  isRegex: boolean;
  maxResults: number;
  excludeMinified: boolean;
  urlFilter?: string;
  source: 'live' | 'cache' | 'auto';
  filePath?: string;
  getDebugger: () => Promise<DebuggerManager>;
}): Promise<SearchOrchestratorResult> {
  const {
    query,
    caseSensitive,
    isRegex,
    maxResults,
    excludeMinified,
    urlFilter,
    source,
    filePath,
    getDebugger,
  } = params;

  const searchWithCdp = async () => {
    const debuggerContext = await getDebugger();
    const result = await debuggerContext.searchInScripts(query, {
      caseSensitive,
      isRegex,
    });
    return result.matches;
  };

  const searchWithCache = async () => {
    const {CodeCache} = await import('../collector/CodeCache.js');
    const cache = new CodeCache();
    return cache.searchInCache(query, {caseSensitive, isRegex, urlFilter});
  };

  try {
    const {matches: rawMatches, searchSource} = await executeMultiScriptSearch(
      source,
      {live: searchWithCdp, cache: searchWithCache},
    );

    if (rawMatches.length === 0) {
      return {
        message: `未找到匹配 "${query}"。`,
        data: {
          query,
          matches: [],
          totalMatches: 0,
          filtered: false,
          searchSource,
        },
      };
    }

    const {
      matches: filteredMatches,
      skippedMinified,
      hadHttpMatches,
    } = filterAndDedupeSourceMatches(rawMatches, {
      urlFilter,
      excludeMinified,
    });

    if (!hadHttpMatches) {
      return {
        message: `未找到匹配 "${query}"。`,
        data: {
          query,
          matches: [],
          totalMatches: 0,
          filtered: false,
          searchSource,
        },
      };
    }

    if (filteredMatches.length === 0) {
      return {
        message: `未找到匹配 "${query}"。`,
        data: {
          query,
          matches: [],
          totalMatches: 0,
          skippedMinified,
          hint:
            skippedMinified > 0
              ? '设置 excludeMinified=false 以包含压缩文件中的匹配'
              : null,
        },
      };
    }

    const displayMatches = filteredMatches.slice(0, maxResults);
    const totalMatches = filteredMatches.length;

    let debuggerContextForPaths: DebuggerManager | null = null;
    try {
      debuggerContextForPaths = await getDebugger();
    } catch {
      debuggerContextForPaths = null;
    }

    const uniqueScriptIds = [...new Set(displayMatches.map(m => m.scriptId))];
    const sourcePathMap = new Map<string, string | null>();
    if (debuggerContextForPaths) {
      const savePathFor = (id: string) =>
        filePath ? path.join(path.resolve(filePath), `${id}.js`) : undefined;
      await Promise.all(
        uniqueScriptIds.map(async id => {
          try {
            sourcePathMap.set(
              id,
              await debuggerContextForPaths!.getScriptSourcePath(
                id,
                savePathFor(id),
              ),
            );
          } catch {
            sourcePathMap.set(id, null);
          }
        }),
      );
    }

    const matchData = displayMatches.map(match => ({
      scriptId: match.scriptId,
      lineNumber: match.lineNumber + 1,
      sourcePath: sourcePathMap.get(match.scriptId) ?? null,
    }));

    const DEFAULT_HINT =
      '直接读取 sourcePath 查看完整源码，或用 get_script_source(scriptId, startLine, endLine) 查看指定区间。';
    const message = `找到 ${totalMatches} 个匹配 "${query}"${totalMatches > maxResults ? ` (显示前 ${maxResults})` : ''}`;

    const buildPayload = (matches: typeof matchData) => ({
      success: true as const,
      message,
      tooltype: 'search_in_sources',
      data: {
        query,
        matches,
        totalMatches,
        displayedMatches: matches.length,
        skippedMinified,
        maxResults,
        hint: DEFAULT_HINT,
      },
    });

    const {matches: safeMatches, truncatedBySize} = trimMatchesToSizeBudget(
      matchData,
      buildPayload,
    );

    const hint = truncatedBySize
      ? `${DEFAULT_HINT} 响应体积过大，已自动收窄显示数量（${safeMatches.length}/${matchData.length}）。使用 maxResults 或 urlFilter 收窄查询。`
      : DEFAULT_HINT;

    return {
      message,
      data: {
        query,
        matches: safeMatches,
        totalMatches,
        displayedMatches: safeMatches.length,
        skippedMinified,
        maxResults,
        truncatedBySize,
        hint,
      },
    };
  } catch (error) {
    if (error instanceof ToolError) throw error;
    throw createToolError(
      ErrorCodes.RUNTIME,
      `搜索失败: ${error instanceof Error ? error.message : String(error)}`,
      {toolName: 'search_in_sources', query},
    );
  }
}
