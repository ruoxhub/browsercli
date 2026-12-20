/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */
import type {CodeFile} from '../../types/index.js';
import {logger} from '../../utils/logger.js';

export interface CollectedFileRegistryOptions {
  maxCollectedUrls?: number;
  maxFilesCacheSize?: number;
  maxFilesPerCollect?: number;
  maxResponseSize?: number;
  maxSingleFileSize?: number;
}

export const DEFAULT_COLLECTION_LIMITS = Object.freeze({
  maxCollectedUrls: 10_000,
  maxFilesCacheSize: 1_000,
  maxFilesPerCollect: 200,
  maxResponseSize: 512 * 1024,
  maxSingleFileSize: 200 * 1024,
});

function parseComboUrl(
  url: string,
):
  | {host: string; prefix: string; subPaths: string[]; subUrls: string[]}
  | undefined {
  let u: URL;
  try {
    u = new URL(url);
  } catch {
    return undefined;
  }
  const idx = u.pathname.indexOf('??');
  if (idx === -1 && !u.search.includes('??')) return undefined;
  if (idx === -1) return undefined;
  const prefix = u.pathname.slice(0, idx).replace(/^\/|\/$/g, '');
  const subPaths = u.pathname
    .slice(idx + 2)
    .split(',')
    .map(s => s.trim())
    .filter(Boolean);
  if (subPaths.length === 0) return undefined;
  return {
    host: u.host,
    prefix,
    subPaths,
    subUrls: subPaths.map(
      sub =>
        `${u.protocol}//${u.host}/${[prefix, sub].filter(Boolean).join('/')}`,
    ),
  };
}

export class CollectedFileRegistry {
  readonly collectedFilesCache = new Map<string, CodeFile>();
  private collectedUrls = new Set<string>();
  readonly MAX_COLLECTED_URLS: number;
  readonly MAX_FILES_CACHE_SIZE: number;
  readonly MAX_FILES_PER_COLLECT: number;
  readonly MAX_RESPONSE_SIZE: number;
  readonly MAX_SINGLE_FILE_SIZE: number;

  constructor(opts: CollectedFileRegistryOptions = {}) {
    this.MAX_COLLECTED_URLS =
      opts.maxCollectedUrls ?? DEFAULT_COLLECTION_LIMITS.maxCollectedUrls;
    this.MAX_FILES_CACHE_SIZE =
      opts.maxFilesCacheSize ?? DEFAULT_COLLECTION_LIMITS.maxFilesCacheSize;
    this.MAX_FILES_PER_COLLECT =
      opts.maxFilesPerCollect ?? DEFAULT_COLLECTION_LIMITS.maxFilesPerCollect;
    this.MAX_RESPONSE_SIZE =
      opts.maxResponseSize ?? DEFAULT_COLLECTION_LIMITS.maxResponseSize;
    this.MAX_SINGLE_FILE_SIZE =
      opts.maxSingleFileSize ?? DEFAULT_COLLECTION_LIMITS.maxSingleFileSize;
  }

  has(url: string): boolean {
    return this.collectedFilesCache.has(url) || this.collectedUrls.has(url);
  }
  hasUrl(url: string): boolean {
    return this.collectedUrls.has(url);
  }

  addUrl(url: string): void {
    this.collectedUrls.add(url);
    if (this.collectedUrls.size > this.MAX_COLLECTED_URLS) {
      const kept = Array.from(this.collectedUrls).slice(
        -Math.floor(this.MAX_COLLECTED_URLS / 2),
      );
      this.collectedUrls = new Set(kept);
    }
  }

  addFile(url: string, file: CodeFile): void {
    if (this.collectedFilesCache.size >= this.MAX_FILES_CACHE_SIZE) {
      const firstKey = this.collectedFilesCache.keys().next().value;
      if (firstKey) this.collectedFilesCache.delete(firstKey);
    }
    this.collectedFilesCache.set(url, file);
    this.addUrl(url);
  }

  getFile(url: string): CodeFile | undefined {
    return this.collectedFilesCache.get(url);
  }
  getAllFiles(): CodeFile[] {
    return Array.from(this.collectedFilesCache.values());
  }

  buildFileMetadata(
    truncated: boolean,
    originalSize: number,
    truncatedSize: number,
    url: string,
  ): Record<string, unknown> | undefined {
    const combo = parseComboUrl(url);
    if (!truncated && !combo) return undefined;
    return {
      ...(truncated ? {truncated: true, originalSize, truncatedSize} : {}),
      ...(combo
        ? {
            combo: true,
            comboHost: combo.host,
            comboPrefix: combo.prefix,
            subFiles: combo.subPaths,
            subUrls: combo.subUrls,
          }
        : {}),
    };
  }

