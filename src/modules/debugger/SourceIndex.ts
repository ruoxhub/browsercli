/**
 * @license
 * Copyright 2026 Browser-CLI
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * SourceIndex — 只读源码检索与文本锚点定位深模块（L1）。
 *
 * 坐标系不变量：
 * - 所有底层数据源（LiveScriptPort / CachedScriptPort）统一返回 0-based lineNumber；
 * - 对外搜索结果（SourceSearchResult）的 lineNumber 恒为 1-based、columnNumber 恒为 0-based；
 * - resolveTextAnchor 同时提供 0-based cdpLine（供 BreakpointManager 直接下发 CDP）
 *   与 1-based lineNumber（供对外汇报），彻底消除各调用点散落的 +1/-1 换算。
 */

import path from 'node:path';

import {createToolError, ErrorCodes, ToolError} from '../../utils/errors.js';
import {safeStringify} from '../../utils/safeJson.js';

export type SearchSourceMode = 'live' | 'cache' | 'auto';

export interface LiveScriptMatch {
  scriptId: string;
  url?: string;
  /** 0-based line number */
  lineNumber: number;
  /** 0-based column number (optional; computed from source when omitted) */
  column?: number;
  lineContent: string;
}

export interface LiveScriptPort {
  isEnabled?(): boolean;
  searchInScripts(
    query: string,
    options?: {caseSensitive?: boolean; isRegex?: boolean},
  ): Promise<{matches: LiveScriptMatch[]}>;
  getScriptById(scriptId: string): {scriptId: string; url?: string} | undefined;
  getScriptSource(scriptId: string): Promise<string>;
  getScriptSourcePath(
    scriptId: string,
    filePath?: string,
  ): Promise<string | null>;
}

export interface CachedScriptPort {
  searchCache(
    query: string,
    options?: {caseSensitive?: boolean; isRegex?: boolean; urlFilter?: string},
  ): Promise<LiveScriptMatch[]>;
}

export interface SourceIndexPorts {
  getLive?: () => Promise<LiveScriptPort>;
  cache?: CachedScriptPort;
}

export interface SearchMatchContext {
  prefix: string;
  match: string;
  suffix: string;
  fullContext: string;
}

export interface SourceSearchQuery {
  query: string;
  scriptId?: string;
  occurrence?: number;
  contextChars?: number;
  caseSensitive?: boolean;
  isRegex?: boolean;
  maxResults?: number;
  excludeMinified?: boolean;
  urlFilter?: string;
  source?: SearchSourceMode;
  filePath?: string;
  maxResponseBytes?: number;
}

export interface SourceSearchResult {
  message: string;
  data: Record<string, unknown>;
}

export type TextAnchorQuery =
  | {
      kind: 'text';
      text: string;
      urlFilter?: string;
      occurrence: number;
      toolName: string;
    }
  | {
      kind: 'patterns';
      target: string;
      patterns: readonly string[];
      urlFilter?: string;
      maxLineLength?: number;
      toolName: string;
    };

export interface ResolvedTextAnchor {
  scriptId: string;
  url: string;
  /** 0-based line number for CDP setBreakpointByUrl */
  cdpLine: number;
  /** 1-based line number for external CLI contract */
  lineNumber: number;
  /** 0-based column number */
  columnNumber: number;
  contextPreview: string | null;
  matchedPattern?: string;
}

const DEFAULT_MINIFIED_SEARCH_THRESHOLD = 10_000;
const DEFAULT_MAX_RESPONSE_BYTES = 200 * 1024;

function assertValidRegex(
  query: string,
  caseSensitive: boolean,
  context: Record<string, unknown>,
): RegExp {
  try {
    return new RegExp(query, caseSensitive ? 'g' : 'gi');
  } catch (regexError) {
    const causeMessage =
      regexError instanceof Error ? regexError.message : String(regexError);
    throw createToolError(
      ErrorCodes.VALIDATION,
      `无效的正则表达式: ${causeMessage}`,
      context,
    );
  }
}

