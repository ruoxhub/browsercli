/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */
/* eslint-disable @typescript-eslint/no-explicit-any */

import {logger} from './logger.js';
import {safeStringify} from './safeJson.js';

export interface DataSummary {
  type: string;
  size: number;
  sizeKB: string;
  preview: string;
  structure?: {keys?: string[]; methods?: string[]; properties?: string[]; length?: number};
}

export interface DetailedDataResponse {
  summary: DataSummary;
  detailId: string;
  hint: string;
  expiresAt: number;
}

interface CacheEntry {
  data: any;
  expiresAt: number;
  createdAt: number;
  lastAccessedAt: number;
  accessCount: number;
  size: number;
}

export class DetailedDataManager {
  private static instance: DetailedDataManager;
  private static cleanupTimer?: NodeJS.Timeout;
  private cache = new Map<string, CacheEntry>();

  private readonly DEFAULT_TTL = 30 * 60 * 1000;
  private readonly MAX_TTL = 60 * 60 * 1000;
  private readonly MAX_CACHE_SIZE = 100;
  private readonly AUTO_EXTEND_ON_ACCESS = true;
  private readonly EXTEND_DURATION = 15 * 60 * 1000;

  private constructor() {
    if (!DetailedDataManager.cleanupTimer) {
      DetailedDataManager.cleanupTimer = setInterval(() => {
        const now = Date.now();
        for (const [id, e] of this.cache) if (now > e.expiresAt) this.cache.delete(id);
      }, 5 * 60 * 1000);
      DetailedDataManager.cleanupTimer.unref();
    }
  }

  static destroy(): void {
    if (DetailedDataManager.cleanupTimer) { clearInterval(DetailedDataManager.cleanupTimer); DetailedDataManager.cleanupTimer = undefined; }
    if (DetailedDataManager.instance) { DetailedDataManager.instance.cache.clear(); DetailedDataManager.instance = undefined as any; }
  }

  static getInstance(): DetailedDataManager { return (this.instance ??= new DetailedDataManager()); }

  smartHandle(data: any, threshold = 50 * 1024): any {
    const jsonStr = safeStringify(data);
    if (jsonStr.length <= threshold) return data;
    const detailId = this.store(data);
    const summary: DataSummary = {
      type: Array.isArray(data) ? 'array' : typeof data,
      size: jsonStr.length,
      sizeKB: (jsonStr.length / 1024).toFixed(1) + 'KB',
      preview: jsonStr.substring(0, 200) + (jsonStr.length > 200 ? '...' : ''),
    };
    if (typeof data === 'object' && data !== null) {
      const keys = Object.keys(data);
      summary.structure = Array.isArray(data)
        ? {keys: keys.slice(0, 50), length: data.length}
        : {keys: keys.slice(0, 50), methods: keys.filter(k => typeof data[k] === 'function').slice(0, 30), properties: keys.filter(k => typeof data[k] !== 'function').slice(0, 30)};
    }
    return {
      summary, detailId, expiresAt: Date.now() + this.DEFAULT_TTL,
      hint: `⚠️ Data too large. Use get_detailed_data("${detailId}") to retrieve full data, or get_detailed_data("${detailId}", path="key.subkey") for specific part.`,
    } satisfies DetailedDataResponse;
  }

  store(data: any, customTTL?: number): string {
    if (this.cache.size >= this.MAX_CACHE_SIZE) {
      let oldestId: string | undefined;
      let oldestAt = Infinity;
      for (const [id, e] of this.cache) if (e.lastAccessedAt < oldestAt) { oldestAt = e.lastAccessedAt; oldestId = id; }
      if (oldestId) this.cache.delete(oldestId);
    }
    const now = Date.now();
    const detailId = `detail_${now}_${Math.random().toString(36).substring(2, 9)}`;
    this.cache.set(detailId, {data, expiresAt: now + (customTTL || this.DEFAULT_TTL), createdAt: now, lastAccessedAt: now, accessCount: 0, size: safeStringify(data).length});
    return detailId;
  }

  retrieve(detailId: string, path?: string): any {
    const cached = this.cache.get(detailId);
    if (!cached) throw new Error(`DetailId not found or expired: ${detailId}`);
    const now = Date.now();
    if (now > cached.expiresAt) { this.cache.delete(detailId); throw new Error(`DetailId expired: ${detailId}`); }
    cached.lastAccessedAt = now;
    cached.accessCount++;
    if (this.AUTO_EXTEND_ON_ACCESS && cached.expiresAt - now < 5 * 60 * 1000) {
      cached.expiresAt = Math.min(now + this.EXTEND_DURATION, now + this.MAX_TTL);
    }
    if (!path) return cached.data;
    let cur = cached.data;
    for (const key of path.split('.')) {
      if (cur === null || cur === undefined) throw new Error(`Path not found: ${path} (stopped at ${key})`);
      cur = cur[key];
    }
    return cur;
  }

  extend(detailId: string, additionalTime?: number): void {
    const cached = this.cache.get(detailId);
    if (!cached) throw new Error(`DetailId not found: ${detailId}`);
    const now = Date.now();
    if (now > cached.expiresAt) throw new Error(`DetailId already expired: ${detailId}`);
    cached.expiresAt = Math.min(cached.expiresAt + (additionalTime || this.EXTEND_DURATION), now + this.MAX_TTL);
  }

  getStats() {
    let totalSize = 0;
    let totalAccess = 0;
    for (const e of this.cache.values()) { totalSize += e.size; totalAccess += e.accessCount; }
    return {
      cacheSize: this.cache.size, maxCacheSize: this.MAX_CACHE_SIZE,
      defaultTTLSeconds: this.DEFAULT_TTL / 1000, maxTTLSeconds: this.MAX_TTL / 1000,
      totalSizeKB: (totalSize / 1024).toFixed(1),
      avgAccessCount: this.cache.size > 0 ? (totalAccess / this.cache.size).toFixed(1) : '0',
      autoExtendEnabled: this.AUTO_EXTEND_ON_ACCESS, extendDurationSeconds: this.EXTEND_DURATION / 1000,
    };
  }

  getDetailedStats() {
    const now = Date.now();
    return [...this.cache.entries()]
      .map(([id, e]) => ({
        detailId: id, sizeKB: (e.size / 1024).toFixed(1),
        createdAt: new Date(e.createdAt).toISOString(), lastAccessedAt: new Date(e.lastAccessedAt).toISOString(),
        expiresAt: new Date(e.expiresAt).toISOString(), remainingSeconds: Math.max(0, Math.floor((e.expiresAt - now) / 1000)),
        accessCount: e.accessCount, isExpired: now > e.expiresAt,
      }))
      .sort((a, b) => new Date(b.lastAccessedAt).getTime() - new Date(a.lastAccessedAt).getTime());
  }

  clear(): void { this.cache.clear(); logger.info('Cleared all detailed data cache'); }
}
