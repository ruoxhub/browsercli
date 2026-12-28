/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */
import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import {setImmediate as waitForImmediate} from 'node:timers/promises';

import type {CodeFile, CollectCodeResult} from '../../types/index.js';
import {logger} from '../../utils/logger.js';
import {resolveDefaultCodeCacheDir} from '../../utils/projectPaths.js';

export interface CacheEntry {
  url: string;
  files: CodeFile[];
  totalSize: number;
  collectTime: number;
  timestamp: number;
  hash?: string;
}
export interface CacheOptions {
  cacheDir?: string;
  maxAge?: number;
  maxSize?: number;
}

export class CodeCache {
  private cacheDir: string;
  private maxAge: number;
  private maxSize: number;
  private memoryCache = new Map<string, CacheEntry>();
  private readonly MAX_MEMORY_CACHE_SIZE = 100;

  constructor(options: CacheOptions = {}) {
    this.cacheDir =
      options.cacheDir || resolveDefaultCodeCacheDir(import.meta.url);
    this.maxAge = options.maxAge || 24 * 60 * 60 * 1000;
    this.maxSize = options.maxSize || 100 * 1024 * 1024;
  }

  async init(): Promise<void> {
    try {
      await fs.mkdir(this.cacheDir, {recursive: true});
    } catch (e) {
      logger.error('Failed to initialize cache directory:', e);
    }
  }

  private generateKey(url: string, options?: Record<string, unknown>): string {
    return crypto
      .createHash('md5')
      .update(JSON.stringify({url, options}))
      .digest('hex');
  }

  private getCachePath(key: string): string {
    return path.join(this.cacheDir, `${key}.json`);
  }
  private isExpired(entry: CacheEntry): boolean {
    return Date.now() - entry.timestamp > this.maxAge;
  }
  private toResult(entry: CacheEntry): CollectCodeResult {
    return {
      files: entry.files,
      dependencies: {nodes: [], edges: []},
      totalSize: entry.totalSize,
      collectTime: entry.collectTime,
    };
  }

  async get(
    url: string,
    options?: Record<string, unknown>,
  ): Promise<CollectCodeResult | null> {
    const key = this.generateKey(url, options);
    const mem = this.memoryCache.get(key);
    if (mem) {
      if (!this.isExpired(mem)) return this.toResult(mem);
      this.memoryCache.delete(key);
    }
    try {
      const cachePath = this.getCachePath(key);
      const entry: CacheEntry = JSON.parse(
        await fs.readFile(cachePath, 'utf-8'),
      );
      if (this.isExpired(entry)) {
        await fs.unlink(cachePath);
        return null;
      }
      this.memoryCache.set(key, entry);
      return this.toResult(entry);
    } catch {
      return null;
    }
  }

  async set(
    url: string,
    result: CollectCodeResult,
    options?: Record<string, unknown>,
  ): Promise<void> {
    const key = this.generateKey(url, options);
    const entry: CacheEntry = {
      url,
      files: result.files,
      totalSize: result.totalSize,
      collectTime: result.collectTime,
      timestamp: Date.now(),
    };
    this.memoryCache.set(key, entry);
    if (this.memoryCache.size > this.MAX_MEMORY_CACHE_SIZE) {
      const firstKey = this.memoryCache.keys().next().value;
      if (firstKey) this.memoryCache.delete(firstKey);
    }
    try {
      await fs.writeFile(
        this.getCachePath(key),
        JSON.stringify(entry, null, 2),
        'utf-8',
      );
    } catch (e) {
      logger.error('Failed to save cache:', e);
    }
    await this.cleanup();
  }

