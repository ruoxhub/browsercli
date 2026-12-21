/**
 * @license
 * Copyright 2026 Browser-CLI
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  decodeParsedPng,
  estimatePngWorkingBytes,
  parsePngChunks,
  type DecodedPng,
} from './png.js';

export const DEFAULT_MAX_MEMORY_BYTES = 256 * 1024 * 1024;
export const MAX_COMPARE_REGIONS = 64;

export interface ScreenshotRegionInput {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface ScreenshotCompareOptions {
  /** 任一 RGBA 通道差值大于该阈值才算变化像素（默认 0） */
  channelThreshold?: number;
  /** 可选区域列表（整图坐标，最多 MAX_COMPARE_REGIONS 个） */
  regions?: ScreenshotRegionInput[];
  /** 解码工作内存预算（默认 256 MiB） */
  maxMemoryBytes?: number;
}

export interface ChangedBounds {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface RegionDiff {
  index: number;
  status: 'ok' | 'out_of_bounds';
  bounds: ScreenshotRegionInput;
  clippedBounds?: ScreenshotRegionInput;
  totalPixels: number;
  changedPixels: number;
  ratio: number;
  maxDelta: number;
}

export interface ScreenshotCompareResult {
  sameDimensions: boolean;
  dimensions: {
    before: {width: number; height: number; channels: number};
    after: {width: number; height: number; channels: number};
  };
  width: number;
  height: number;
  channelThreshold: number;
  totalPixels: number;
  changedPixels: number;
  ratio: number;
  maxDelta: number;
  changedBounds: ChangedBounds | null;
  regions: RegionDiff[];
  memory: {
    budgetBytes: number;
    estimatedBytes: number;
  };
}

export class ScreenshotCompareError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ScreenshotCompareError';
  }
}

function pixelDeltaAt(
  before: DecodedPng,
  after: DecodedPng,
  x: number,
  y: number,
): number {
  const bOff = (y * before.width + x) * before.channels;
  const aOff = (y * after.width + x) * after.channels;
  const bd = before.data;
  const ad = after.data;
  const dr = Math.abs(bd[bOff] - ad[aOff]);
  const dg = Math.abs(bd[bOff + 1] - ad[aOff + 1]);
  const db = Math.abs(bd[bOff + 2] - ad[aOff + 2]);
  const ba = before.channels === 4 ? bd[bOff + 3] : 255;
  const aa = after.channels === 4 ? ad[aOff + 3] : 255;
  const da = Math.abs(ba - aa);
  let max = dr > dg ? dr : dg;
  if (db > max) max = db;
  if (da > max) max = da;
  return max;
}

interface RegionTracker {
  index: number;
  bounds: ScreenshotRegionInput;
  clipped: ScreenshotRegionInput | null;
  x1: number;
  y1: number;
  x2: number;
  y2: number;
  totalPixels: number;
  changedPixels: number;
  maxDelta: number;
}

function clipRegion(
  region: ScreenshotRegionInput,
  width: number,
  height: number,
): ScreenshotRegionInput | null {
  const x1 = Math.max(0, Math.floor(region.x));
  const y1 = Math.max(0, Math.floor(region.y));
  const x2 = Math.min(width, Math.floor(region.x + region.width));
  const y2 = Math.min(height, Math.floor(region.y + region.height));
  if (x2 <= x1 || y2 <= y1) return null;
  return {x: x1, y: y1, width: x2 - x1, height: y2 - y1};
}

/**
 * 比较两张 PNG 的像素差异。先完成头解析与内存准入，再单次扫描累计整图与各区域统计。
 * 尺寸不一致时按两图并集统计，非重叠像素计为变化像素。
 */
