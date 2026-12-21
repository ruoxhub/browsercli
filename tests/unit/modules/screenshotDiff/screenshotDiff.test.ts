/**
 * @license
 * Copyright 2026 Browser-CLI
 * SPDX-License-Identifier: Apache-2.0
 */

import assert from 'node:assert';
import {mkdtemp, rm, writeFile} from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {describe, it} from 'node:test';
import {deflateSync, crc32} from 'node:zlib';

import {
  compareScreenshotBuffers,
  MAX_COMPARE_REGIONS,
  ScreenshotCompareError,
} from '../../../../src/modules/screenshotDiff/compare.js';
import {
  decodePng,
  getPixelRgba,
  parsePngHeader,
  PngFormatError,
  estimatePngWorkingBytes,
} from '../../../../src/modules/screenshotDiff/png.js';
import {compareScreenshotsTool} from '../../../../src/tools/screenshot_compare.js';
import {ErrorCodes, ToolError} from '../../../../src/utils/errors.js';

const PNG_SIG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

function makeChunk(type: string, data: Buffer): Buffer {
  const length = Buffer.alloc(4);
  length.writeUInt32BE(data.length, 0);
  const typeBuf = Buffer.from(type, 'ascii');
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(Buffer.concat([typeBuf, data])) >>> 0, 0);
  return Buffer.concat([length, typeBuf, data, crc]);
}

interface MakePngOptions {
  width: number;
  height: number;
  colorType?: 2 | 6;
  bitDepth?: number;
  interlace?: number;
  /** 每像素 RGBA（colorType 2 时忽略 alpha） */
  pixel: (x: number, y: number) => [number, number, number, number];
  /** 行滤波类型，按行循环使用 */
  filters?: number[];
}

function makePng(options: MakePngOptions): Buffer {
  const {width, height} = options;
  const colorType = options.colorType ?? 6;
  const channels = colorType === 6 ? 4 : 3;
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = options.bitDepth ?? 8;
  ihdr[9] = colorType;
  ihdr[10] = 0;
  ihdr[11] = 0;
  ihdr[12] = options.interlace ?? 0;

  const rowBytes = width * channels;
  const raw = Buffer.alloc(height * (1 + rowBytes));
  let offset = 0;
  let prevSourceRow: Buffer | null = null;
  for (let y = 0; y < height; y++) {
    const filter = options.filters
      ? options.filters[y % options.filters.length]
      : 0;
    raw[offset++] = filter;
    const sourceRow = Buffer.alloc(rowBytes);
    for (let x = 0; x < width; x++) {
      const [r, g, b, a] = options.pixel(x, y);
      sourceRow[x * channels] = r;
      sourceRow[x * channels + 1] = g;
      sourceRow[x * channels + 2] = b;
      if (channels === 4) sourceRow[x * channels + 3] = a;
    }
    for (let i = 0; i < rowBytes; i++) {
      const cur = sourceRow[i];
      const left = i >= channels ? sourceRow[i - channels] : 0;
      const up = prevSourceRow ? prevSourceRow[i] : 0;
      const upLeft =
        prevSourceRow && i >= channels ? prevSourceRow[i - channels] : 0;
      let encoded: number;
      switch (filter) {
        case 0:
          encoded = cur;
          break;
        case 1:
          encoded = cur - left;
          break;
        case 2:
          encoded = cur - up;
          break;
        case 3:
          encoded = cur - Math.floor((left + up) / 2);
          break;
        case 4: {
          const p = left + up - upLeft;
          const pa = Math.abs(p - left);
          const pb = Math.abs(p - up);
          const pc = Math.abs(p - upLeft);
          const predictor =
            pa <= pb && pa <= pc ? left : pb <= pc ? up : upLeft;
          encoded = cur - predictor;
          break;
        }
        default:
          encoded = cur;
      }
      raw[offset++] = encoded & 0xff;
    }
    prevSourceRow = sourceRow;
  }
  return Buffer.concat([
    PNG_SIG,
    makeChunk('IHDR', ihdr),
    makeChunk('IDAT', deflateSync(raw)),
    makeChunk('IEND', Buffer.alloc(0)),
  ]);
}

