/**
 * @license
 * Copyright 2026 Browser-CLI
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * SourceSearchService — 源码搜索领域的纯逻辑服务（单脚本精确偏移、多源策略与结果过滤/裁剪）。
 */

import {safeStringify} from '../../utils/safeJson.js';

export type SearchSourceMode = 'live' | 'cache' | 'auto';

export interface SingleScriptSearchOptions {
  query: string;
  occurrence?: number;
  contextChars?: number;
  caseSensitive?: boolean;
  isRegex?: boolean;
}

export interface SearchMatchContext {
  prefix: string;
  match: string;
  suffix: string;
  fullContext: string;
}

export interface SingleScriptMatch {
  /** 1-based line number */
  lineNumber: number;
  /** 0-based column number */
  columnNumber: number;
  charOffset: number;
  context: SearchMatchContext;
}

export interface SourceMatchItem {
  scriptId: string;
  url?: string;
  lineNumber: number;
  lineContent: string;
}

export interface MultiScriptSearchStrategies {
  live: () => Promise<SourceMatchItem[]>;
  cache: () => Promise<SourceMatchItem[]>;
}

export class InvalidSearchRegexError extends Error {
  constructor(causeMessage: string) {
    super(`无效的正则表达式: ${causeMessage}`);
    this.name = 'InvalidSearchRegexError';
  }
}

export function findOccurrenceInScript(
  scriptSource: string,
  options: SingleScriptSearchOptions,
): SingleScriptMatch | null {
  const {
    query,
    occurrence = 1,
    contextChars = 100,
    caseSensitive = false,
    isRegex = false,
  } = options;

  let position = -1;
  let matchLength = query.length;

  if (isRegex) {
    let regex: RegExp;
    try {
      regex = new RegExp(query, caseSensitive ? 'g' : 'gi');
    } catch (regexError) {
      throw new InvalidSearchRegexError(
        regexError instanceof Error ? regexError.message : String(regexError),
      );
    }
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

  let lineNumber = 0;
  let columnNumber = position;
  for (let i = 0; i < position; i++) {
    if (scriptSource[i] === '\n') {
      lineNumber++;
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
    lineNumber: lineNumber + 1,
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

const MULTI_SCRIPT_STRATEGIES: Readonly<
  Record<
    SearchSourceMode,
    (
      strategies: MultiScriptSearchStrategies,
    ) => Promise<{matches: SourceMatchItem[]; searchSource: string}>
  >
> = {
  cache: async strategies => ({
    matches: await strategies.cache(),
    searchSource: 'cache',
  }),
  live: async strategies => ({
    matches: await strategies.live(),
    searchSource: 'live',
  }),
  auto: async strategies => {
    try {
      return {
        matches: await strategies.live(),
        searchSource: 'live',
      };
    } catch {
      return {
        matches: await strategies.cache(),
        searchSource: 'cache (fallback)',
      };
    }
  },
};

export async function executeMultiScriptSearch(
  source: SearchSourceMode | undefined,
  strategies: MultiScriptSearchStrategies,
): Promise<{matches: SourceMatchItem[]; searchSource: string}> {
  const mode: SearchSourceMode =
    source === 'cache' || source === 'live' ? source : 'auto';
  return await MULTI_SCRIPT_STRATEGIES[mode](strategies);
}

export function filterAndDedupeSourceMatches(
  rawMatches: readonly SourceMatchItem[],
  options: {
    urlFilter?: string;
    excludeMinified?: boolean;
    minifiedThreshold?: number;
  } = {},
): {
  matches: SourceMatchItem[];
  skippedMinified: number;
  hadHttpMatches: boolean;
} {
  const {
    urlFilter,
    excludeMinified = false,
    minifiedThreshold = 10_000,
  } = options;

  // 只保留 http(s) 协议的脚本（目标站点），排除 chrome-extension:// 等扩展脚本。
  const httpMatches = rawMatches.filter(
    m => !!m.url && m.url.startsWith('http'),
  );
  if (httpMatches.length === 0) {
    return {matches: [], skippedMinified: 0, hadHttpMatches: false};
  }

  let filtered = httpMatches;
  if (urlFilter) {
    const lower = urlFilter.toLowerCase();
    filtered = filtered.filter(
      m => typeof m.url === 'string' && m.url.toLowerCase().includes(lower),
    );
  }

  let skippedMinified = 0;
  if (excludeMinified) {
    const beforeCount = filtered.length;
    filtered = filtered.filter(m => m.lineContent.length <= minifiedThreshold);
    skippedMinified = beforeCount - filtered.length;
  }

  // CDP 对 combo/合并脚本可能对同一行返回多条匹配，按 (scriptId, lineNumber) 去重。
  const seenPositions = new Set<string>();
  const deduped = filtered.filter(m => {
    const key = `${m.scriptId}:${m.lineNumber}`;
    if (seenPositions.has(key)) return false;
    seenPositions.add(key);
    return true;
  });

  return {matches: deduped, skippedMinified, hadHttpMatches: true};
}

export function trimMatchesToSizeBudget<T>(
  matches: readonly T[],
  buildPayload: (subset: T[]) => unknown,
  maxBytes = 200 * 1024,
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
