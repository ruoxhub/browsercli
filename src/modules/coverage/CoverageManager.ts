/**
 * @license
 * Copyright 2026 Browser-CLI
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * 基于 CDP Profiler precise coverage 的覆盖率采集封装。
 * 不依赖 patchright 运行时类型，便于纯逻辑单测。
 */

export interface CdpClient {
  send(method: string, params?: Record<string, unknown>): Promise<unknown>;
}

export interface FunctionCoverageRange {
  startOffset: number;
  endOffset: number;
  count: number;
}

export interface FunctionCoverage {
  functionName: string;
  ranges: FunctionCoverageRange[];
  isBlockCoverage: boolean;
}

export interface ScriptCoverage {
  scriptId: string;
  url: string;
  functions: FunctionCoverage[];
}

export interface CoverageSummary {
  scriptCount: number;
  functionCount: number;
  coveredFunctions: number;
  uncoveredFunctions: number;
  rangeCount: number;
  coveredRanges: number;
  uncoveredRanges: number;
  coveredRangeRatio: number;
}

export interface CoverageOptions {
  callCount?: boolean;
  detailed?: boolean;
}

export interface CoverageStartResult {
  callCount: boolean;
  detailed: boolean;
  startedAt: number;
}

export interface CoverageTakeResult {
  scripts: ScriptCoverage[];
  timestamp?: number;
}

export interface CoverageScriptView {
  scriptId: string;
  url: string;
  functionCount: number;
  coveredFunctions: number;
  uncoveredFunctions: number;
  rangeCount: number;
  coveredRanges: number;
  uncoveredRanges: number;
}

export interface CoverageProjectionOptions {
  onlyUncovered?: boolean;
  urlFilter?: string;
  maxScripts?: number;
  includeFunctions?: boolean;
}

export interface CoverageProjection {
  summary: CoverageSummary;
  scripts: CoverageScriptView[];
  functions?: Record<string, FunctionCoverage[]>;
  truncated: boolean;
  filtered: boolean;
}

function asNumber(value: unknown, fallback = 0): number {
  return typeof value === 'number' && Number.isFinite(value) ? value : fallback;
}

/** 将 CDP takePreciseCoverage/profile 返回结构收敛为 ScriptCoverage[]。 */
export function parseCoverageScripts(rawResult: unknown): ScriptCoverage[] {
  const container =
    rawResult && typeof rawResult === 'object'
      ? (rawResult as {result?: unknown})
      : undefined;
  const list = Array.isArray(container?.result)
    ? (container?.result as unknown[])
    : Array.isArray(rawResult)
      ? (rawResult as unknown[])
      : [];
  const scripts: ScriptCoverage[] = [];
  for (const item of list) {
    if (!item || typeof item !== 'object') continue;
    const raw = item as Record<string, unknown>;
    const functionsRaw = Array.isArray(raw.functions) ? raw.functions : [];
    const functions: FunctionCoverage[] = [];
    for (const fn of functionsRaw) {
      if (!fn || typeof fn !== 'object') continue;
      const fnRaw = fn as Record<string, unknown>;
      const rangesRaw = Array.isArray(fnRaw.ranges) ? fnRaw.ranges : [];
      const ranges: FunctionCoverageRange[] = rangesRaw
        .filter(r => r && typeof r === 'object')
        .map(r => {
          const range = r as Record<string, unknown>;
          return {
            startOffset: asNumber(range.startOffset),
            endOffset: asNumber(range.endOffset),
            count: asNumber(range.count),
          };
        });
      functions.push({
        functionName:
          typeof fnRaw.functionName === 'string' ? fnRaw.functionName : '',
        ranges,
        isBlockCoverage: Boolean(fnRaw.isBlockCoverage),
      });
    }
    scripts.push({
      scriptId: typeof raw.scriptId === 'string' ? raw.scriptId : '',
      url: typeof raw.url === 'string' ? raw.url : '',
      functions,
    });
  }
  return scripts;
}

