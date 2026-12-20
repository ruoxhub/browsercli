/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * TraceAndBreakpointService — 函数追踪、文本断点与 XHR 断点领域逻辑（L1）。
 */

import {createToolError, ErrorCodes} from '../../utils/errors.js';

import type {DebuggerManager} from './DebuggerManager.js';

export const MINIFIED_LINE_THRESHOLD = 100_000;

export function filterMatchesByUrl<T>(
  matches: T[],
  urlFilter: string | undefined,
  getUrl: (match: T) => string,
): T[] {
  if (!urlFilter) return matches;
  const lower = urlFilter.toLowerCase();
  return matches.filter(match => getUrl(match).toLowerCase().includes(lower));
}

export async function installFunctionTrace(
  debuggerContext: DebuggerManager,
  params: {
    target: string;
    urlFilter?: string;
    logArgs: boolean;
    logStack: boolean;
    hookId?: string;
  },
): Promise<{
  traceId: string;
  target: string;
  breakpointId: string;
  url: string;
  lineNumber: number;
  columnNumber: number;
  mode: string;
  hint: string;
  stopCommand: string;
}> {
  const {target, urlFilter, logArgs, logStack, hookId} = params;

  if (!debuggerContext.isEnabled()) {
    throw createToolError(
      ErrorCodes.PREREQUISITE,
      '调试器未启用，请先选择页面。',
      {toolName: 'trace_function', target},
    );
  }

  const patterns = [
    `function ${target}`,
    `${target}=function`,
    `${target} = function`,
    `${target}=(`,
    `${target} = (`,
    `${target}(`,
    `${target}:function`,
    `${target}: function`,
  ];

  let foundMatch = null;
  for (const pattern of patterns) {
    const result = await debuggerContext.searchInScripts(pattern, {
      caseSensitive: true,
      isRegex: false,
    });
    let matches = filterMatchesByUrl(result.matches, urlFilter, m => m.url);
    matches = matches.filter(
      m => m.lineContent.length < MINIFIED_LINE_THRESHOLD,
    );
    if (matches.length > 0) {
      foundMatch = {pattern, match: matches[0]};
      break;
    }
  }

  if (!foundMatch) {
    throw createToolError(ErrorCodes.NOT_FOUND, `未找到函数 "${target}"。`, {
      toolName: 'trace_function',
      target,
      searchedPatterns: patterns.slice(0, 4),
      hint: '使用 search_in_sources 查找确切的函数签名，然后使用 set_breakpoint。',
    });
  }

  const {match} = foundMatch;
  const script = debuggerContext.getScriptById(match.scriptId);
  const url = script?.url || match.url;

  if (!url) {
    throw createToolError(
      ErrorCodes.NOT_FOUND,
      '无法追踪：脚本没有 URL（内联脚本）。',
      {toolName: 'trace_function', target},
    );
  }

  const source = await debuggerContext.getScriptSource(match.scriptId);
  const lines = source.split('\n');
  let columnNumber = 0;

  if (match.lineNumber < lines.length) {
    const lineContent = lines[match.lineNumber];
    const funcStart = lineContent.indexOf(foundMatch.pattern);
    if (funcStart >= 0) {
      const afterPattern = lineContent.substring(
        funcStart + foundMatch.pattern.length,
      );
      const braceMatch = afterPattern.match(/[({]/);
      if (braceMatch && braceMatch.index !== undefined) {
        columnNumber =
          funcStart + foundMatch.pattern.length + braceMatch.index + 1;
      } else {
        columnNumber = funcStart;
      }
    }
  }

  const traceLabel = JSON.stringify(
    `[Trace ${hookId || target}] ${target} called`,
  );
  const logParts = [traceLabel];
  if (logArgs) {
    logParts.push(`'args:'`);
    logParts.push(`JSON.stringify(Array.from(arguments)).slice(0,500)`);
  }
  if (logStack) {
    logParts.push(`'stack:'`);
    logParts.push(
      `new Error().stack?.split('\\n').slice(2, 6).map(s => s.trim())`,
    );
  }
  const logExpr = `console.log(${logParts.join(', ')})`;
  const condition = logStack ? logExpr : `(${logExpr}, false)`;

  const breakpointInfo = await debuggerContext.setBreakpointByUrl({
    url,
    lineNumber: match.lineNumber,
    columnNumber,
    condition,
  });

  return {
    traceId: hookId || target,
    target,
    breakpointId: breakpointInfo.breakpointId,
    url,
    lineNumber: match.lineNumber + 1,
    columnNumber,
    mode: logStack ? 'pause on call' : 'Log only (no pause)',
    hint: '调用将被记录到控制台。使用 list_console_messages 查看。',
    stopCommand: `remove_breakpoint(breakpointId: "${breakpointInfo.breakpointId}")`,
  };
}

export async function setBreakpointByText(
  debuggerContext: DebuggerManager,
  params: {
    text: string;
    urlFilter?: string;
    occurrence: number;
    condition?: string;
  },
): Promise<{
  breakpointId: string;
  url: string;
  lineNumber: number;
  columnNumber: number;
  condition: string | null;
  contextPreview: string | null;
  hint: string;
}> {
  const {text, urlFilter, occurrence, condition} = params;

  const searchResult = await debuggerContext.searchInScripts(text, {
    caseSensitive: true,
    isRegex: false,
  });

  if (searchResult.matches.length === 0) {
    throw createToolError(
      ErrorCodes.NOT_FOUND,
      `"${text}" 未在任何已加载脚本中找到。`,
      {toolName: 'set_breakpoint_on_text', text},
    );
  }

  const matches = filterMatchesByUrl(
    searchResult.matches,
    urlFilter,
    m => m.url,
  );
  if (matches.length === 0) {
    throw createToolError(
      ErrorCodes.NOT_FOUND,
      `"${text}" 在未匹配 "${urlFilter}" 的脚本中找到。`,
      {toolName: 'set_breakpoint_on_text', text, urlFilter},
    );
  }

  if (occurrence > matches.length) {
    throw createToolError(
      ErrorCodes.VALIDATION,
      `只有 ${matches.length} 个匹配项，但请求了第 ${occurrence} 个。`,
      {
        toolName: 'set_breakpoint_on_text',
        text,
        matchesCount: matches.length,
        requestedOccurrence: occurrence,
      },
    );
  }

  const match = matches[occurrence - 1];
  if (!match) {
    throw createToolError(
      ErrorCodes.NOT_FOUND,
      `未找到第 ${occurrence} 个匹配项。`,
      {
        toolName: 'set_breakpoint_on_text',
        text,
        matchesCount: matches.length,
        requestedOccurrence: occurrence,
      },
    );
  }

  const script = debuggerContext.getScriptById(match.scriptId);
  const url = script?.url || match.url;
  if (!url) {
    throw createToolError(
      ErrorCodes.NOT_FOUND,
      '无法设置断点：脚本没有 URL（内联脚本）。',
      {toolName: 'set_breakpoint_on_text', text},
    );
  }

  const source = await debuggerContext.getScriptSource(match.scriptId);
  const lines = source.split('\n');
  let columnNumber = 0;
  if (match.lineNumber < lines.length) {
    const colPos = lines[match.lineNumber].indexOf(text);
    if (colPos >= 0) {
      columnNumber = colPos;
    }
  }

  const breakpointInfo = await debuggerContext.setBreakpointByUrl({
    url,
    lineNumber: match.lineNumber,
    columnNumber,
    condition,
  });

  let contextPreview: string | null = null;
  if (match.lineNumber < lines.length) {
    const lineContent = lines[match.lineNumber];
    const contextStart = Math.max(0, columnNumber - 50);
    const contextEnd = Math.min(
      lineContent.length,
      columnNumber + text.length + 50,
    );
    const preview = lineContent.substring(contextStart, contextEnd);
    const prefix = contextStart > 0 ? '...' : '';
    const suffix = contextEnd < lineContent.length ? '...' : '';
    contextPreview = `${prefix}${preview}${suffix}`;
  }

  return {
    breakpointId: breakpointInfo.breakpointId,
    url,
    lineNumber: match.lineNumber + 1,
    columnNumber,
    condition: condition || null,
    contextPreview,
    hint: '如果执行卡住，先运行 resume。如果总是在同一位置暂停，移除断点后改用 trace_function 或 create_hook(type="function", inject=true)。',
  };
}

export async function sendXhrBreakpointCommand(
  debuggerContext: DebuggerManager,
  toolName: string,
  cdpMethod: string,
  url: string,
): Promise<void> {
  const client = debuggerContext.getClient();
  if (!client) {
    throw createToolError(ErrorCodes.CONNECTION, 'Debugger 客户端不可用。', {
      toolName,
    });
  }
  await client.send(cdpMethod as 'DOMDebugger.setXHRBreakpoint', {url});
}
