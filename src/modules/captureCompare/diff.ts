/**
 * @license
 * Copyright 2026 Browser-CLI
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * 采集结果确定性投影对比：
 * - 忽略明确 volatile 字段（时间戳、耗时、请求 id 等）与调用方 ignoreKeys/ignorePaths；
 * - 对象按键排序、数组按规范化 JSON 排序（顺序不影响结论）；
 * - 输出结构化 added / removed / changed 列表，不做模糊相似度猜测。
 */

export type CaptureKind =
  | 'page-capture'
  | 'scenario'
  | 'api-surface'
  | 'unknown';

export type DiffKind = 'added' | 'removed' | 'changed';

export interface DiffEntry {
  path: string;
  kind: DiffKind;
  before?: unknown;
  after?: unknown;
}

export interface CaptureCompareOptions {
  ignoreKeys?: string[];
  ignorePaths?: string[];
  maxEntries?: number;
}

export interface CaptureCompareResult {
  kinds: {before: CaptureKind; after: CaptureKind};
  ignoreKeys: string[];
  ignorePaths: string[];
  summary: {
    added: number;
    removed: number;
    changed: number;
    comparedPaths: number;
  };
  added: DiffEntry[];
  removed: DiffEntry[];
  changed: DiffEntry[];
  truncated: boolean;
  notes: string[];
}

/** 默认在所有深度忽略的明确 volatile 字段。 */
export const DEFAULT_IGNORE_KEYS: string[] = [
  'capturedAt',
  'observationMs',
  'durationMs',
  'startedAt',
  'finishedAt',
  'timestamp',
  'startedDateTime',
  'timeMs',
  'reqid',
  'requestId',
  'snapshotId',
  'outputDir',
  'manifestPath',
];

const KIND_IGNORE_KEYS: Record<Exclude<CaptureKind, 'unknown'>, string[]> = {
  'page-capture': [],
  scenario: [],
  'api-surface': ['offset', 'limit'],
};

export const DEFAULT_MAX_DIFF_ENTRIES = 200;

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function detectCaptureKind(value: unknown): CaptureKind {
  if (!isPlainObject(value)) return 'unknown';
  if (Array.isArray(value.groups) && typeof value.totalGroups === 'number') {
    return 'api-surface';
  }
  if (
    typeof value.completeness === 'string' &&
    isPlainObject(value.summary) &&
    ('snapshot' in value ||
      'console' in value ||
      'network' in value ||
      'scripts' in value)
  ) {
    return 'page-capture';
  }
  if (typeof value.startUrl === 'string' && Array.isArray(value.steps)) {
    return 'scenario';
  }
  return 'unknown';
}

/** 去掉 ignoreKeys 并按键排序后生成稳定 JSON 串（用于数组排序/比较）。 */
export function canonicalize(value: unknown, ignoreKeys: Set<string>): string {
  if (value === null || typeof value !== 'object') {
    return JSON.stringify(value ?? null);
  }
  if (Array.isArray(value)) {
    const items = value.map(item => canonicalize(item, ignoreKeys)).sort();
    return `[${items.join(',')}]`;
  }
  const entries = Object.keys(value as Record<string, unknown>)
    .filter(key => !ignoreKeys.has(key))
    .sort()
    .map(key => {
      const item = (value as Record<string, unknown>)[key];
      if (item === undefined) return null;
      return `${JSON.stringify(key)}:${canonicalize(item, ignoreKeys)}`;
    })
    .filter((part): part is string => part !== null);
  return `{${entries.join(',')}}`;
}

interface LeafValue {
  path: string;
  value: unknown;
  canonical: string;
}

function matchesIgnorePath(path: string, ignorePaths: string[]): boolean {
  for (const ignored of ignorePaths) {
    if (!ignored) continue;
    if (path === ignored || path.startsWith(`${ignored}.`)) return true;
    // 数组标记 "[]" 也参与前缀匹配
    if (path.startsWith(`${ignored}[]`)) return true;
  }
  return false;
}

