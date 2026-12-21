/**
 * @license
 * Copyright 2026 Browser-CLI
 * SPDX-License-Identifier: Apache-2.0
 *
 * 最小 ZIP 读取器（用于 Fiddler .saz）：支持 stored(0) 与 deflate(8)，
 * 读取中央目录并解压到内存。仅依赖 node:zlib。
 */

import {inflateRawSync} from 'node:zlib';

const EOCD_SIGNATURE = 0x06054b50;
const CENTRAL_SIGNATURE = 0x02014b50;
const LOCAL_SIGNATURE = 0x04034b50;

export const DEFAULT_MAX_ZIP_ENTRIES = 10_000;
export const DEFAULT_MAX_ZIP_ENTRY_BYTES = 32 * 1024 * 1024;
export const DEFAULT_MAX_ZIP_TOTAL_BYTES = 128 * 1024 * 1024;

export interface ReadZipOptions {
  maxEntries?: number;
  maxEntryBytes?: number;
  maxTotalBytes?: number;
}

export interface ZipEntry {
  name: string;
  compressionMethod: number;
  compressedSize: number;
  uncompressedSize: number;
  data: Buffer;
}

export class ZipFormatError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ZipFormatError';
  }
}

function findEndOfCentralDirectory(buf: Buffer): number {
  const minPos = Math.max(0, buf.length - 65557);
  for (let i = buf.length - 22; i >= minPos; i--) {
    if (buf.readUInt32LE(i) === EOCD_SIGNATURE) return i;
  }
  throw new ZipFormatError('ZIP 缺少 End of Central Directory 记录');
}

export function readZipEntries(
  buf: Buffer,
  options: ReadZipOptions = {},
): ZipEntry[] {
  const maxEntries = options.maxEntries ?? DEFAULT_MAX_ZIP_ENTRIES;
  const maxEntryBytes = options.maxEntryBytes ?? DEFAULT_MAX_ZIP_ENTRY_BYTES;
  const maxTotalBytes = options.maxTotalBytes ?? DEFAULT_MAX_ZIP_TOTAL_BYTES;
  if (buf.length < 22) throw new ZipFormatError('ZIP 文件过短');
  const eocdOffset = findEndOfCentralDirectory(buf);
  const entryCount = buf.readUInt16LE(eocdOffset + 10);
  if (entryCount > maxEntries) {
    throw new ZipFormatError(
      `ZIP 条目数量超出上限（${entryCount} > ${maxEntries}）`,
    );
  }
  const centralOffset = buf.readUInt32LE(eocdOffset + 16);
  if (centralOffset >= buf.length) {
    throw new ZipFormatError('ZIP 中央目录偏移越界');
  }
  const entries: ZipEntry[] = [];
  let offset = centralOffset;
  let totalOutputBytes = 0;
  for (let i = 0; i < entryCount; i++) {
    if (
      offset + 46 > buf.length ||
      buf.readUInt32LE(offset) !== CENTRAL_SIGNATURE
    ) {
      throw new ZipFormatError('ZIP 中央目录条目损坏');
    }
    const compressionMethod = buf.readUInt16LE(offset + 10);
    const compressedSize = buf.readUInt32LE(offset + 20);
    const uncompressedSize = buf.readUInt32LE(offset + 24);
    const nameLength = buf.readUInt16LE(offset + 28);
    const extraLength = buf.readUInt16LE(offset + 30);
    const commentLength = buf.readUInt16LE(offset + 32);
    const localHeaderOffset = buf.readUInt32LE(offset + 42);
    const name = buf.toString('utf8', offset + 46, offset + 46 + nameLength);
    offset += 46 + nameLength + extraLength + commentLength;

    if (uncompressedSize > maxEntryBytes) {
      throw new ZipFormatError(
        `ZIP 条目解压大小超出单条上限 ${name}（${uncompressedSize} > ${maxEntryBytes}）`,
      );
    }
    if (totalOutputBytes + uncompressedSize > maxTotalBytes) {
      throw new ZipFormatError(
        `ZIP 累计解压大小超出上限 ${name}（${totalOutputBytes + uncompressedSize} > ${maxTotalBytes}）`,
      );
    }

    if (
      localHeaderOffset + 30 > buf.length ||
      buf.readUInt32LE(localHeaderOffset) !== LOCAL_SIGNATURE
    ) {
      throw new ZipFormatError(`ZIP 本地文件头损坏: ${name}`);
    }
    const localNameLength = buf.readUInt16LE(localHeaderOffset + 26);
    const localExtraLength = buf.readUInt16LE(localHeaderOffset + 28);
    const dataStart =
      localHeaderOffset + 30 + localNameLength + localExtraLength;
    const dataEnd = dataStart + compressedSize;
    if (dataEnd > buf.length) {
      throw new ZipFormatError(`ZIP 条目数据越界: ${name}`);
    }
    const remainingBudget = maxTotalBytes - totalOutputBytes;
    const entryOutputLimit = Math.min(
      maxEntryBytes,
      remainingBudget,
      uncompressedSize,
    );
    const compressed = buf.subarray(dataStart, dataEnd);
    let data: Buffer;
    if (compressionMethod === 0) {
      if (compressed.length > entryOutputLimit) {
        throw new ZipFormatError(
          `ZIP stored 条目大小超出声明或预算 ${name}（${compressed.length} > ${entryOutputLimit}）`,
        );
      }
      data = Buffer.from(compressed);
    } else if (compressionMethod === 8) {
      try {
        data = inflateRawSync(compressed, {
          maxOutputLength: Math.max(1, entryOutputLimit),
        });
      } catch (error) {
        throw new ZipFormatError(
          `ZIP 条目解压失败 ${name}: ${error instanceof Error ? error.message : String(error)}`,
        );
      }
      if (data.length > entryOutputLimit) {
        throw new ZipFormatError(
          `ZIP 条目解压输出超出声明或预算 ${name}（${data.length} > ${entryOutputLimit}）`,
        );
      }
    } else {
      throw new ZipFormatError(
        `不支持的 ZIP 压缩方法 ${compressionMethod}: ${name}`,
      );
    }
    totalOutputBytes += data.length;
    if (totalOutputBytes > maxTotalBytes) {
      throw new ZipFormatError(
        `ZIP 累计解压大小超出上限（${totalOutputBytes} > ${maxTotalBytes}）`,
      );
    }
    entries.push({
      name,
      compressionMethod,
      compressedSize,
      uncompressedSize,
      data,
    });
  }
  return entries;
}
