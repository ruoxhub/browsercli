/**
 * @license
 * Copyright 2026 Browser-CLI
 * SPDX-License-Identifier: Apache-2.0
 */

import {mkdir, readFile, writeFile} from 'node:fs/promises';
import path from 'node:path';

import {scanScriptContent, type ScriptScanResult} from './scanner.js';
import {sha256Hex, type LoadScriptsResult} from './scriptSources.js';
import {
  decodeMappings,
  lookupOriginalPosition,
  parseSourceMap,
  resolveSourcePath,
} from './sourceMap.js';

export const DEFAULT_EXPORT_DIR = 'artifacts/outputs';

export interface ExportedScriptEntry {
  name: string;
  file: string;
  url?: string;
  originalPath?: string;
  bytes: number;
  sha256: string;
}

export interface ScriptManifest {
  version: 1;
  createdAt: string;
  files: ExportedScriptEntry[];
}

export interface ExportScriptsResult {
  outputDir: string;
  manifestPath: string;
  scripts: ExportedScriptEntry[];
  totalBytes: number;
  skipped: LoadScriptsResult['skipped'];
  truncated: boolean;
}

export interface ExportScriptsOptions {
  outputDir?: string;
}

/**
 * 导出脚本到目标目录并写 manifest（含 SHA-256 与字节数）。
 */
export async function exportScripts(
  loaded: LoadScriptsResult,
  options: ExportScriptsOptions = {},
): Promise<ExportScriptsResult> {
  const defaultRoot =
    options.outputDir ?? path.join(DEFAULT_EXPORT_DIR, `scripts-${Date.now()}`);
  const outputDir = path.resolve(process.cwd(), defaultRoot);
  await mkdir(outputDir, {recursive: true});

  const entries: ExportedScriptEntry[] = [];
  let totalBytes = 0;
  for (const source of loaded.sources) {
    const filePath = path.join(outputDir, source.name);
    await writeFile(filePath, source.content, 'utf-8');
    const sha256 = sha256Hex(source.content);
    entries.push({
      name: source.name,
      file: source.name,
      ...(source.url ? {url: source.url} : {}),
      ...(source.path ? {originalPath: source.path} : {}),
      bytes: source.bytes,
      sha256,
    });
    totalBytes += source.bytes;
  }

  const manifest: ScriptManifest = {
    version: 1,
    createdAt: new Date().toISOString(),
    files: entries,
  };
  const manifestPath = path.join(outputDir, 'manifest.json');
  await writeFile(manifestPath, JSON.stringify(manifest, null, 2), 'utf-8');

  return {
    outputDir,
    manifestPath,
    scripts: entries,
    totalBytes,
    skipped: loaded.skipped,
    truncated: loaded.truncated,
  };
}

export interface FingerprintSummary {
  name: string;
  files: string[];
  evidence: string;
}

export interface AnalyzeBundleOptions {
  maxEndpoints?: number;
}

export interface AnalyzeBundleResult {
  files: ScriptScanResult[];
  summary: {
    fileCount: number;
    totalBytes: number;
    importCount: number;
    endpoints: string[];
    endpointOverflow: boolean;
    fingerprints: FingerprintSummary[];
    sourceMappingUrls: Array<{file: string; url: string}>;
  };
  skipped: LoadScriptsResult['skipped'];
  truncated: boolean;
}

/**
 * 对脚本集合执行静态扫描并聚合结果。
 */