export function createScriptView(script: ScriptCoverage): CoverageScriptView {
  let coveredFunctions = 0;
  let coveredRanges = 0;
  let uncoveredRanges = 0;
  for (const fn of script.functions) {
    if (fn.ranges.length > 0 && (fn.ranges[0]?.count ?? 0) > 0) {
      coveredFunctions += 1;
    }
    for (const range of fn.ranges) {
      if (range.count > 0) coveredRanges += 1;
      else uncoveredRanges += 1;
    }
  }
  return {
    scriptId: script.scriptId,
    url: script.url,
    functionCount: script.functions.length,
    coveredFunctions,
    uncoveredFunctions: script.functions.length - coveredFunctions,
    rangeCount: coveredRanges + uncoveredRanges,
    coveredRanges,
    uncoveredRanges,
  };
}

export function summarizeScripts(scripts: ScriptCoverage[]): CoverageSummary {
  let functionCount = 0;
  let coveredFunctions = 0;
  let coveredRanges = 0;
  let uncoveredRanges = 0;
  for (const script of scripts) {
    const view = createScriptView(script);
    functionCount += view.functionCount;
    coveredFunctions += view.coveredFunctions;
    coveredRanges += view.coveredRanges;
    uncoveredRanges += view.uncoveredRanges;
  }
  const rangeCount = coveredRanges + uncoveredRanges;
  return {
    scriptCount: scripts.length,
    functionCount,
    coveredFunctions,
    uncoveredFunctions: functionCount - coveredFunctions,
    rangeCount,
    coveredRanges,
    uncoveredRanges,
    coveredRangeRatio: rangeCount === 0 ? 0 : coveredRanges / rangeCount,
  };
}

export function projectCoverage(
  scripts: ScriptCoverage[],
  options: CoverageProjectionOptions = {},
): CoverageProjection {
  const onlyUncovered = options.onlyUncovered ?? false;
  const includeFunctions = options.includeFunctions ?? false;
  const maxScripts = options.maxScripts ?? 200;
  const urlFilter = options.urlFilter;
  let regex: RegExp | undefined;
  if (urlFilter !== undefined && urlFilter !== '') {
    regex = new RegExp(urlFilter);
  }
  const views: CoverageScriptView[] = [];
  const functions: Record<string, FunctionCoverage[]> = {};
  let matchedBeforeLimit = 0;
  for (const script of scripts) {
    if (regex && !regex.test(script.url)) continue;
    const view = createScriptView(script);
    if (onlyUncovered && view.uncoveredRanges === 0) continue;
    matchedBeforeLimit += 1;
    if (views.length >= maxScripts) continue;
    views.push(view);
    if (includeFunctions) {
      functions[script.scriptId || script.url || `script-${views.length}`] =
        script.functions;
    }
  }
  const projection: CoverageProjection = {
    summary: summarizeScripts(scripts),
    scripts: views,
    truncated: matchedBeforeLimit > views.length,
    filtered:
      onlyUncovered || (urlFilter !== undefined && urlFilter !== ''),
  };
  if (includeFunctions) {
    projection.functions = functions;
  }
  return projection;
}

/** 开启精确（块级/调用次数）覆盖率采集。 */
export async function startPreciseCoverage(
  client: CdpClient,
  options: CoverageOptions = {},
): Promise<CoverageStartResult> {
  const callCount = options.callCount ?? true;
  const detailed = options.detailed ?? true;
  await client.send('Profiler.enable');
  await client.send('Profiler.startPreciseCoverage', {callCount, detailed});
  return {callCount, detailed, startedAt: Date.now()};
}

/** 抓取当前累计覆盖率（不会停止采集）。 */
export async function takePreciseCoverage(
  client: CdpClient,
): Promise<CoverageTakeResult> {
  const raw = (await client.send('Profiler.takePreciseCoverage')) as {
    timestamp?: number;
  };
  const scripts = parseCoverageScripts(raw);
  const timestamp =
    raw && typeof raw.timestamp === 'number' ? raw.timestamp : undefined;
  return timestamp === undefined ? {scripts} : {scripts, timestamp};
}

/** 抓取最后一次覆盖率并停止采集、关闭 Profiler 域。 */
export async function stopPreciseCoverage(
  client: CdpClient,
): Promise<CoverageTakeResult> {
  const result = await takePreciseCoverage(client);
  await client.send('Profiler.stopPreciseCoverage');
  await client.send('Profiler.disable');
  return result;
}