function flattenValue(
  value: unknown,
  prefix: string,
  out: Map<string, LeafValue>,
  ignoreKeys: Set<string>,
  ignorePaths: string[],
): void {
  if (Array.isArray(value)) {
    const arrayPath = `${prefix}[]`;
    if (matchesIgnorePath(arrayPath, ignorePaths)) return;
    if (value.length === 0) {
      out.set(arrayPath, {path: arrayPath, value: [], canonical: '[]'});
      return;
    }
    // 数组按多重集合（顺序无关）处理：每个唯一元素作为一个叶子，路径不带下标。
    const seen = new Set<string>();
    for (const item of value) {
      const canonical = canonicalize(item, ignoreKeys);
      if (seen.has(canonical)) continue;
      seen.add(canonical);
      out.set(`${arrayPath}=${canonical}`, {
        path: arrayPath,
        value: item,
        canonical,
      });
    }
    return;
  }
  if (isPlainObject(value)) {
    const keys = Object.keys(value).sort();
    for (const key of keys) {
      if (ignoreKeys.has(key)) continue;
      const childPath = prefix ? `${prefix}.${key}` : key;
      if (matchesIgnorePath(childPath, ignorePaths)) continue;
      flattenValue(value[key], childPath, out, ignoreKeys, ignorePaths);
    }
    return;
  }
  if (!prefix) return;
  out.set(prefix, {
    path: prefix,
    value,
    canonical: canonicalize(value, ignoreKeys),
  });
}

export function flattenCapture(
  value: unknown,
  options: {ignoreKeys?: Iterable<string>; ignorePaths?: string[]} = {},
): Map<string, LeafValue> {
  const ignoreKeys = new Set(options.ignoreKeys ?? []);
  const out = new Map<string, LeafValue>();
  flattenValue(value, '', out, ignoreKeys, options.ignorePaths ?? []);
  return out;
}

export function compareCaptures(
  before: unknown,
  after: unknown,
  options: CaptureCompareOptions = {},
): CaptureCompareResult {
  const kinds = {
    before: detectCaptureKind(before),
    after: detectCaptureKind(after),
  };
  const notes: string[] = [];
  const ignoreKeyList = [...DEFAULT_IGNORE_KEYS];
  for (const kind of [kinds.before, kinds.after]) {
    if (kind !== 'unknown') {
      for (const key of KIND_IGNORE_KEYS[kind]) {
        if (!ignoreKeyList.includes(key)) ignoreKeyList.push(key);
      }
    }
  }
  for (const key of options.ignoreKeys ?? []) {
    if (!ignoreKeyList.includes(key)) ignoreKeyList.push(key);
  }
  const ignorePaths = options.ignorePaths ?? [];
  const ignoreSet = new Set(ignoreKeyList);

  if (kinds.before !== kinds.after) {
    notes.push(
      `before(${kinds.before}) 与 after(${kinds.after}) 的采集类型不一致，结果仅作通用字段对比。`,
    );
  }
  if (kinds.before === 'unknown') {
    notes.push(
      'before 不是已知采集类型（page-capture / scenario / api-surface），按通用 JSON 投影对比。',
    );
  }
  if (kinds.after === 'unknown') {
    notes.push(
      'after 不是已知采集类型（page-capture / scenario / api-surface），按通用 JSON 投影对比。',
    );
  }

  const beforeMap = flattenCapture(before, {
    ignoreKeys: ignoreSet,
    ignorePaths,
  });
  const afterMap = flattenCapture(after, {ignoreKeys: ignoreSet, ignorePaths});

  const addedAll: DiffEntry[] = [];
  const removedAll: DiffEntry[] = [];
  const changedAll: DiffEntry[] = [];
  const seenBefore = new Set<string>();
  for (const [key, leaf] of beforeMap) {
    seenBefore.add(key);
    const afterLeaf = afterMap.get(key);
    if (!afterLeaf) {
      removedAll.push({path: leaf.path, kind: 'removed', before: leaf.value});
      continue;
    }
    if (afterLeaf.canonical !== leaf.canonical) {
      changedAll.push({
        path: leaf.path,
        kind: 'changed',
        before: leaf.value,
        after: afterLeaf.value,
      });
    }
  }
  for (const [key, leaf] of afterMap) {
    if (!seenBefore.has(key)) {
      addedAll.push({path: leaf.path, kind: 'added', after: leaf.value});
    }
  }

  addedAll.sort((a, b) => a.path.localeCompare(b.path));
  removedAll.sort((a, b) => a.path.localeCompare(b.path));
  changedAll.sort((a, b) => a.path.localeCompare(b.path));

  const maxEntries = options.maxEntries ?? DEFAULT_MAX_DIFF_ENTRIES;
  const added = addedAll.slice(0, maxEntries);
  const removed = removedAll.slice(0, maxEntries);
  const changed = changedAll.slice(0, maxEntries);
  const truncated =
    addedAll.length > maxEntries ||
    removedAll.length > maxEntries ||
    changedAll.length > maxEntries;

  return {
    kinds,
    ignoreKeys: ignoreKeyList.sort(),
    ignorePaths: [...ignorePaths],
    summary: {
      added: addedAll.length,
      removed: removedAll.length,
      changed: changedAll.length,
      comparedPaths: beforeMap.size + addedAll.length,
    },
    added,
    removed,
    changed,
    truncated,
    notes,
  };
}