export function analyzeBundle(
  loaded: LoadScriptsResult,
  options: AnalyzeBundleOptions = {},
): AnalyzeBundleResult {
  const results: ScriptScanResult[] = [];
  const endpointSet = new Set<string>();
  const endpointLimit = options.maxEndpoints ?? 500;
  let endpointOverflow = false;
  const fingerprintMap = new Map<string, FingerprintSummary>();
  const mappingUrls: Array<{file: string; url: string}> = [];
  let importCount = 0;

  for (const source of loaded.sources) {
    const label = source.url ?? source.path ?? source.name;
    const scan = scanScriptContent(source.content, label, {
      ...(options.maxEndpoints !== undefined
        ? {maxEndpoints: options.maxEndpoints}
        : {}),
    });
    results.push(scan);
    importCount += scan.counts.imports;
    for (const endpoint of scan.endpoints) {
      if (endpointSet.size >= endpointLimit) {
        endpointOverflow = true;
        break;
      }
      endpointSet.add(endpoint.value);
    }
    for (const fingerprint of scan.fingerprints) {
      const existing = fingerprintMap.get(fingerprint.name);
      if (existing) {
        if (!existing.files.includes(label)) existing.files.push(label);
      } else {
        fingerprintMap.set(fingerprint.name, {
          name: fingerprint.name,
          files: [label],
          evidence: fingerprint.evidence,
        });
      }
    }
    if (scan.sourceMappingUrl) {
      mappingUrls.push({file: label, url: scan.sourceMappingUrl});
    }
  }

  return {
    files: results,
    summary: {
      fileCount: results.length,
      totalBytes: loaded.totalBytes,
      importCount,
      endpoints: Array.from(endpointSet),
      endpointOverflow,
      fingerprints: Array.from(fingerprintMap.values()),
      sourceMappingUrls: mappingUrls,
    },
    skipped: loaded.skipped,
    truncated:
      loaded.truncated || results.some(r => r.extraction.truncatedEndpoints),
  };
}

export interface ManifestVerification {
  matched: boolean;
  url?: string;
  file?: string;
  expectedSha256?: string;
  expectedBytes?: number;
  reason?: string;
}

export interface LoadedManifest {
  manifestPath: string;
  manifest: ScriptManifest;
}

/**
 * 读取并宽松校验 export_scripts 生成的 manifest。
 */
