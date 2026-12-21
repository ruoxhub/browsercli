/**
 * @license
 * Copyright 2026 Browser-CLI
 * SPDX-License-Identifier: Apache-2.0
 *
 * 最小 PNG 解码器：仅支持 8-bit RGB/RGBA、非隔行、filter 0-4 的 PNG。
 * 不依赖第三方库（仅用 node:zlib）。
 */

import {inflateSync} from 'node:zlib';

const PNG_SIGNATURE = Buffer.from([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
]);

export interface PngHeader {
  width: number;
  height: number;
  bitDepth: number;
  colorType: number;
  interlace: number;
  channels: 3 | 4;
}

export interface DecodedPng extends PngHeader {
  /** 解滤波后的像素数据（bytesPerPixel 通道交织，无行首 filter 字节） */
  data: Uint8Array;
}

export class PngFormatError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'PngFormatError';
  }
}

function readUInt32BE(buf: Buffer, offset: number): number {
  return buf.readUInt32BE(offset);
}

interface Chunk {
  type: string;
  data: Buffer;
}

function readChunks(buf: Buffer): Chunk[] {
  if (buf.length < 8 || !buf.subarray(0, 8).equals(PNG_SIGNATURE)) {
    throw new PngFormatError('不是有效的 PNG 文件（签名不匹配）');
  }
  const chunks: Chunk[] = [];
  let offset = 8;
  while (offset + 8 <= buf.length) {
    const length = readUInt32BE(buf, offset);
    const type = buf.toString('ascii', offset + 4, offset + 8);
    const dataStart = offset + 8;
    const dataEnd = dataStart + length;
    if (dataEnd + 4 > buf.length) {
      throw new PngFormatError(`PNG chunk ${type} 长度越界`);
    }
    chunks.push({type, data: buf.subarray(dataStart, dataEnd)});
    offset = dataEnd + 4;
    if (type === 'IEND') break;
  }
  if (chunks.length === 0) {
    throw new PngFormatError('PNG 不包含任何 chunk');
  }
  return chunks;
}

export interface ParsedPngChunks {
  header: PngHeader;
  idatChunks: Buffer[];
}

function parsePngHeaderFromChunks(chunks: Chunk[]): PngHeader {
  const ihdr = chunks.find(chunk => chunk.type === 'IHDR');
  if (!ihdr || ihdr.data.length < 13) {
    throw new PngFormatError('PNG 缺少 IHDR');
  }
  const width = ihdr.data.readUInt32BE(0);
  const height = ihdr.data.readUInt32BE(4);
  const bitDepth = ihdr.data[8];
  const colorType = ihdr.data[9];
  const compression = ihdr.data[10];
  const filter = ihdr.data[11];
  const interlace = ihdr.data[12];
  if (width === 0 || height === 0) {
    throw new PngFormatError('PNG 尺寸无效');
  }
  if (bitDepth !== 8) {
    throw new PngFormatError(`不支持的 PNG 位深 ${bitDepth}（仅支持 8-bit）`);
  }
  if (colorType !== 2 && colorType !== 6) {
    throw new PngFormatError(
      `不支持的 PNG 颜色类型 ${colorType}（仅支持 2=RGB 与 6=RGBA）`,
    );
  }
  if (compression !== 0 || filter !== 0) {
    throw new PngFormatError('不支持的 PNG 压缩/滤波方法');
  }
  if (interlace !== 0) {
    throw new PngFormatError('不支持隔行（Adam7）PNG');
  }
  return {
    width,
    height,
    bitDepth,
    colorType,
    interlace,
    channels: colorType === 6 ? 4 : 3,
  };
}

/** 一次扫描提取 PNG 头与 IDAT 数据块，供预检与解码复用。 */
export function parsePngChunks(buf: Buffer): ParsedPngChunks {
  const chunks = readChunks(buf);
  const header = parsePngHeaderFromChunks(chunks);
  const idatChunks: Buffer[] = [];
  for (const chunk of chunks) {
    if (chunk.type === 'IDAT') {
      idatChunks.push(chunk.data);
    }
  }
  return {header, idatChunks};
}

