/**
 * @license
 * Copyright 2026 Browser-CLI
 * SPDX-License-Identifier: Apache-2.0
 */

export interface SourceMapV3 {
  version: number;
  file?: string;
  sourceRoot?: string;
  sources: string[];
  sourcesContent?: Array<string | null>;
  names?: string[];
  mappings: string;
}

export interface DecodedMapping {
  generatedLine: number;
  generatedColumn: number;
  source?: string;
  sourceIndex?: number;
  originalLine?: number;
  originalColumn?: number;
  name?: string;
}

export interface ParsedSourceMapResult {
  valid: boolean;
  map?: SourceMapV3;
  error?: string;
}

export function parseSourceMap(raw: string): ParsedSourceMapResult {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (error) {
    return {
      valid: false,
      error: `source map JSON 解析失败: ${error instanceof Error ? error.message : String(error)}`,
    };
  }
  if (!parsed || typeof parsed !== 'object') {
    return {valid: false, error: 'source map 必须为 JSON 对象'};
  }
  const candidate = parsed as Partial<SourceMapV3>;
  if (candidate.version !== 3) {
    return {
      valid: false,
      error: `仅支持 source map version 3，实际为 ${String(candidate.version)}`,
    };
  }
  if (!Array.isArray(candidate.sources)) {
    return {valid: false, error: 'source map 缺少 sources 数组'};
  }
  if (typeof candidate.mappings !== 'string') {
    return {valid: false, error: 'source map 缺少 mappings 字符串'};
  }
  return {valid: true, map: candidate as SourceMapV3};
}

const BASE64_CHARS =
  'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';
const BASE64_LOOKUP = new Map<string, number>(
  BASE64_CHARS.split('').map((ch, index) => [ch, index]),
);

interface VlqState {
  index: number;
}

function decodeVlq(segment: string, state: VlqState): number {
  let result = 0;
  let shift = 0;
  let continuation = true;
  let digit = 0;
  while (continuation) {
    if (state.index >= segment.length) {
      throw new Error('VLQ 段提前结束');
    }
    const ch = segment[state.index];
    const value = BASE64_LOOKUP.get(ch);
    if (value === undefined) {
      throw new Error(`非法 VLQ 字符: ${ch}`);
    }
    state.index += 1;
    continuation = (value & 32) !== 0;
    digit = value & 31;
    result += digit << shift;
    shift += 5;
  }
  const negative = (result & 1) === 1;
  const shifted = result >> 1;
  return negative ? -shifted : shifted;
}

/**
 * 解码 source map v3 的 mappings（支持多行、多段）。
 */
export function decodeMappings(map: SourceMapV3): DecodedMapping[] {
  const mappings: DecodedMapping[] = [];
  const lines = map.mappings.split(';');
  let sourceIndex = 0;
  let originalLine = 0;
  let originalColumn = 0;
  let nameIndex = 0;

  for (let lineIdx = 0; lineIdx < lines.length; lineIdx += 1) {
    const generatedLine = lineIdx + 1;
    let generatedColumn = 0;
    const segments = lines[lineIdx].split(',');
    for (const rawSegment of segments) {
      const segment = rawSegment.trim();
      if (!segment) continue;
      const state: VlqState = {index: 0};
      try {
        generatedColumn += decodeVlq(segment, state);
        const mapping: DecodedMapping = {generatedLine, generatedColumn};
        if (state.index < segment.length) {
          sourceIndex += decodeVlq(segment, state);
          originalLine += decodeVlq(segment, state);
          originalColumn += decodeVlq(segment, state);
          mapping.sourceIndex = sourceIndex;
          mapping.source = map.sources[sourceIndex];
          mapping.originalLine = originalLine + 1;
          mapping.originalColumn = originalColumn;
          if (state.index < segment.length) {
            nameIndex += decodeVlq(segment, state);
            if (map.names && nameIndex >= 0 && nameIndex < map.names.length) {
              mapping.name = map.names[nameIndex];
            }
          }
        }
        mappings.push(mapping);
      } catch {
        // 跳过损坏段，保留已解码结果
      }
    }
  }

  return mappings;
}

/**
 * 查找生成位置对应的原始位置：取该行中 generatedColumn 不超过目标列的最后一个映射。
 * generatedLine 为 1 起始，generatedColumn 为 0 起始。
 */
export function lookupOriginalPosition(
  mappings: DecodedMapping[],
  generatedLine: number,
  generatedColumn: number,
): DecodedMapping | undefined {
  let best: DecodedMapping | undefined;
  for (const mapping of mappings) {
    if (mapping.generatedLine !== generatedLine) continue;
    if (mapping.generatedColumn > generatedColumn) continue;
    if (!best || mapping.generatedColumn >= best.generatedColumn) {
      best = mapping;
    }
  }
  return best && best.sourceIndex !== undefined ? best : undefined;
}

/**
 * 解析 sources 路径（含 sourceRoot），返回相对/绝对路径字符串。
 */
export function resolveSourcePath(map: SourceMapV3, source: string): string {
  if (!map.sourceRoot) return source;
  const root = map.sourceRoot.replace(/\/$/, '');
  return `${root}/${source.replace(/^\.\//, '')}`;
}