describe('minimal PNG decoder', () => {
  it('decodes 8-bit RGB and RGBA non-interlaced PNGs', () => {
    const rgb = makePng({
      width: 2,
      height: 2,
      colorType: 2,
      pixel: (x, y) => [x * 10, y * 20, 30, 255],
    });
    const rgbHeader = parsePngHeader(rgb);
    assert.equal(rgbHeader.channels, 3);
    const decodedRgb = decodePng(rgb);
    assert.deepEqual(getPixelRgba(decodedRgb, 1, 1), [10, 20, 30, 255]);

    const rgba = makePng({
      width: 2,
      height: 1,
      colorType: 6,
      pixel: x => [1, 2, 3, x === 0 ? 128 : 200],
    });
    const decodedRgba = decodePng(rgba);
    assert.deepEqual(getPixelRgba(decodedRgba, 0, 0), [1, 2, 3, 128]);
    assert.deepEqual(getPixelRgba(decodedRgba, 1, 0), [1, 2, 3, 200]);
    assert.ok(estimatePngWorkingBytes(rgbaHeader(rgba)) > 0);
  });

  it('decodes all five PNG row filter types', () => {
    for (const filter of [0, 1, 2, 3, 4]) {
      const png = makePng({
        width: 4,
        height: 3,
        colorType: 6,
        filters: [filter],
        pixel: (x, y) => [
          (x * 37 + y * 11) % 256,
          (x + y * 50) % 256,
          (x * y * 7) % 256,
          255,
        ],
      });
      const decoded = decodePng(png);
      assert.deepEqual(
        getPixelRgba(decoded, 3, 2),
        [(3 * 37 + 2 * 11) % 256, (3 + 2 * 50) % 256, (3 * 2 * 7) % 256, 255],
        `filter ${filter}`,
      );
    }
  });

  it('rejects unsupported PNG variants and invalid input', () => {
    assert.throws(
      () => parsePngHeader(Buffer.from('not a png')),
      PngFormatError,
    );
    assert.throws(
      () =>
        parsePngHeader(
          makePng({
            width: 1,
            height: 1,
            bitDepth: 16,
            pixel: () => [0, 0, 0, 255],
          }),
        ),
      /位深/,
    );
    assert.throws(
      () =>
        parsePngHeader(
          makePng({
            width: 1,
            height: 1,
            interlace: 1,
            pixel: () => [0, 0, 0, 255],
          }),
        ),
      /隔行/,
    );
    const paletteIhdr = Buffer.alloc(13);
    paletteIhdr.writeUInt32BE(1, 0);
    paletteIhdr.writeUInt32BE(1, 4);
    paletteIhdr[8] = 8;
    paletteIhdr[9] = 3;
    const palettePng = Buffer.concat([
      PNG_SIG,
      makeChunk('IHDR', paletteIhdr),
      makeChunk('IDAT', deflateSync(Buffer.alloc(2))),
      makeChunk('IEND', Buffer.alloc(0)),
    ]);
    assert.throws(() => parsePngHeader(palettePng), /颜色类型/);
  });

  it('rejects IDAT decompression bombs and mismatched inflated lengths', () => {
    const ihdr = Buffer.alloc(13);
    ihdr.writeUInt32BE(1, 0);
    ihdr.writeUInt32BE(1, 4);
    ihdr[8] = 8;
    ihdr[9] = 6; // RGBA -> expected inflated length = 1 * (1 + 4) = 5

    // Decompresses to 100 KiB for a 1x1 PNG (bomb)
    const bombPng = Buffer.concat([
      PNG_SIG,
      makeChunk('IHDR', ihdr),
      makeChunk('IDAT', deflateSync(Buffer.alloc(100 * 1024))),
      makeChunk('IEND', Buffer.alloc(0)),
    ]);
    assert.throws(() => decodePng(bombPng), PngFormatError);

    // Decompresses to fewer bytes than expected (3 < 5)
    const shortPng = Buffer.concat([
      PNG_SIG,
      makeChunk('IHDR', ihdr),
      makeChunk('IDAT', deflateSync(Buffer.alloc(3))),
      makeChunk('IEND', Buffer.alloc(0)),
    ]);
    assert.throws(() => decodePng(shortPng), PngFormatError);
  });
});

