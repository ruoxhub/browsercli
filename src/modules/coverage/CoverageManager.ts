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
    filtered: onlyUncovered || (urlFilter !== undefined && urlFilter !== ''),
  };
  if (includeFunctions) {
    projection.functions = functions;
  }
  return projection;
}

// 每页的持久 CDP 会话独立持有计数，页面关闭后随会话回收。
interface CoverageState {
  start: CoverageStartResult;
  scripts: Map<string, ScriptCoverage>;
  stopped?: CoverageTakeResult;
}

const sessions = new WeakMap<CdpClient, CoverageState>();

export function getCoverageStart(
  client: CdpClient,
): CoverageStartResult | undefined {
  return sessions.get(client)?.start;
}

function mergeRanges(
  previous: FunctionCoverageRange[],
  current: FunctionCoverageRange[],
  callCount: boolean,
): FunctionCoverageRange[] {
  if (!current[0].count) return previous;
  if (!previous[0].count) return current;
  const total = (count: number) => (callCount ? count : Math.min(1, count));
  if (
    previous.length === current.length &&
    previous.every(
      (r, i) =>
        r.startOffset === current[i].startOffset &&
        r.endOffset === current[i].endOffset,
    )
  ) {
    return previous.map((r, i) => ({
      ...r,
      count: total(r.count + current[i].count),
    }));
  }

  // V8 省略与父区间同计数的块。两次分支边界不同时，先把嵌套区间转换成
  // 相对父区间的增量，再沿所有边界扫描，得到每段真正的累计执行次数。
  const root = {...previous[0], count: previous[0].count + current[0].count};
  const changes = new Map<number, number>();
  for (const ranges of [previous, current]) {
    const parents = [ranges[0]];
    for (const range of ranges.slice(1)) {
      const {startOffset, endOffset} = range;
      while (parents.length > 1 && parents.at(-1).endOffset <= startOffset)
        parents.pop();
      const delta = range.count - parents.at(-1).count;
      changes.set(startOffset, (changes.get(startOffset) ?? 0) + delta);
      changes.set(endOffset, (changes.get(endOffset) ?? 0) - delta);
      parents.push(range);
    }
  }
  let count = root.count;
  root.count = total(count);
  const merged = [root];
  let startOffset = root.startOffset;
  for (const [endOffset, delta] of [...changes].sort(([a], [b]) => a - b)) {
    if (startOffset < endOffset && total(count) !== root.count) {
      merged.push({startOffset, endOffset, count: total(count)});
    }
    count += delta;
    startOffset = endOffset;
  }
  return merged;
}

function accumulateCoverage(
  state: CoverageState,
  scripts: ScriptCoverage[],
): ScriptCoverage[] {
  for (const script of scripts) {
    const key = script.scriptId || script.url;
    const previous = state.scripts.get(key);
    if (!previous) {
      state.scripts.set(key, script);
      continue;
    }
    // 同名及匿名函数按源码根区间区分，不依赖增量中函数的顺序。
    const functions = new Map<string, FunctionCoverage>();
    for (const fn of [...previous.functions, ...script.functions]) {
      const root = fn.ranges[0];
      if (!root) continue;
      const id = `${root.startOffset}:${root.endOffset}`;
      const prior = functions.get(id);
      functions.set(
        id,
        prior
          ? {
              ...prior,
              isBlockCoverage: prior.isBlockCoverage || fn.isBlockCoverage,
              ranges: mergeRanges(
                prior.ranges,
                fn.ranges,
                state.start.callCount,
              ),
            }
          : fn,
      );
    }
    state.scripts.set(key, {...script, functions: [...functions.values()]});
  }
  return [...state.scripts.values()];
}

/** 开启精确（块级/调用次数）覆盖率采集。 */
export async function startPreciseCoverage(
  client: CdpClient,
  options: CoverageOptions = {},
): Promise<CoverageStartResult> {
  const callCount = options.callCount ?? true;
  const detailed = options.detailed ?? true;
  await client.send('Profiler.enable');
  try {
    await client.send('Profiler.startPreciseCoverage', {callCount, detailed});
  } catch (error) {
    await client.send('Profiler.disable').catch(() => undefined);
    throw error;
  }
  const start = {callCount, detailed, startedAt: Date.now()};
  sessions.set(client, {start, scripts: new Map()});
  return start;
}

/** 抓取当前累计覆盖率（不会停止采集）。 */
export async function takePreciseCoverage(
  client: CdpClient,
): Promise<CoverageTakeResult> {
  const state = sessions.get(client);
  if (state?.stopped) return state.stopped;
  const raw = (await client.send('Profiler.takePreciseCoverage')) as {
    timestamp?: number;
  };
  const delta = parseCoverageScripts(raw);
  const scripts = state ? accumulateCoverage(state, delta) : delta;
  const timestamp =
    raw && typeof raw.timestamp === 'number' ? raw.timestamp : undefined;
  return timestamp === undefined ? {scripts} : {scripts, timestamp};
}

/** 抓取最后一次覆盖率并停止采集、关闭 Profiler 域。 */
export async function stopPreciseCoverage(
  client: CdpClient,
): Promise<CoverageTakeResult> {
  const state = sessions.get(client);
  let result = state?.stopped;
  let failure: unknown;
  if (!result) {
    try {
      result = await takePreciseCoverage(client);
    } catch (error) {
      failure = error;
    }
    try {
      await client.send('Profiler.stopPreciseCoverage');
      if (state)
        state.stopped = result ?? {scripts: [...state.scripts.values()]};
    } catch (error) {
      failure ??= error;
    }
  }
  try {
    await client.send('Profiler.disable');
    sessions.delete(client);
  } catch (error) {
    // disable 失败时保留状态，下次 stop 可重试清理且不会重复读取已停止的 Profiler。
    failure ??= error;
  }
  if (failure) throw failure;
  return result;
}
