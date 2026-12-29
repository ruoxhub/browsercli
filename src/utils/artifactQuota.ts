/**
 * @license
 * Copyright 2026 Browser-CLI
 * SPDX-License-Identifier: Apache-2.0
 */

import {lstatSync, readdirSync, unlinkSync, type Stats} from 'node:fs';
import path from 'node:path';

export const DEFAULT_ARTIFACT_MAX_SIZE_BYTES = 104_857_600;

export interface ArtifactQuotaFsOps {
  readdirSync: (dirPath: string) => string[];
  lstatSync: (
    filePath: string,
  ) => Pick<Stats, 'isFile' | 'isSymbolicLink' | 'size' | 'mtimeMs'>;
  unlinkSync: (filePath: string) => void;
}

export interface EnforceDirectoryQuotaOptions {
  directory: string;
  maxSizeBytes: number;
  protectedFiles?: Iterable<string>;
  fsOps?: ArtifactQuotaFsOps;
}

interface QuotaCandidate {
  name: string;
  fullPath: string;
  size: number;
  mtimeMs: number;
}

const DEFAULT_FS_OPS: ArtifactQuotaFsOps = {
  readdirSync: dirPath => readdirSync(dirPath),
  lstatSync: filePath => lstatSync(filePath),
  unlinkSync: filePath => unlinkSync(filePath),
};

function isIgnorableFsError(error: unknown): boolean {
  const code = (error as NodeJS.ErrnoException | undefined)?.code;
  return code === 'ENOENT' || code === 'EACCES' || code === 'EPERM';
}

/**
 * Enforce an LRU byte quota on top-level regular files inside a managed directory.
 *
 * - Never recurses into subdirectories.
 * - Uses `lstatSync` and skips symlinks so external targets are never touched.
 * - Never deletes files in `protectedFiles` (matched by basename or resolved path).
 * - `maxSizeBytes <= 0` disables pruning (no-op).
 * - Silently tolerates `ENOENT` / `EACCES` / `EPERM` so callers are never blocked.
 */
export function enforceDirectoryQuota(
  options: EnforceDirectoryQuotaOptions,
): void {
  const {
    directory,
    maxSizeBytes,
    protectedFiles,
    fsOps = DEFAULT_FS_OPS,
  } = options;
  if (!Number.isFinite(maxSizeBytes) || maxSizeBytes <= 0) {
    return;
  }

  const resolvedDir = path.resolve(directory);
  const protectedNames = new Set<string>();
  const protectedPaths = new Set<string>();

  if (protectedFiles) {
    for (const item of protectedFiles) {
      if (!item) continue;
      if (path.basename(item) === item) {
        protectedNames.add(item);
      } else {
        protectedPaths.add(path.resolve(item));
      }
    }
  }

  let entries: string[];
  try {
    entries = fsOps.readdirSync(resolvedDir);
  } catch (error) {
    if (isIgnorableFsError(error)) return;
    return;
  }

  let totalBytes = 0;
  const candidates: QuotaCandidate[] = [];

  for (const name of entries) {
    const fullPath = path.join(resolvedDir, name);
    let stat: Pick<Stats, 'isFile' | 'isSymbolicLink' | 'size' | 'mtimeMs'>;
    try {
      stat = fsOps.lstatSync(fullPath);
    } catch (error) {
      if (isIgnorableFsError(error)) continue;
      continue;
    }

    if (!stat.isFile() || stat.isSymbolicLink()) {
      continue;
    }

    totalBytes += stat.size;
    if (protectedNames.has(name) || protectedPaths.has(fullPath)) {
      continue;
    }
    candidates.push({
      name,
      fullPath,
      size: stat.size,
      mtimeMs: stat.mtimeMs,
    });
  }

  if (totalBytes <= maxSizeBytes || candidates.length === 0) {
    return;
  }

  candidates.sort((a, b) => {
    if (a.mtimeMs !== b.mtimeMs) {
      return a.mtimeMs - b.mtimeMs;
    }
    return a.name < b.name ? -1 : a.name > b.name ? 1 : 0;
  });

  for (const candidate of candidates) {
    if (totalBytes <= maxSizeBytes) {
      break;
    }
    try {
      fsOps.unlinkSync(candidate.fullPath);
      totalBytes -= candidate.size;
    } catch (error) {
      const code = (error as NodeJS.ErrnoException | undefined)?.code;
      if (code === 'ENOENT') {
        totalBytes -= candidate.size;
      }
      // Silently ignore EACCES / EPERM / concurrent removal errors.
    }
  }
}