function filterByUrl<T>(
  items: readonly T[],
  urlFilter: string | undefined,
  getUrl: (item: T) => string | undefined,
): T[] {
  if (!urlFilter) return [...items];
  const lower = urlFilter.toLowerCase();
  return items.filter(item => {
    const url = getUrl(item);
    return typeof url === 'string' && url.toLowerCase().includes(lower);
  });
}

function findOccurrenceInScript(
  scriptSource: string,
  options: {
    query: string;
    occurrence: number;
    contextChars: number;
    caseSensitive: boolean;
    isRegex: boolean;
    scriptId: string;
  },
): {
  lineNumber: number;
  columnNumber: number;
  charOffset: number;
  context: SearchMatchContext;
} | null {
  const {query, occurrence, contextChars, caseSensitive, isRegex, scriptId} =
    options;

  let position = -1;
  let matchLength = query.length;

  if (isRegex) {
    const regex = assertValidRegex(query, caseSensitive, {
      toolName: 'search_in_sources',
      scriptId,
      query,
    });
    let currentOccurrence = 0;
    let execMatch: RegExpExecArray | null;
    while ((execMatch = regex.exec(scriptSource)) !== null) {
      currentOccurrence++;
      if (currentOccurrence === occurrence) {
        position = execMatch.index;
        matchLength = execMatch[0].length;
        break;
      }
      if (execMatch[0].length === 0) {
        regex.lastIndex++;
      }
    }
  } else {
    const searchSource = caseSensitive
      ? scriptSource
      : scriptSource.toLowerCase();
    const searchQuery = caseSensitive ? query : query.toLowerCase();
    let currentOccurrence = 0;
    let searchStart = 0;
    while (currentOccurrence < occurrence) {
      position = searchSource.indexOf(searchQuery, searchStart);
      if (position === -1) break;
      currentOccurrence++;
      searchStart = position + 1;
    }
  }

  if (position === -1) {
    return null;
  }

  let zeroBasedLine = 0;
  let columnNumber = position;
  for (let i = 0; i < position; i++) {
    if (scriptSource[i] === '\n') {
      zeroBasedLine++;
      columnNumber = position - i - 1;
    }
  }

  const contextStart = Math.max(0, position - contextChars);
  const contextEnd = Math.min(
    scriptSource.length,
    position + matchLength + contextChars,
  );
  const beforeContext = scriptSource.substring(contextStart, position);
  const matchText = scriptSource.substring(position, position + matchLength);
  const afterContext = scriptSource.substring(
    position + matchLength,
    contextEnd,
  );
  const prefix = contextStart > 0 ? '...' : '';
  const suffix = contextEnd < scriptSource.length ? '...' : '';

  return {
    lineNumber: zeroBasedLine + 1,
    columnNumber,
    charOffset: position,
    context: {
      prefix,
      match: matchText,
      suffix,
      fullContext: `${prefix}${beforeContext}【${matchText}】${afterContext}${suffix}`,
    },
  };
}

function buildContextPreview(
  lineContent: string,
  columnNumber: number,
  matchLength: number,
): string {
  const contextStart = Math.max(0, columnNumber - 50);
  const contextEnd = Math.min(
    lineContent.length,
    columnNumber + matchLength + 50,
  );
  const preview = lineContent.substring(contextStart, contextEnd);
  const prefix = contextStart > 0 ? '...' : '';
  const suffix = contextEnd < lineContent.length ? '...' : '';
  return `${prefix}${preview}${suffix}`;
}

function trimMatchesToSizeBudget<T>(
  matches: readonly T[],
  buildPayload: (subset: T[]) => unknown,
  maxBytes: number,
): {matches: T[]; truncatedBySize: boolean} {
  let safeMatches = [...matches];
  let truncatedBySize = false;
  while (
    safeMatches.length > 1 &&
    safeStringify(buildPayload(safeMatches)).length > maxBytes
  ) {
    safeMatches = safeMatches.slice(0, Math.ceil(safeMatches.length / 2));
    truncatedBySize = true;
  }
  return {matches: safeMatches, truncatedBySize};
}

export class SourceIndex {
  constructor(private readonly ports: SourceIndexPorts) {}

