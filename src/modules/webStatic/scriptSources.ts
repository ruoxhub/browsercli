/**
 * @license
 * Copyright 2026 Browser-CLI
 * SPDX-License-Identifier: Apache-2.0
 */

import {createHash} from 'node:crypto';
import {readdir, readFile, stat} from 'node:fs/promises';
import path from 'node:path';

export interface ScriptSource {
  /** 本地文件路径（来自 paths 输入时）。 */
  path?: string;
  /** 采集时的 URL 身份（来自 collect_code 快照时）。 */
  url?: string;
  name: string;
  content: string;
  bytes: number;
}

export interface SkippedScript {
  path: string;
  reason: string;
}

export interface LoadScriptsOptions {
  maxFiles?: number;
  maxFileBytes?: number;
  maxTotalBytes?: number;
}

export interface LoadScriptsResult {
  sources: ScriptSource[];
  skipped: SkippedScript[];
  truncated: boolean;
  totalBytes: number;
}

export const DEFAULT_MAX_FILES = 200;
export const DEFAULT_MAX_FILE_BYTES = 5 * 1024 * 1024;
export const DEFAULT_MAX_TOTAL_BYTES = 50 * 1024 * 1024;

export const SCRIPT_EXTENSIONS = new Set([
  '.js',
  '.mjs',
  '.cjs',
  '.jsx',
  '.ts',
  '.tsx',
]);

const IGNORED_DIRS = new Set(['node_modules', '.git', '.svn', '.hg']);

export function sha256Hex(content: string | Uint8Array): string {
  return createHash('sha256').update(content).digest('hex');
}

export function sanitizeScriptName(raw: string, fallback = 'script'): string {
  const base = path.basename(raw.split('?')[0].split('#')[0]) || fallback;
  const cleaned = base.replace(/[^A-Za-z0-9._-]/g, '_').replace(/^\.+/, '');
  return cleaned.length > 0 ? cleaned.slice(0, 120) : fallback;
}

function uniqueName(name: string, used: Set<string>): string {
  if (!used.has(name)) {
    used.add(name);
    return name;
  }
  const ext = path.extname(name);
  const stem = ext ? name.slice(0, -ext.length) : name;
  let counter = 1;
  let candidate = `${stem}_${counter}${ext}`;
  while (used.has(candidate)) {
    counter += 1;
    candidate = `${stem}_${counter}${ext}`;
  }
  used.add(candidate);
  return candidate;
}

interface WalkState {
  options: Required<LoadScriptsOptions>;
  sources: ScriptSource[];
  skipped: SkippedScript[];
  totalBytes: number;
  truncated: boolean;
  usedNames: Set<string>;
}

async function addLocalFile(
  filePath: string,
  state: WalkState,
  explicit: boolean,
): Promise<void> {
  if (state.sources.length >= state.options.maxFiles) {
    state.truncated = true;
    state.skipped.push({path: filePath, reason: 'maxFiles 已达上限'});
    return;
  }
  let fileStat;
  try {
    fileStat = await stat(filePath);
  } catch (error) {
    state.skipped.push({
      path: filePath,
      reason: `无法访问: ${error instanceof Error ? error.message : String(error)}`,
    });
    return;
  }
  if (!fileStat.isFile()) return;
  if (fileStat.size > state.options.maxFileBytes) {
    state.truncated = true;
    state.skipped.push({
      path: filePath,
      reason: `文件超过大小上限 (${fileStat.size} > ${state.options.maxFileBytes})`,
    });
    return;
  }
  if (
    !explicit &&
    !SCRIPT_EXTENSIONS.has(path.extname(filePath).toLowerCase())
  ) {
    return;
  }
  if (state.totalBytes + fileStat.size > state.options.maxTotalBytes) {
    state.truncated = true;
    state.skipped.push({path: filePath, reason: '总大小超过上限'});
    return;
  }
  let content: string;
  try {
    content = await readFile(filePath, 'utf-8');
  } catch (error) {
    state.skipped.push({
      path: filePath,
      reason: `读取失败: ${error instanceof Error ? error.message : String(error)}`,
    });
    return;
  }
  const bytes = Buffer.byteLength(content, 'utf8');
  state.totalBytes += bytes;
  state.sources.push({
    path: filePath,
    name: uniqueName(sanitizeScriptName(filePath), state.usedNames),
    content,
    bytes,
  });
}