export async function loadScriptManifest(
  manifestPath: string,
): Promise<ScriptManifest> {
  const resolved = path.resolve(manifestPath);
  let raw: string;
  try {
    raw = await readFile(resolved, 'utf-8');
  } catch (error) {
    throw new Error(
      `无法读取 manifest: ${resolved} (${error instanceof Error ? error.message : String(error)})`,
    );
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (error) {
    throw new Error(
      `manifest JSON 解析失败: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
  const candidate = parsed as Partial<ScriptManifest> | null;
  if (
    !candidate ||
    typeof candidate !== 'object' ||
    !Array.isArray(candidate.files)
  ) {
    throw new Error('manifest 格式无效: 缺少 files 数组');
  }
  return candidate as ScriptManifest;
}

/**
 * 用 manifest 校验某个脚本文件（按 url 或文件名/哈希匹配）。
 */
export function verifyAgainstManifest(
  manifest: ScriptManifest,
  filePath: string,
  sha256: string,
  bytes: number,
  url?: string,
): ManifestVerification {
  const fileName = path.basename(filePath);
  const entry =
    (url ? manifest.files.find(item => item.url === url) : undefined) ??
    manifest.files.find(item => item.file === fileName) ??
    manifest.files.find(item => item.name === fileName) ??
    manifest.files.find(item => item.originalPath === filePath) ??
    manifest.files.find(item => item.sha256 === sha256);

  if (!entry) {
    return {
      matched: false,
      reason: `manifest 中未找到匹配条目 (file=${fileName}${url ? `, url=${url}` : ''})`,
    };
  }
  if (entry.sha256 !== sha256 || entry.bytes !== bytes) {
    return {
      matched: false,
      url: entry.url,
      file: entry.file,
      expectedSha256: entry.sha256,
      expectedBytes: entry.bytes,
      reason: `文件身份不匹配: 实际 sha256=${sha256} bytes=${bytes}，manifest 记录 sha256=${entry.sha256} bytes=${entry.bytes}`,
    };
  }
  return {
    matched: true,
    url: entry.url,
    file: entry.file,
    expectedSha256: entry.sha256,
    expectedBytes: entry.bytes,
  };
}

export interface TracedImport {
  specifier: string;
  kind: 'import' | 'export-from' | 'dynamic-import';
  line: number;
  resolvedPath?: string;
  exists?: boolean;
  manifestUrl?: string;
}

export interface TracedModuleNode {
  path: string;
  sha256: string;
  bytes: number;
  manifestVerification?: ManifestVerification;
  imports: TracedImport[];
}

export interface TraceModuleImportsOptions {
  manifestPath?: string;
  url?: string;
  depth?: number;
}

export interface TraceModuleImportsResult {
  root: string;
  depth: number;
  nodes: TracedModuleNode[];
  unresolvedImports: Array<{from: string; specifier: string; reason: string}>;
  truncated: boolean;
}

async function readTextFile(filePath: string): Promise<string> {
  return await readFile(path.resolve(filePath), 'utf-8');
}

function isRelativeSpecifier(specifier: string): boolean {
  return specifier.startsWith('./') || specifier.startsWith('../');
}

function isAbsoluteSpecifier(specifier: string): boolean {
  return specifier.startsWith('/');
}

function resolveLocalSpecifier(fromFile: string, specifier: string): string {
  const baseDir = path.dirname(fromFile);
  const withoutQuery = specifier.split('?')[0].split('#')[0];
  return path.resolve(baseDir, withoutQuery);
}

async function fileExists(filePath: string): Promise<boolean> {
  try {
    await readFile(filePath);
    return true;
  } catch {
    return false;
  }
}

function matchManifestUrl(
  manifest: ScriptManifest | undefined,
  resolvedPath: string,
  specifier: string,
): string | undefined {
  if (!manifest) return undefined;
  const baseName = path.basename(resolvedPath);
  const entry =
    manifest.files.find(item => item.file === baseName) ??
    manifest.files.find(item => item.url?.endsWith(specifier)) ??
    manifest.files.find(item => item.url?.endsWith(`/${baseName}`));
  return entry?.url;
}

/**
 * 追踪单脚本的原生 ES import / re-export 关系（可递归本地相对导入）。
 */
export async function traceModuleImports(
  filePath: string,
  options: TraceModuleImportsOptions = {},
): Promise<TraceModuleImportsResult> {
  const root = path.resolve(filePath);
  const maxDepth = Math.max(1, Math.min(options.depth ?? 1, 5));
  const manifest = options.manifestPath
    ? await loadScriptManifest(options.manifestPath)
    : undefined;

  const nodes: TracedModuleNode[] = [];
  const unresolvedImports: TraceModuleImportsResult['unresolvedImports'] = [];
  const visited = new Set<string>();
  let truncated = false;

  const visit = async (
    currentPath: string,
    depth: number,
    manifestUrl?: string,
  ): Promise<void> => {
    if (visited.has(currentPath)) return;
    if (nodes.length >= 500) {
      truncated = true;
      return;
    }
    visited.add(currentPath);
    const content = await readTextFile(currentPath);
    const bytes = Buffer.byteLength(content, 'utf8');
    const sha256 = sha256Hex(content);
    const scan = scanScriptContent(content, currentPath);

    const manifestVerification = manifest
      ? verifyAgainstManifest(manifest, currentPath, sha256, bytes, manifestUrl)
      : undefined;

    const imports: TracedImport[] = [];
    for (const ref of scan.imports) {
      if (isRelativeSpecifier(ref.specifier)) {
        const resolvedPath = resolveLocalSpecifier(currentPath, ref.specifier);
        const exists = await fileExists(resolvedPath);
        const resolvedManifestUrl = matchManifestUrl(
          manifest,
          resolvedPath,
          ref.specifier,
        );
        imports.push({
          ...ref,
          resolvedPath,
          exists,
          ...(resolvedManifestUrl ? {manifestUrl: resolvedManifestUrl} : {}),
        });
        if (!exists) {
          unresolvedImports.push({
            from: currentPath,
            specifier: ref.specifier,
            reason: '本地相对路径不存在',
          });
        }
        continue;
      }
      if (isAbsoluteSpecifier(ref.specifier)) {
        unresolvedImports.push({
          from: currentPath,
          specifier: ref.specifier,
          reason: '绝对路径未在本地解析（浏览器路径身份）',
        });
        continue;
      }
      unresolvedImports.push({
        from: currentPath,
        specifier: ref.specifier,
        reason: '裸模块说明符（包名），未在本地解析',
      });
    }

    nodes.push({
      path: currentPath,
      sha256,
      bytes,
      ...(manifestVerification ? {manifestVerification} : {}),
      imports,
    });

    if (depth < maxDepth) {
      for (const item of imports) {
        if (
          item.resolvedPath &&
          item.exists &&
          isRelativeSpecifier(item.specifier)
        ) {
          await visit(item.resolvedPath, depth + 1, item.manifestUrl);
        }
      }
    }
  };

  await visit(root, 1, options.url);

  return {
    root,
    depth: maxDepth,
    nodes,
    unresolvedImports,
    truncated,
  };
}

export interface TraceSourceLocationOptions {
  file: string;
  sourceMap: string;
  line: number;
  column: number;
  manifestPath?: string;
  url?: string;
}

export interface TraceSourceLocationResult {
  file: string;
  fileSha256: string;
  fileBytes: number;
  sourceMap: string;
  sourceMapSha256: string;
  manifestVerification?: ManifestVerification;
  generated: {line: number; column: number};
  mapped: boolean;
  original?: {
    source: string;
    resolvedSource: string;
    sourceIndex: number;
    line: number;
    column: number;
    name?: string;
  };
  inlineSource?: string | null;
  message: string;
}

/**
 * 用本地 .map 文件把脚本位置映射回原始源码位置。
 */
export async function traceSourceLocation(
  options: TraceSourceLocationOptions,
): Promise<TraceSourceLocationResult> {
  const filePath = path.resolve(options.file);
  const fileContent = await readTextFile(filePath);
  const fileBytes = Buffer.byteLength(fileContent, 'utf8');
  const fileSha256 = sha256Hex(fileContent);

  const manifest = options.manifestPath
    ? await loadScriptManifest(options.manifestPath)
    : undefined;
  const manifestVerification = manifest
    ? verifyAgainstManifest(
        manifest,
        filePath,
        fileSha256,
        fileBytes,
        options.url,
      )
    : undefined;
  if (manifestVerification && !manifestVerification.matched) {
    throw new Error(
      `manifest 身份校验失败: ${manifestVerification.reason ?? '未知原因'}`,
    );
  }

  const mapPath = path.resolve(options.sourceMap);
  const mapContent = await readTextFile(mapPath);
  const mapSha256 = sha256Hex(mapContent);
  const parsed = parseSourceMap(mapContent);
  if (!parsed.valid || !parsed.map) {
    throw new Error(parsed.error ?? '无法解析 source map');
  }
  const map = parsed.map;
  const mappings = decodeMappings(map);
  const found = lookupOriginalPosition(mappings, options.line, options.column);
  if (
    !found ||
    found.source === undefined ||
    found.originalLine === undefined
  ) {
    return {
      file: filePath,
      fileSha256,
      fileBytes,
      sourceMap: mapPath,
      sourceMapSha256: mapSha256,
      ...(manifestVerification ? {manifestVerification} : {}),
      generated: {line: options.line, column: options.column},
      mapped: false,
      message: `未找到生成位置 ${options.line}:${options.column} 的原始映射`,
    };
  }

  const source = found.source;
  const sourceIndex = found.sourceIndex ?? 0;
  const inlineSource = map.sourcesContent?.[sourceIndex] ?? null;
  return {
    file: filePath,
    fileSha256,
    fileBytes,
    sourceMap: mapPath,
    sourceMapSha256: mapSha256,
    ...(manifestVerification ? {manifestVerification} : {}),
    generated: {line: options.line, column: options.column},
    mapped: true,
    original: {
      source,
      resolvedSource: resolveSourcePath(map, source),
      sourceIndex,
      line: found.originalLine,
      column: found.originalColumn ?? 0,
      ...(found.name ? {name: found.name} : {}),
    },
    inlineSource,
    message: `已映射到 ${resolveSourcePath(map, source)}:${found.originalLine}:${found.originalColumn ?? 0}`,
  };
}