  async cleanup(): Promise<void> {
    try {
      const entries: Array<{file: string; mtime: number; size: number}> = [];
      let totalSize = 0;
      for (const f of await fs.readdir(this.cacheDir)) {
        if (!f.endsWith('.json')) continue;
        const fp = path.join(this.cacheDir, f),
          st = await fs.stat(fp);
        totalSize += st.size;
        entries.push({file: fp, mtime: st.mtime.getTime(), size: st.size});
      }
      if (totalSize > this.maxSize) {
        entries.sort((a, b) => a.mtime - b.mtime);
        let removed = 0;
        for (const e of entries) {
          if (totalSize - removed <= this.maxSize * 0.8) break;
          await fs.unlink(e.file);
          removed += e.size;
        }
      }
    } catch (e) {
      logger.error('Failed to cleanup cache:', e);
    }
  }

  async clear(): Promise<void> {
    try {
      this.memoryCache.clear();
      for (const f of await fs.readdir(this.cacheDir))
        if (f.endsWith('.json')) await fs.unlink(path.join(this.cacheDir, f));
    } catch (e) {
      logger.error('Failed to clear cache:', e);
    }
  }

  async getStats(): Promise<{
    memoryEntries: number;
    diskEntries: number;
    totalSize: number;
  }> {
    try {
      let totalSize = 0,
        diskEntries = 0;
      for (const f of await fs.readdir(this.cacheDir)) {
        if (!f.endsWith('.json')) continue;
        totalSize += (await fs.stat(path.join(this.cacheDir, f))).size;
        diskEntries++;
      }
      return {memoryEntries: this.memoryCache.size, diskEntries, totalSize};
    } catch {
      return {
        memoryEntries: this.memoryCache.size,
        diskEntries: 0,
        totalSize: 0,
      };
    }
  }

  async warmup(urls: string[]): Promise<void> {
    for (const url of urls) await this.get(url);
  }

  async searchInCache(
    query: string,
    options?: {caseSensitive?: boolean; isRegex?: boolean; urlFilter?: string},
  ): Promise<
    Array<{
      scriptId: string;
      url?: string;
      lineNumber: number;
      lineContent: string;
    }>
  > {
    const {caseSensitive = false, isRegex = false, urlFilter} = options ?? {};
    const results: Array<{
      scriptId: string;
      url?: string;
      lineNumber: number;
      lineContent: string;
    }> = [];
    let pattern: RegExp;
    try {
      pattern = new RegExp(
        isRegex ? query : query.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'),
        caseSensitive ? '' : 'i',
      );
    } catch {
      return results;
    }

    const seenPositions = new Set<string>();
    const searchEntry = async (files: CodeFile[], entryUrl?: string) => {
      for (const file of files) {
        const fileUrl = file.url ?? entryUrl ?? '';
        if (
          urlFilter &&
          !fileUrl.toLowerCase().includes(urlFilter.toLowerCase())
        )
          continue;
        const content =
          (file as unknown as {content?: string; source?: string}).content ??
          (file as unknown as {source?: string}).source ??
          '';
        if (!content) continue;
        const lines = content.split('\n');
        for (let i = 0; i < lines.length; i++) {
          if (pattern.test(lines[i]!)) {
            const scriptId = fileUrl || `cache:line:${i}`;
            const dedupeKey = `${scriptId}\0${i}`;
            if (!seenPositions.has(dedupeKey)) {
              seenPositions.add(dedupeKey);
              results.push({
                scriptId,
                url: fileUrl || undefined,
                lineNumber: i,
                lineContent: lines[i]!,
              });
            }
          }
          if ((i + 1) % 250 === 0) await waitForImmediate();
        }
        await waitForImmediate();
      }
    };

    for (const entry of this.memoryCache.values())
      await searchEntry(entry.files, entry.url);
    try {
      for (const f of await fs.readdir(this.cacheDir)) {
        if (!f.endsWith('.json')) continue;
        try {
          const entry: CacheEntry = JSON.parse(
            await fs.readFile(path.join(this.cacheDir, f), 'utf-8'),
          );
          if (!this.isExpired(entry)) await searchEntry(entry.files, entry.url);
        } catch {
          /* skip corrupt cache */
        }
      }
    } catch {
      /* ignore disk search errors */
    }
    return results;
  }
}