function rgbaHeader(buf: Buffer) {
  return parsePngHeader(buf);
}

describe('screenshot comparison', () => {
  const base = makePng({
    width: 4,
    height: 4,
    pixel: (x, y) =>
      x === 0 && y === 0 ? [10, 10, 10, 255] : [20, 30, 40, 255],
  });

  it('reports zero differences for identical screenshots', () => {
    const result = compareScreenshotBuffers(base, base);
    assert.equal(result.sameDimensions, true);
    assert.equal(result.changedPixels, 0);
    assert.equal(result.ratio, 0);
    assert.equal(result.changedBounds, null);
    assert.equal(result.totalPixels, 16);
  });

  it('locates changed bounds and honors channelThreshold', () => {
    const changed = makePng({
      width: 4,
      height: 4,
      pixel: (x, y) => {
        if (x === 0 && y === 0) return [10, 10, 10, 255];
        if (x === 2 && y === 1) return [120, 30, 40, 255];
        return [20, 30, 40, 255];
      },
    });
    const result = compareScreenshotBuffers(base, changed);
    assert.equal(result.changedPixels, 1);
    assert.deepEqual(result.changedBounds, {x: 2, y: 1, width: 1, height: 1});
    assert.equal(result.maxDelta, 100);

    const withThreshold = compareScreenshotBuffers(base, changed, {
      channelThreshold: 150,
    });
    assert.equal(withThreshold.changedPixels, 0);
    assert.equal(withThreshold.maxDelta, 100);

    const withRegionThreshold = compareScreenshotBuffers(base, changed, {
      channelThreshold: 150,
      regions: [{x: 2, y: 1, width: 1, height: 1}],
    });
    assert.equal(withRegionThreshold.regions[0].changedPixels, 0);
    assert.equal(withRegionThreshold.regions[0].maxDelta, 100);
  });

  it('computes per-region diffs including out-of-bounds regions', () => {
    const changed = makePng({
      width: 4,
      height: 4,
      pixel: (x, y) => {
        if (x >= 2 && y >= 2) return [200, 200, 200, 255];
        if (x === 0 && y === 0) return [10, 10, 10, 255];
        return [20, 30, 40, 255];
      },
    });
    const result = compareScreenshotBuffers(base, changed, {
      regions: [
        {x: 0, y: 0, width: 2, height: 2},
        {x: 2, y: 2, width: 2, height: 2},
        {x: 10, y: 10, width: 2, height: 2},
      ],
    });
    assert.equal(result.regions.length, 3);
    assert.equal(result.regions[0].status, 'ok');
    assert.equal(result.regions[0].changedPixels, 0);
    assert.equal(result.regions[1].changedPixels, 4);
    assert.equal(result.regions[1].ratio, 1);
    assert.equal(result.regions[2].status, 'out_of_bounds');
  });

  it('detects dimension mismatch and counts non-overlapping pixels in union', () => {
    const smaller = makePng({
      width: 2,
      height: 2,
      pixel: () => [20, 30, 40, 255],
    });
    const result = compareScreenshotBuffers(base, smaller);
    assert.equal(result.sameDimensions, false);
    assert.equal(result.width, 4);
    assert.equal(result.height, 4);
    assert.equal(result.totalPixels, 16);
    // (0,0) differs in overlap + 12 non-overlapping pixels = 13
    assert.equal(result.changedPixels, 13);
    assert.equal(result.ratio, 13 / 16);
    assert.deepEqual(result.changedBounds, {x: 0, y: 0, width: 4, height: 4});

    // Identical overlap but different sizes must NOT report 0 changedPixels
    const uniformBig = makePng({
      width: 4,
      height: 4,
      pixel: () => [20, 30, 40, 255],
    });
    const sameOverlapDiffSize = compareScreenshotBuffers(uniformBig, smaller);
    assert.equal(sameOverlapDiffSize.sameDimensions, false);
    assert.equal(sameOverlapDiffSize.changedPixels, 12);
    assert.equal(sameOverlapDiffSize.ratio, 12 / 16);
    assert.ok(sameOverlapDiffSize.changedBounds !== null);
  });

  it('rejects too many regions', () => {
    const tooMany = Array.from({length: MAX_COMPARE_REGIONS + 1}, () => ({
      x: 0,
      y: 0,
      width: 1,
      height: 1,
    }));
    assert.throws(
      () => compareScreenshotBuffers(base, base, {regions: tooMany}),
      (error: unknown) =>
        error instanceof ScreenshotCompareError &&
        /上限/.test((error as Error).message),
    );
  });

  it('refuses to decode beyond the working-memory budget', () => {
    assert.throws(
      () =>
        compareScreenshotBuffers(base, base, {
          maxMemoryBytes: 10,
        }),
      (error: unknown) =>
        error instanceof ScreenshotCompareError &&
        /内存预算/.test((error as Error).message),
    );
  });
});