export function compareScreenshotBuffers(
  beforeBuffer: Buffer,
  afterBuffer: Buffer,
  options: ScreenshotCompareOptions = {},
): ScreenshotCompareResult {
  const channelThreshold = options.channelThreshold ?? 0;
  if (
    !Number.isFinite(channelThreshold) ||
    channelThreshold < 0 ||
    channelThreshold > 255
  ) {
    throw new ScreenshotCompareError('channelThreshold 必须在 0..255 之间');
  }
  const maxMemoryBytes = options.maxMemoryBytes ?? DEFAULT_MAX_MEMORY_BYTES;
  if (!Number.isFinite(maxMemoryBytes) || maxMemoryBytes <= 0) {
    throw new ScreenshotCompareError('maxMemoryBytes 必须为正整数');
  }
  const requested = options.regions ?? [];
  if (requested.length > MAX_COMPARE_REGIONS) {
    throw new ScreenshotCompareError(
      `regions 数量超出上限（最多 ${MAX_COMPARE_REGIONS} 个，当前 ${requested.length} 个）`,
    );
  }

  const beforeParsed = parsePngChunks(beforeBuffer);
  const afterParsed = parsePngChunks(afterBuffer);
  const estimatedBytes =
    estimatePngWorkingBytes(beforeParsed.header) +
    estimatePngWorkingBytes(afterParsed.header);
  if (
    !Number.isSafeInteger(estimatedBytes) ||
    estimatedBytes > maxMemoryBytes
  ) {
    throw new ScreenshotCompareError(
      `截图解码超出内存预算：预计需要 ${(
        estimatedBytes /
        (1024 * 1024)
      ).toFixed(
        1,
      )} MiB，预算 ${(maxMemoryBytes / (1024 * 1024)).toFixed(1)} MiB`,
    );
  }

  const before = decodeParsedPng(beforeParsed);
  const after = decodeParsedPng(afterParsed);
  const overlapWidth = Math.min(before.width, after.width);
  const unionWidth = Math.max(before.width, after.width);
  const unionHeight = Math.max(before.height, after.height);
  const sameDimensions =
    before.width === after.width && before.height === after.height;

  const trackers: RegionTracker[] = requested.map((region, index) => {
    const clipped = clipRegion(region, unionWidth, unionHeight);
    return {
      index,
      bounds: region,
      clipped,
      x1: clipped ? clipped.x : 0,
      y1: clipped ? clipped.y : 0,
      x2: clipped ? clipped.x + clipped.width : 0,
      y2: clipped ? clipped.y + clipped.height : 0,
      totalPixels: 0,
      changedPixels: 0,
      maxDelta: 0,
    };
  });
  const activeTrackers = trackers.filter(tracker => tracker.clipped !== null);

  let totalPixels = 0;
  let changedPixels = 0;
  let maxDelta = 0;
  let minX = Number.POSITIVE_INFINITY;
  let minY = Number.POSITIVE_INFINITY;
  let maxX = -1;
  let maxY = -1;

  for (let y = 0; y < unionHeight; y++) {
    const inBeforeY = y < before.height;
    const inAfterY = y < after.height;
    if (!inBeforeY && !inAfterY) continue;

    const overlapRowEndX = inBeforeY && inAfterY ? overlapWidth : 0;
    const rowMaxX =
      inBeforeY && inAfterY
        ? unionWidth
        : inBeforeY
          ? before.width
          : after.width;

    const rowTrackers: RegionTracker[] = [];
    for (const tracker of activeTrackers) {
      if (y >= tracker.y1 && y < tracker.y2) {
        rowTrackers.push(tracker);
      }
    }

    for (let x = 0; x < rowMaxX; x++) {
      let delta: number;
      let isChanged: boolean;
      if (x < overlapRowEndX) {
        delta = pixelDeltaAt(before, after, x, y);
        isChanged = delta > channelThreshold;
      } else {
        delta = 255;
        isChanged = true;
      }

      totalPixels += 1;
      if (delta > maxDelta) maxDelta = delta;
      if (isChanged) {
        changedPixels += 1;
        if (x < minX) minX = x;
        if (y < minY) minY = y;
        if (x > maxX) maxX = x;
        if (y > maxY) maxY = y;
      }

      for (const tracker of rowTrackers) {
        if (x >= tracker.x1 && x < tracker.x2) {
          tracker.totalPixels += 1;
          if (delta > tracker.maxDelta) tracker.maxDelta = delta;
          if (isChanged) tracker.changedPixels += 1;
        }
      }
    }
  }

  const ratio = totalPixels > 0 ? changedPixels / totalPixels : 0;
  const changedBounds: ChangedBounds | null =
    changedPixels > 0
      ? {
          x: minX,
          y: minY,
          width: maxX - minX + 1,
          height: maxY - minY + 1,
        }
      : null;

  const regions: RegionDiff[] = trackers.map(tracker => {
    if (!tracker.clipped || tracker.totalPixels === 0) {
      return {
        index: tracker.index,
        status: 'out_of_bounds',
        bounds: tracker.bounds,
        totalPixels: 0,
        changedPixels: 0,
        ratio: 0,
        maxDelta: 0,
      };
    }
    return {
      index: tracker.index,
      status: 'ok',
      bounds: tracker.bounds,
      clippedBounds: tracker.clipped,
      totalPixels: tracker.totalPixels,
      changedPixels: tracker.changedPixels,
      ratio: tracker.changedPixels / tracker.totalPixels,
      maxDelta: tracker.maxDelta,
    };
  });

  return {
    sameDimensions,
    dimensions: {
      before: {
        width: before.width,
        height: before.height,
        channels: before.channels,
      },
      after: {
        width: after.width,
        height: after.height,
        channels: after.channels,
      },
    },
    width: unionWidth,
    height: unionHeight,
    channelThreshold,
    totalPixels,
    changedPixels,
    ratio,
    maxDelta,
    changedBounds,
    regions,
    memory: {budgetBytes: maxMemoryBytes, estimatedBytes},
  };
}
