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
    if (shift > 30 || (shift === 30 && digit > 3))
      throw new Error('VLQ overflow');
    result += digit * 2 ** shift;
    shift += 5;
  }
  const negative = (result & 1) === 1;
  const shifted = result >>> 1;
  return negative ? -shifted : shifted;
}

// Iterate segments without allocating a second copy of the map in split arrays.
function visitMappings(
  map: SourceMapV3,
  strict: boolean,
  visit: (mapping: DecodedMapping) => void,
): void {
  let generatedLine = 1;
  let generatedColumn = 0;
  let sourceIndex = 0;
  let originalLine = 0;
  let originalColumn = 0;
  let nameIndex = 0;
  const data = map.mappings;
  let start = 0;
  for (let end = 0; end <= data.length; end++) {
    if (end < data.length && data[end] !== ',' && data[end] !== ';') continue;
    if (data[start - 1] === ';') {
      generatedLine++;
      generatedColumn = 0;
    }
    const segment = data.slice(start, end).trim();
    start = end + 1;
    if (segment) {
      const state = {index: 0};
      const mapping: DecodedMapping = {generatedLine, generatedColumn};
      try {
        generatedColumn += decodeVlq(segment, state);
        if (generatedColumn < 0) throw new Error('Invalid generated column');
        mapping.generatedColumn = generatedColumn;
        if (state.index < segment.length) {
          sourceIndex += decodeVlq(segment, state);
          originalLine += decodeVlq(segment, state);
          originalColumn += decodeVlq(segment, state);
          if (
            sourceIndex < 0 ||
            sourceIndex >= map.sources.length ||
            originalLine < 0 ||
            originalColumn < 0
          ) {
            throw new Error('Invalid original position');
          }
          mapping.sourceIndex = sourceIndex;
          mapping.source = map.sources[sourceIndex];
          mapping.originalLine = originalLine + 1;
          mapping.originalColumn = originalColumn;
          if (state.index < segment.length) {
            nameIndex += decodeVlq(segment, state);
            mapping.name = map.names?.[nameIndex];
            if (
              strict &&
              (mapping.name === undefined || state.index !== segment.length)
            )
              throw new Error('Invalid name mapping');
          }
        }
      } catch (error) {
        if (strict) throw error;
        // Preserve the offline inspector's best-effort recovery from malformed segments.
        continue;
      }
      visit(mapping);
    }
  }
}

export function decodeMappings(map: SourceMapV3): DecodedMapping[] {
  const mappings: DecodedMapping[] = [];
  visitMappings(map, false, mapping => mappings.push(mapping));
  return mappings;
}

export interface OriginalPosition {
  sourceIndex: number;
  originalLine: number;
  originalColumn: number;
}

export const MAX_GENERATED_POSITIONS = 1024;

// Match the first mapped column at or after each request on the same original line.
// Only keep requested positions, even for multi-million-segment maps.
export function lookupGeneratedPositions(
  map: SourceMapV3,
  positions: OriginalPosition[],
  limit = MAX_GENERATED_POSITIONS,
) {
  const results = positions.map(
    () => [] as Array<{generatedLine: number; generatedColumn: number}>,
  );
  const best = positions.map(() => Infinity);
  const requests = new Map<number, Map<number, number[]>>();
  positions.forEach(({sourceIndex, originalLine}, index) => {
    const lines = requests.get(sourceIndex) ?? new Map<number, number[]>();
    const line = lines.get(originalLine) ?? [];
    line.push(index);
    lines.set(originalLine, line);
    requests.set(sourceIndex, lines);
  });
  let hits = 0;
  visitMappings(
    map,
    true,
    ({
      sourceIndex,
      originalLine,
      originalColumn,
      generatedLine,
      generatedColumn,
    }) => {
      const line = requests.get(sourceIndex)?.get(originalLine);
      if (!line) return;
      for (const index of line) {
        if (
          originalColumn < positions[index].originalColumn ||
          originalColumn > best[index]
        )
          continue;
        if (originalColumn < best[index]) {
          best[index] = originalColumn;
          hits -= results[index].length;
          results[index] = [];
        }
        if (++hits > limit)
          throw new Error('Too many matching generated positions');
        results[index].push({generatedLine, generatedColumn});
      }
    },
  );
  return results;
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