  hasReachedFileLimit(currentCount: number): boolean {
    return currentCount >= this.MAX_FILES_PER_COLLECT;
  }
  clear(): void {
    this.collectedFilesCache.clear();
    this.collectedUrls.clear();
  }
  clearUrls(): void {
    this.collectedUrls.clear();
  }
  clearFiles(): number {
    const n = this.collectedFilesCache.size;
    this.collectedFilesCache.clear();
    return n;
  }
  getStats() {
    return {
      cacheSize: this.collectedFilesCache.size,
      urlCount: this.collectedUrls.size,
      maxCollectedUrls: this.MAX_COLLECTED_URLS,
    };
  }

  getCollectedFilesSummary() {
    return Array.from(this.collectedFilesCache.values()).map(f => ({
      url: f.url,
      size: f.size,
      type: f.type,
      truncated:
        typeof f.metadata?.truncated === 'boolean'
          ? f.metadata.truncated
          : undefined,
      originalSize:
        typeof f.metadata?.originalSize === 'number'
          ? f.metadata.originalSize
          : undefined,
    }));
  }

  getFileByUrl(url: string): CodeFile | null {
    const file = this.collectedFilesCache.get(url);
    if (!file) {
      logger.warn(`File not found: ${url}`);
      return null;
    }
    return file;
  }

  private takeWithinSizeLimit(
    files: CodeFile[],
    limit: number,
    maxTotalSize: number,
  ): {files: CodeFile[]; totalSize: number; truncated: boolean} {
    const picked: CodeFile[] = [];
    let totalSize = 0,
      truncated = false;
    for (let i = 0; i < files.length && i < limit; i++) {
      const file = files[i];
      if (file && totalSize + file.size <= maxTotalSize) {
        picked.push(file);
        totalSize += file.size;
      } else {
        truncated = true;
        break;
      }
    }
    return {files: picked, totalSize, truncated};
  }

  getFilesByPattern(
    pattern: string,
    limit = 20,
    maxTotalSize: number = this.MAX_RESPONSE_SIZE,
  ) {
    if (this.collectedFilesCache.size === 0) {
      return {
        files: [],
        totalSize: 0,
        matched: 0,
        returned: 0,
        truncated: false,
        warning: '脚本缓存为空。请先调用 collect_code 收集脚本后再搜索。',
      };
    }
    let regex: RegExp;
    try {
      regex = new RegExp(pattern);
    } catch {
      return {
        files: [],
        totalSize: 0,
        matched: 0,
        returned: 0,
        truncated: false,
        error: 'INVALID_PATTERN',
        message: `无效的正则表达式: ${pattern}`,
      };
    }
    const matched = Array.from(this.collectedFilesCache.values()).filter(f =>
      regex.test(f.url),
    );
    const {files, totalSize, truncated} = this.takeWithinSizeLimit(
      matched,
      limit,
      maxTotalSize,
    );
    return {
      files,
      totalSize,
      matched: matched.length,
      returned: files.length,
      truncated,
    };
  }

  getTopPriorityFiles(
    topN = 10,
    maxTotalSize: number = this.MAX_RESPONSE_SIZE,
  ) {
    const all = Array.from(this.collectedFilesCache.values());
    const ranked = all
      .map(file => ({file, score: this.calculatePriorityScore(file)}))
      .sort((a, b) => b.score - a.score)
      .map(x => x.file);
    const {files, totalSize} = this.takeWithinSizeLimit(
      ranked,
      topN,
      maxTotalSize,
    );
    return {files, totalSize, totalFiles: all.length};
  }

  private calculatePriorityScore(file: CodeFile): number {
    let score = file.type === 'inline' ? 10 : file.type === 'external' ? 5 : 0;
    score +=
      file.size < 10_240
        ? 15
        : file.size < 51_200
          ? 10
          : file.size > 204_800
            ? -10
            : 0;
    const url = file.url.toLowerCase();
    if (/main|index|app/.test(url)) score += 20;
    if (/crypto|encrypt|sign/.test(url)) score += 30;
    if (/api|request|ajax/.test(url)) score += 25;
    if (/core|common|util/.test(url)) score += 15;
    if (/vendor|lib|jquery|react/.test(url)) score -= 20;
    if (/node_modules|bundle/.test(url)) score -= 30;
    return score;
  }
}