export function parsePngHeader(buf: Buffer): PngHeader {
  return parsePngHeaderFromChunks(readChunks(buf));
}

/** 估算解码该 PNG 需要的工作内存（inflate 缓冲 + 像素缓冲）。 */
export function estimatePngWorkingBytes(header: PngHeader): number {
  const rowBytes = 1 + header.width * header.channels;
  const rawBytes = rowBytes * header.height;
  const pixelBytes = header.width * header.height * header.channels;
  return rawBytes + pixelBytes;
}

function paethPredictor(a: number, b: number, c: number): number {
  const p = a + b - c;
  const pa = Math.abs(p - a);
  const pb = Math.abs(p - b);
  const pc = Math.abs(p - c);
  if (pa <= pb && pa <= pc) return a;
  if (pb <= pc) return b;
  return c;
}

export function decodeParsedPng(parsed: ParsedPngChunks): DecodedPng {
  const {header, idatChunks} = parsed;
  const {width, height, channels} = header;
  if (idatChunks.length === 0) {
    throw new PngFormatError('PNG 缺少 IDAT 数据');
  }
  const rowBytes = width * channels;
  const expected = height * (1 + rowBytes);
  if (
    !Number.isSafeInteger(rowBytes) ||
    !Number.isSafeInteger(expected) ||
    expected <= 0
  ) {
    throw new PngFormatError('PNG 尺寸过大，超出安全整数范围');
  }
  const compressed =
    idatChunks.length === 1 ? idatChunks[0] : Buffer.concat(idatChunks);
  let inflated: Buffer;
  try {
    inflated = inflateSync(compressed, {maxOutputLength: expected});
  } catch (error) {
    throw new PngFormatError(
      `PNG IDAT 解压失败: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
  if (inflated.length !== expected) {
    throw new PngFormatError(
      `PNG 解压后的数据长度不匹配（期望 ${expected}，实际 ${inflated.length}）`,
    );
  }
  const out = new Uint8Array(height * rowBytes);
  let srcOffset = 0;
  for (let y = 0; y < height; y++) {
    const filterType = inflated[srcOffset];
    srcOffset += 1;
    const rowStart = y * rowBytes;
    const prevRowStart = (y - 1) * rowBytes;
    for (let x = 0; x < rowBytes; x++) {
      const raw = inflated[srcOffset + x];
      const left = x >= channels ? out[rowStart + x - channels] : 0;
      const up = y > 0 ? out[prevRowStart + x] : 0;
      const upLeft =
        y > 0 && x >= channels ? out[prevRowStart + x - channels] : 0;
      let value: number;
      switch (filterType) {
        case 0:
          value = raw;
          break;
        case 1:
          value = raw + left;
          break;
        case 2:
          value = raw + up;
          break;
        case 3:
          value = raw + Math.floor((left + up) / 2);
          break;
        case 4:
          value = raw + paethPredictor(left, up, upLeft);
          break;
        default:
          throw new PngFormatError(`不支持的 PNG 行滤波类型 ${filterType}`);
      }
      out[rowStart + x] = value & 0xff;
    }
    srcOffset += rowBytes;
  }
  return {...header, data: out};
}

export function decodePng(buf: Buffer): DecodedPng {
  return decodeParsedPng(parsePngChunks(buf));
}

/** 取像素为 RGBA 四元组（RGB 图 alpha 视为 255）。 */
export function getPixelRgba(
  png: DecodedPng,
  x: number,
  y: number,
): [number, number, number, number] {
  const offset = (y * png.width + x) * png.channels;
  if (png.channels === 4) {
    return [
      png.data[offset],
      png.data[offset + 1],
      png.data[offset + 2],
      png.data[offset + 3],
    ];
  }
  return [png.data[offset], png.data[offset + 1], png.data[offset + 2], 255];
}
