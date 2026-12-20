/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */
import {createHash} from 'node:crypto';
import {mkdir, readFile, rename, rm, writeFile} from 'node:fs/promises';
import path from 'node:path';

import {ErrorCodes, ToolError} from './errors.js';

export function validateOutputPath(userPath: string): string {
  const resolved = path.resolve(userPath);
  if (path.isAbsolute(userPath)) return resolved;
  const allowedBase = process.env.BROWSER_OUTPUT_DIR?.trim() || process.cwd();
  const resolvedBase = path.resolve(allowedBase);
  if (
    !(resolved + path.sep).startsWith(resolvedBase + path.sep) &&
    resolved !== resolvedBase
  ) {
    throw new Error(
      `Path traversal blocked: "${userPath}" resolves to "${resolved}" outside allowed directory "${allowedBase}". Set BROWSER_OUTPUT_DIR to configure the allowed output path.`,
    );
  }
  return resolved;
}

export interface AtomicWriteResult {
  bytesWritten: number;
  sha256: string;
}

export async function writeScriptFileAtomic(
  filePath: string,
  source: string,
): Promise<AtomicWriteResult> {
  const bytes = Buffer.from(source, 'utf8');
  const expectedBytes = bytes.length;
  const expectedSha256 = createHash('sha256').update(bytes).digest('hex');
  const dir = path.dirname(filePath);
  const tmpPath = path.join(
    dir,
    `.${path.basename(filePath)}.${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2)}.tmp`,
  );

  try {
    await mkdir(dir, {recursive: true});
    await writeFile(tmpPath, bytes);
    const written = await readFile(tmpPath);
    if (written.length !== expectedBytes) {
      throw new ToolError(
        ErrorCodes.SOURCE_INTEGRITY_MISMATCH,
        `写入校验失败：期望 ${expectedBytes} 字节，实际落盘 ${written.length} 字节`,
        {filePath, expectedBytes, actualBytes: written.length},
      );
    }
    const writtenSha256 = createHash('sha256').update(written).digest('hex');
    if (writtenSha256 !== expectedSha256) {
      throw new ToolError(
        ErrorCodes.SOURCE_INTEGRITY_MISMATCH,
        `写入校验失败：源码 SHA-256 不匹配（期望 ${expectedSha256}，实际 ${writtenSha256}）`,
        {filePath, expectedSha256, actualSha256: writtenSha256},
      );
    }
    await rename(tmpPath, filePath);
    return {bytesWritten: expectedBytes, sha256: expectedSha256};
  } catch (error) {
    await rm(tmpPath, {force: true}).catch(() => undefined);
    if (error instanceof ToolError) throw error;
    throw new ToolError(
      ErrorCodes.SOURCE_WRITE_FAILED,
      `脚本源码写入失败（目标 ${filePath}）：${error instanceof Error ? error.message : String(error)}`,
      {filePath},
    );
  }
}