  async search(query: SourceSearchQuery): Promise<SourceSearchResult> {
    if (query.scriptId !== undefined) {
      return await this.searchSingleScript(
        query as SourceSearchQuery & {scriptId: string},
      );
    }
    return await this.searchAcrossScripts(query);
  }

  async resolveTextAnchor(query: TextAnchorQuery): Promise<ResolvedTextAnchor> {
    const live = await this.requireLive(query.toolName);

    if (query.kind === 'patterns') {
      return await this.resolvePatternAnchor(live, query);
    }
    return await this.resolveExactTextAnchor(live, query);
  }

  private async requireLive(toolName: string): Promise<LiveScriptPort> {
    if (!this.ports.getLive) {
      throw createToolError(
        ErrorCodes.PREREQUISITE,
        '调试器未启用，请先选择页面。',
        {toolName},
      );
    }
    return await this.ports.getLive();
  }

  private async searchSingleScript(
    params: SourceSearchQuery & {scriptId: string},
  ): Promise<SourceSearchResult> {
    const {
      scriptId,
      query,
      occurrence = 1,
      contextChars = 100,
      caseSensitive = false,
      isRegex = false,
      filePath,
    } = params;

    try {
      const live = await this.requireLive('search_in_sources');
      const scriptSource = await live.getScriptSource(scriptId);
      if (!scriptSource) {
        throw createToolError(
          ErrorCodes.NOT_FOUND,
          `未找到脚本 ${scriptId} 的源码。`,
          {toolName: 'search_in_sources', scriptId},
        );
      }

      const matchResult = findOccurrenceInScript(scriptSource, {
        query,
        occurrence,
        contextChars,
        caseSensitive,
        isRegex,
        scriptId,
      });

      if (!matchResult) {
        throw createToolError(
          ErrorCodes.NOT_FOUND,
          `"${query}" 未在脚本 ${scriptId} 中找到${occurrence > 1 ? ` (第 ${occurrence} 个匹配)` : ''}。`,
          {toolName: 'search_in_sources', scriptId, query, occurrence},
        );
      }

      const script = live.getScriptById(scriptId);
      const url = script?.url || '(内联)';
      let sourcePath: string | null = null;
      try {
        const savePath = filePath
          ? path.join(path.resolve(filePath), `${scriptId}.js`)
          : undefined;
        sourcePath = await live.getScriptSourcePath(scriptId, savePath);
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
    } catch (error) {
      if (error instanceof ToolError) throw error;
      throw createToolError(
        ErrorCodes.RUNTIME,
        `搜索失败: ${error instanceof Error ? error.message : String(error)}`,
        {toolName: 'search_in_sources', scriptId, query},
      );
    }
  }

  private async searchAcrossScripts(
    params: SourceSearchQuery,
  ): Promise<SourceSearchResult> {
    const {
      query,
      caseSensitive = false,
      isRegex = false,
      maxResults = 30,
      excludeMinified = false,
      urlFilter,
      source = 'auto',
      filePath,
      maxResponseBytes = DEFAULT_MAX_RESPONSE_BYTES,
    } = params;

    if (isRegex) {
      assertValidRegex(query, caseSensitive, {
        toolName: 'search_in_sources',
        query,
      });
    }

    const runLive = async (): Promise<{
      live: LiveScriptPort;
      matches: LiveScriptMatch[];
    }> => {
      const live = await this.requireLive('search_in_sources');
      const result = await live.searchInScripts(query, {
        caseSensitive,
        isRegex,
      });
      return {live, matches: result.matches};
    };

    const runCache = async (): Promise<LiveScriptMatch[]> => {
      if (!this.ports.cache) return [];
      return await this.ports.cache.searchCache(query, {
        caseSensitive,
        isRegex,
        urlFilter,
      });
    };

    try {
      let rawMatches: LiveScriptMatch[];
      let searchSource: string;
      let liveForPaths: LiveScriptPort | null = null;

      if (source === 'cache') {
        rawMatches = await runCache();
        searchSource = 'cache';
      } else if (source === 'live') {
        const res = await runLive();
        liveForPaths = res.live;
        rawMatches = res.matches;
        searchSource = 'live';
      } else {
        try {
          const res = await runLive();
          liveForPaths = res.live;
          rawMatches = res.matches;
          searchSource = 'live';
        } catch {
          rawMatches = await runCache();
          searchSource = 'cache (fallback)';
        }
      }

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

      // 只保留 http(s) 协议的目标站点脚本，排除扩展脚本等。
      const httpMatches = rawMatches.filter(
        m => !!m.url && m.url.startsWith('http'),
      );
      if (httpMatches.length === 0) {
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

      let filtered = filterByUrl(httpMatches, urlFilter, m => m.url);

      let skippedMinified = 0;
      if (excludeMinified) {
        const beforeCount = filtered.length;
        filtered = filtered.filter(
          m => m.lineContent.length <= DEFAULT_MINIFIED_SEARCH_THRESHOLD,
        );
        skippedMinified = beforeCount - filtered.length;
      }

      // 按 (scriptId, 0-based lineNumber) 去重。
      const seenPositions = new Set<string>();
      const deduped = filtered.filter(m => {
        const key = `${m.scriptId}:${m.lineNumber}`;
        if (seenPositions.has(key)) return false;
        seenPositions.add(key);
        return true;
      });

      if (deduped.length === 0) {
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

      const displayMatches = deduped.slice(0, maxResults);
      const totalMatches = deduped.length;

      const sourcePathMap = new Map<string, string | null>();
      if (liveForPaths) {
        const uniqueScriptIds = [
          ...new Set(displayMatches.map(m => m.scriptId)),
        ];
        const savePathFor = (id: string) =>
          filePath ? path.join(path.resolve(filePath), `${id}.js`) : undefined;
        await Promise.all(
          uniqueScriptIds.map(async id => {
            try {
              sourcePathMap.set(
                id,
                await liveForPaths!.getScriptSourcePath(id, savePathFor(id)),
              );
            } catch {
              sourcePathMap.set(id, null);
            }
          }),
        );
      }

      const matchData = displayMatches.map(match => ({
        scriptId: match.scriptId,
        // 统一在对外输出口把 0-based 行号转换为 1-based。
        lineNumber: match.lineNumber + 1,
        sourcePath: sourcePathMap.get(match.scriptId) ?? null,
      }));

      const DEFAULT_HINT =
        '直接读取 sourcePath 查看完整源码，或用 get_script_source(scriptId, startLine, endLine) 查看指定区间。';
      const message = `找到 ${totalMatches} 个匹配 "${query}"${totalMatches > maxResults ? ` (显示前 ${maxResults})` : ''}`;

      const buildDataPayload = (matches: typeof matchData) => ({
        query,
        matches,
        totalMatches,
        displayedMatches: matches.length,
        skippedMinified,
        maxResults,
        hint: DEFAULT_HINT,
      });

      const {matches: safeMatches, truncatedBySize} = trimMatchesToSizeBudget(
        matchData,
        buildDataPayload,
        maxResponseBytes,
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

  private async resolvePatternAnchor(
    live: LiveScriptPort,
    query: Extract<TextAnchorQuery, {kind: 'patterns'}>,
  ): Promise<ResolvedTextAnchor> {
    const {
      target,
      patterns,
      urlFilter,
      maxLineLength = 100_000,
      toolName,
    } = query;

    let found: {pattern: string; match: LiveScriptMatch} | null = null;
    for (const pattern of patterns) {
      const result = await live.searchInScripts(pattern, {
        caseSensitive: true,
        isRegex: false,
      });
      const matches = filterByUrl(result.matches, urlFilter, m => m.url).filter(
        m => m.lineContent.length < maxLineLength,
      );
      if (matches.length > 0) {
        found = {pattern, match: matches[0]!};
        break;
      }
    }

    if (!found) {
      throw createToolError(ErrorCodes.NOT_FOUND, `未找到函数 "${target}"。`, {
        toolName,
        target,
        searchedPatterns: patterns.slice(0, 4),
        hint: '使用 search_in_sources 查找确切的函数签名，然后使用 set_breakpoint。',
      });
    }

    const {pattern, match} = found;
    const script = live.getScriptById(match.scriptId);
    const url = script?.url || match.url;
    if (!url) {
      throw createToolError(
        ErrorCodes.NOT_FOUND,
        '无法追踪：脚本没有 URL（内联脚本）。',
        {toolName, target},
      );
    }

    const source = await live.getScriptSource(match.scriptId);
    const lines = source.split('\n');
    const cdpLine = match.lineNumber;
    let columnNumber = 0;

    if (cdpLine >= 0 && cdpLine < lines.length) {
      const lineContent = lines[cdpLine]!;
      const funcStart =
        typeof match.column === 'number' &&
        lineContent.startsWith(pattern, match.column)
          ? match.column
          : lineContent.indexOf(pattern);
      if (funcStart >= 0) {
        const afterPattern = lineContent.substring(funcStart + pattern.length);
        const braceMatch = afterPattern.match(/[({]/);
        if (braceMatch && braceMatch.index !== undefined) {
          columnNumber = funcStart + pattern.length + braceMatch.index + 1;
        } else {
          columnNumber = funcStart;
        }
      }
    }

    return {
      scriptId: match.scriptId,
      url,
      cdpLine,
      lineNumber: cdpLine + 1,
      columnNumber,
      contextPreview:
        cdpLine >= 0 && cdpLine < lines.length
          ? buildContextPreview(lines[cdpLine]!, columnNumber, pattern.length)
          : null,
      matchedPattern: pattern,
    };
  }

  private async resolveExactTextAnchor(
    live: LiveScriptPort,
    query: Extract<TextAnchorQuery, {kind: 'text'}>,
  ): Promise<ResolvedTextAnchor> {
    const {text, urlFilter, occurrence, toolName} = query;

    const searchResult = await live.searchInScripts(text, {
      caseSensitive: true,
      isRegex: false,
    });

    if (searchResult.matches.length === 0) {
      throw createToolError(
        ErrorCodes.NOT_FOUND,
        `"${text}" 未在任何已加载脚本中找到。`,
        {toolName, text},
      );
    }

    const matches = filterByUrl(searchResult.matches, urlFilter, m => m.url);
    if (matches.length === 0) {
      throw createToolError(
        ErrorCodes.NOT_FOUND,
        `"${text}" 在未匹配 "${urlFilter}" 的脚本中找到。`,
        {toolName, text, urlFilter},
      );
    }

    if (occurrence < 1 || occurrence > matches.length) {
      throw createToolError(
        ErrorCodes.VALIDATION,
        `只有 ${matches.length} 个匹配项，但请求了第 ${occurrence} 个。`,
        {
          toolName,
          text,
          matchesCount: matches.length,
          requestedOccurrence: occurrence,
        },
      );
    }

    const match = matches[occurrence - 1]!;
    const script = live.getScriptById(match.scriptId);
    const url = script?.url || match.url;
    if (!url) {
      throw createToolError(
        ErrorCodes.NOT_FOUND,
        '无法设置断点：脚本没有 URL（内联脚本）。',
        {toolName, text},
      );
    }

    const source = await live.getScriptSource(match.scriptId);
    const lines = source.split('\n');
    const cdpLine = match.lineNumber;
    let columnNumber = 0;
    let contextPreview: string | null = null;

    if (cdpLine >= 0 && cdpLine < lines.length) {
      const lineContent = lines[cdpLine]!;
      if (
        typeof match.column === 'number' &&
        lineContent.startsWith(text, match.column)
      ) {
        columnNumber = match.column;
      } else {
        const colPos = lineContent.indexOf(text);
        if (colPos >= 0) {
          columnNumber = colPos;
        }
      }
      contextPreview = buildContextPreview(
        lineContent,
        columnNumber,
        text.length,
      );
    }

    return {
      scriptId: match.scriptId,
      url,
      cdpLine,
      lineNumber: cdpLine + 1,
      columnNumber,
      contextPreview,
    };
  }
}