async function walkDirectory(dirPath: string, state: WalkState): Promise<void> {
  let entries;
  try {
    entries = await readdir(dirPath, {withFileTypes: true});
  } catch (error) {
    state.skipped.push({
      path: dirPath,
      reason: `目录读取失败: ${error instanceof Error ? error.message : String(error)}`,
    });
    return;
  }
  entries.sort((a, b) => a.name.localeCompare(b.name));
  for (const entry of entries) {
    if (entry.isDirectory()) {
      if (IGNORED_DIRS.has(entry.name)) continue;
      await walkDirectory(path.join(dirPath, entry.name), state);
      continue;
    }
    if (!entry.isFile()) continue;
    if (!SCRIPT_EXTENSIONS.has(path.extname(entry.name).toLowerCase())) {
      continue;
    }
    await addLocalFile(path.join(dirPath, entry.name), state, false);
  }
}

/**
 * 加载本地文件/目录中的脚本源码。
 */
export async function loadLocalScriptSources(
  paths: string[],
  options: LoadScriptsOptions = {},
): Promise<LoadScriptsResult> {
  const state: WalkState = {
    options: {
      maxFiles: options.maxFiles ?? DEFAULT_MAX_FILES,
      maxFileBytes: options.maxFileBytes ?? DEFAULT_MAX_FILE_BYTES,
      maxTotalBytes: options.maxTotalBytes ?? DEFAULT_MAX_TOTAL_BYTES,
    },
    sources: [],
    skipped: [],
    totalBytes: 0,
    truncated: false,
    usedNames: new Set(),
  };

  for (const rawPath of paths) {
    const resolved = path.resolve(rawPath);
    let entryStat;
    try {
      entryStat = await stat(resolved);
    } catch (error) {
      state.skipped.push({
        path: resolved,
        reason: `路径不可访问: ${error instanceof Error ? error.message : String(error)}`,
      });
      continue;
    }
    if (entryStat.isDirectory()) {
      await walkDirectory(resolved, state);
    } else {
      await addLocalFile(resolved, state, true);
    }
  }

  return {
    sources: state.sources,
    skipped: state.skipped,
    truncated: state.truncated,
    totalBytes: state.totalBytes,
  };
}

/**
 * 把 collect_code 收集到的脚本转成统一输入（供工具层调用）。
 */
export function sourcesFromCollectedFiles(
  files: Array<{url: string; content: string; size?: number}>,
  options: LoadScriptsOptions = {},
): LoadScriptsResult {
  const maxFiles = options.maxFiles ?? DEFAULT_MAX_FILES;
  const maxFileBytes = options.maxFileBytes ?? DEFAULT_MAX_FILE_BYTES;
  const maxTotalBytes = options.maxTotalBytes ?? DEFAULT_MAX_TOTAL_BYTES;
  const sources: ScriptSource[] = [];
  const skipped: SkippedScript[] = [];
  const usedNames = new Set<string>();
  let totalBytes = 0;
  let truncated = false;

  for (const file of files) {
    if (sources.length >= maxFiles) {
      truncated = true;
      skipped.push({path: file.url, reason: 'maxFiles 已达上限'});
      continue;
    }
    const bytes = Buffer.byteLength(file.content, 'utf8');
    if (bytes > maxFileBytes) {
      truncated = true;
      skipped.push({
        path: file.url,
        reason: `文件超过大小上限 (${bytes} > ${maxFileBytes})`,
      });
      continue;
    }
    if (totalBytes + bytes > maxTotalBytes) {
      truncated = true;
      skipped.push({path: file.url, reason: '总大小超过上限'});
      continue;
    }
    totalBytes += bytes;
    sources.push({
      url: file.url,
      name: uniqueName(sanitizeScriptName(file.url), usedNames),
      content: file.content,
      bytes,
    });
  }

  return {sources, skipped, truncated, totalBytes};
}