describe('compare_screenshots tool', () => {
  it('classifies format and budget failures as non-retryable VALIDATION errors and trims summary detail', async () => {
    const tmpDir = await mkdtemp(path.join(os.tmpdir(), 'bcli-diff-'));
    try {
      const validA = makePng({
        width: 4,
        height: 4,
        pixel: () => [10, 20, 30, 255],
      });
      const validB = makePng({
        width: 2,
        height: 2,
        pixel: () => [10, 20, 30, 255],
      });
      const fileA = path.join(tmpDir, 'a.png');
      const fileB = path.join(tmpDir, 'b.png');
      const invalidFile = path.join(tmpDir, 'bad.png');
      await writeFile(fileA, validA);
      await writeFile(fileB, validB);
      await writeFile(invalidFile, Buffer.from('not a png'));

      const makeResponse = () => {
        let structured: Record<string, unknown> | undefined;
        return {
          setStructuredContent(payload: Record<string, unknown>) {
            structured = payload;
          },
          get structured() {
            return structured;
          },
        };
      };

      // Bad PNG -> VALIDATION, retryable=false
      await assert.rejects(
        () =>
          compareScreenshotsTool.handler(
            {params: {before: invalidFile, after: fileA}} as never,
            makeResponse() as never,
            {} as never,
          ),
        (error: unknown) =>
          error instanceof ToolError &&
          error.code === ErrorCodes.VALIDATION &&
          error.retryable === false,
      );

      // File size exceeds maxMemoryBytes -> rejected at stat stage as VALIDATION
      await assert.rejects(
        () =>
          compareScreenshotsTool.handler(
            {
              params: {before: fileA, after: fileA, maxMemoryBytes: 10},
            } as never,
            makeResponse() as never,
            {} as never,
          ),
        (error: unknown) =>
          error instanceof ToolError &&
          error.code === ErrorCodes.VALIDATION &&
          error.retryable === false,
      );

      // detail=summary omits regions array and reports dimension mismatch in message
      const resp = makeResponse();
      await compareScreenshotsTool.handler(
        {
          params: {
            before: fileA,
            after: fileB,
            regions: [
              {x: 0, y: 0, width: 2, height: 2},
              {x: 2, y: 2, width: 2, height: 2},
            ],
            detail: 'summary',
          },
        } as never,
        resp as never,
        {} as never,
      );
      assert.ok(resp.structured);
      assert.match(String(resp.structured.message), /尺寸不一致/);
      const data = resp.structured.data as Record<string, unknown>;
      assert.equal(data.regions, undefined);
      assert.equal(data.regionCount, 2);
      assert.equal(data.changedRegionCount, 1);
      assert.equal(data.outOfBoundsRegionCount, 0);
    } finally {
      await rm(tmpDir, {recursive: true, force: true});
    }
  });
});
