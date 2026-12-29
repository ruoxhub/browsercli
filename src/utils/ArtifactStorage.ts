/**
 * @license
 * Copyright 2026 Browser-CLI
 * SPDX-License-Identifier: Apache-2.0
 */

import {mkdirSync, writeFileSync} from 'node:fs';
import path from 'node:path';

import {
  DEFAULT_ARTIFACT_MAX_SIZE_BYTES,
  enforceDirectoryQuota,
} from './artifactQuota.js';
import {safeStringify} from './safeJson.js';

export const DEFAULT_OFFLOAD_THRESHOLD_BYTES = 16 * 1024;

export interface ArtifactStorageConfig {
  thresholdBytes?: number;
  outputDir?: string;
  maxSizeBytes?: number | (() => number | undefined);
}

export interface OffloadReference {
  _referenceOverValue: true;
  artifactPath: string;
  totalBytes: number;
  summary: string;
  preview: unknown;
  totalItems?: number;
}

export class ArtifactStorage {
  private readonly thresholdBytes: number;
  private readonly outputDir: string;
  private readonly maxSizeBytes?: number | (() => number | undefined);

  constructor(config: ArtifactStorageConfig = {}) {
    this.thresholdBytes =
      config.thresholdBytes ?? DEFAULT_OFFLOAD_THRESHOLD_BYTES;
    this.outputDir = config.outputDir ?? 'artifacts/outputs';
    this.maxSizeBytes = config.maxSizeBytes;
  }

  private resolveMaxSizeBytes(): number {
    const resolved =
      typeof this.maxSizeBytes === 'function'
        ? this.maxSizeBytes()
        : this.maxSizeBytes;
    return resolved ?? DEFAULT_ARTIFACT_MAX_SIZE_BYTES;
  }

  shouldOffload(content: unknown): boolean {
    if (content === null || content === undefined) return false;
    try {
      const str =
        typeof content === 'string' ? content : safeStringify(content);
      return Buffer.byteLength(str, 'utf8') > this.thresholdBytes;
    } catch {
      return false;
    }
  }

  saveArtifact(
    toolName: string,
    content: unknown,
  ): {filePath: string; byteSize: number} {
    const resolvedDir = path.resolve(process.cwd(), this.outputDir);
    mkdirSync(resolvedDir, {recursive: true});
    const filePath = path.join(
      resolvedDir,
      `${toolName.replace(/[^a-zA-Z0-9_-]/g, '_')}_${Date.now()}_${Math.random().toString(36).slice(2, 8)}.json`,
    );
    const serialized =
      typeof content === 'string'
        ? content
        : safeStringify(content, undefined, 2);
    writeFileSync(filePath, serialized, 'utf8');
    enforceDirectoryQuota({
      directory: resolvedDir,
      maxSizeBytes: this.resolveMaxSizeBytes(),
      protectedFiles: [filePath],
    });
    return {filePath, byteSize: Buffer.byteLength(serialized, 'utf8')};
  }

  createReference(toolName: string, content: unknown): OffloadReference {
    const {filePath, byteSize} = this.saveArtifact(toolName, content);
    let preview: unknown = null;
    let totalItems: number | undefined;

    if (Array.isArray(content)) {
      totalItems = content.length;
      preview = content.slice(0, 3);
    } else if (
      typeof content === 'object' &&
      content !== null &&
      'data' in content &&
      Array.isArray((content as Record<string, unknown>).data)
    ) {
      const dataArr = (content as Record<string, unknown>).data as unknown[];
      totalItems = dataArr.length;
      preview = dataArr.slice(0, 3);
    } else if (typeof content === 'string') {
      preview =
        content.slice(0, 300) + (content.length > 300 ? '... [truncated]' : '');
    } else if (typeof content === 'object' && content !== null) {
      const rec = content as Record<string, unknown>;
      preview = Object.fromEntries(
        Object.keys(rec)
          .slice(0, 5)
          .map(k => [k, rec[k]]),
      );
    }

    return {
      _referenceOverValue: true,
      artifactPath: filePath,
      totalBytes: byteSize,
      summary: `Content exceeded inline token budget (${byteSize} bytes). Full content saved to file.`,
      preview,
      ...(totalItems !== undefined ? {totalItems} : {}),
    };
  }
}
