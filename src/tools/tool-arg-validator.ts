/**
 * @license
 * Copyright 2026 Browser-CLI
 * SPDX-License-Identifier: Apache-2.0
 */

import {zod} from '../third_party/index.js';
import type {
  NumberRange,
  ToolArgSpec,
  ToolArgSpecMap,
} from '../types/tool-manifest.js';

import {coerceToolArgValue} from '../utils/toolArgCoercion.js';

function levenshtein(a: string, b: string): number {
  const dp = Array.from({length: a.length + 1}, (_, i) => [i]);
  for (let j = 0; j <= b.length; j++) dp[0][j] = j;
  for (let i = 1; i <= a.length; i++)
    for (let j = 1; j <= b.length; j++)
      dp[i][j] = Math.min(
        dp[i - 1][j] + 1,
        dp[i][j - 1] + 1,
        dp[i - 1][j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1),
      );
  return dp[a.length][b.length];
}
function suggestSimilarKeys(
  input: string,
  candidates: readonly string[],
  limit = 3,
): string[] {
  const threshold = Math.max(3, Math.floor(input.length / 2));
  return candidates
    .map(key => ({
      key,
      dist: levenshtein(input.toLowerCase(), key.toLowerCase()),
    }))
    .filter(item => item.dist <= threshold)
    .sort((a, b) => a.dist - b.dist)
    .slice(0, limit)
    .map(item => item.key);
}

export interface ValidationSuccess {
  ok: true;
  value: Record<string, unknown>;
}

export interface ValidationFailure {
  ok: false;
  error: string;
}

type TypeValidationResult = {ok: true; value: unknown} | ValidationFailure;

function normalizeRawArgs(
  toolName: string,
  rawArgs: Record<string, unknown>,
  specs: ToolArgSpecMap,
): ValidationSuccess | ValidationFailure {
  const normalized: Record<string, unknown> = {};
  const supportedKeys = Object.keys(specs);
  const supportedSet = new Set(supportedKeys);

  for (const [rawKey, value] of Object.entries(rawArgs)) {
    if (!supportedSet.has(rawKey)) {
      const suggestions = suggestSimilarKeys(rawKey, supportedKeys);
      const suggestionText = suggestions.length
        ? `（是否想用 ${suggestions.map(s => `--${s}`).join(' / ')}？）`
        : '';
      return {
        ok: false,
        error:
          `不支持参数 --${rawKey}${suggestionText}；` +
          `${toolName} 支持参数：${supportedKeys.join(', ')}`,
      };
    }
    if (!(rawKey in normalized)) {
      normalized[rawKey] = value;
    }
  }

  return {ok: true, value: normalized};
}

/**
 * 与 coerceNumber 对称：当 string 类型参数收到一个数字（纯远程 CLI 会把
 * 纯数字 ID 自动推断为 number），归一化为字符串，避免误报类型错误。
 */
function coerceString(value: unknown): unknown {
  if (typeof value === 'number' && Number.isFinite(value)) {
    return String(value);
  }

  return value;
}

function typeError(toolName: string, key: string, expected: string): string {
  return `${toolName} 的参数 ${key} 必须是${expected}`;
}

function validateType(
  toolName: string,
  key: string,
  spec: ToolArgSpec,
  value: unknown,
): TypeValidationResult {
  const coerced = coerceToolArgValue(value, spec);
  if (!coerced.ok) {
    const labels: Record<string, string> = {
      string: '字符串',
      number: '数字',
      boolean: '布尔值',
      'string[]': '字符串数组',
      object: 'JSON 对象',
      json: 'JSON 对象或数组',
    };
    return {
      ok: false,
      error: typeError(toolName, key, labels[spec.type] ?? spec.type),
    };
  }
  value = coerced.value;
  switch (spec.type) {
    case 'string': {
      return typeof value === 'string'
        ? {ok: true, value}
        : {ok: false, error: typeError(toolName, key, '字符串')};
    }
    case 'number': {
      const numValue = value;
      if (typeof numValue !== 'number' || !Number.isFinite(numValue)) {
        return {ok: false, error: typeError(toolName, key, '数字')};
      }
      const range: NumberRange | undefined = spec.range;
      if (range) {
        if (range.int && !Number.isInteger(numValue)) {
          return {
            ok: false,
            error: `${toolName} 的参数 ${key} 必须是整数`,
          };
        }
        if (range.min) {
          const violated = range.min.inclusive
            ? numValue < range.min.value
            : numValue <= range.min.value;
          if (violated) {
            return {
              ok: false,
              error: `${toolName} 的参数 ${key} 必须${range.min.inclusive ? '不小于' : '大于'} ${range.min.value}`,
            };
          }
        }
        if (range.max) {
          const violated = range.max.inclusive
            ? numValue > range.max.value
            : numValue >= range.max.value;
          if (violated) {
            return {
              ok: false,
              error: `${toolName} 的参数 ${key} 必须${range.max.inclusive ? '不超过' : '小于'} ${range.max.value}`,
            };
          }
        }
      }
      return {ok: true, value: numValue};
    }
    case 'boolean': {
      return typeof value === 'boolean'
        ? {ok: true, value}
        : {ok: false, error: typeError(toolName, key, '布尔值')};
    }
    case 'string[]':
      return Array.isArray(value) &&
        value.every(item => typeof item === 'string')
        ? {ok: true, value}
        : {ok: false, error: typeError(toolName, key, '字符串数组')};
    case 'object':
      return value !== null &&
        typeof value === 'object' &&
        !Array.isArray(value)
        ? {ok: true, value}
        : {
            ok: false,
            error: `${toolName} 的参数 ${key} 必须是 JSON 对象（提示：用 --data '{...}' 或 --file params.json 传递）`,
          };
    case 'json':
      // 接受已解析的对象/数组，或 JSON 字符串（CLI 以字符串传入）。
      if (typeof value === 'string') {
        try {
          value = JSON.parse(value);
        } catch {
          return {
            ok: false,
            error: `${toolName} 的参数 ${key} 必须是合法 JSON`,
          };
        }
      }
      return value !== null && typeof value === 'object'
        ? {ok: true, value}
        : {
            ok: false,
            error: `${toolName} 的参数 ${key} 必须是 JSON 对象或数组`,
          };
    default:
      return {ok: true, value};
  }
}

/**
 * 如果 rawArgs 包裹在 { args: {...} } 中且 schema 没有 "args" 字段，
 * 则解包返回内层对象；否则原样返回。
 */
function unwrapArgsWrapper(
  rawArgs: Record<string, unknown>,
  specs: ToolArgSpecMap,
): Record<string, unknown> {
  const inner = rawArgs.args;
  if (
    typeof inner === 'object' &&
    inner !== null &&
    !Array.isArray(inner) &&
    !('args' in specs)
  ) {
    return inner as Record<string, unknown>;
  }
  return rawArgs;
}

export interface ToolInputSource {
  toolName: string;
  argSpecs?: ToolArgSpecMap;
  schema?: zod.ZodRawShape;
}

function hasZodEffects(field: zod.ZodTypeAny): boolean {
  let current: zod.ZodTypeAny = field;
  while (current) {
    if (current instanceof zod.ZodEffects) return true;
    if (
      current instanceof zod.ZodOptional ||
      current instanceof zod.ZodNullable
    ) {
      current = current.unwrap();
      continue;
    }
    if (current instanceof zod.ZodDefault) {
      current = current.removeDefault();
      continue;
    }
    break;
  }
  return false;
}

export function validateToolInput(
  {toolName, argSpecs: specs, schema}: ToolInputSource,
  rawArgs: Record<string, unknown>,
): ValidationSuccess | ValidationFailure {
  const actualArgs =
    rawArgs && typeof rawArgs === 'object' && 'args' in rawArgs && rawArgs.args
      ? unwrapArgsWrapper(rawArgs, specs ?? {})
      : rawArgs;

  if (!specs || Object.keys(specs).length === 0) {
    return {ok: true, value: actualArgs};
  }

  const normalizedRawArgs = normalizeRawArgs(toolName, actualArgs, specs);
  if (!normalizedRawArgs.ok) {
    return normalizedRawArgs;
  }

  const normalized: Record<string, unknown> = {};

  for (const [key, spec] of Object.entries(specs)) {
    const value =
      normalizedRawArgs.value[key] !== undefined
        ? normalizedRawArgs.value[key]
        : spec.defaultValue;

    if (spec.required && (value === undefined || value === '')) {
      return {
        ok: false,
        error: `${toolName} 的参数 ${key} 不能为空`,
      };
    }

    if (value === undefined) {
      continue;
    }

    const typeResult = validateType(toolName, key, spec, value);
    if (!typeResult.ok) {
      return typeResult as ValidationFailure;
    }

    let validatedValue = typeResult.value;

    if (
      spec.enum &&
      typeof validatedValue === 'string' &&
      !spec.enum.includes(validatedValue)
    ) {
      return {
        ok: false,
        error: `${toolName} 的参数 ${key} 仅支持：${spec.enum.join(', ')}`,
      };
    }

    // 字段级 ZodEffects 与 spec 校验在同一次遍历内完成。
    // 根级 z.object(...).refine/transform 不在支持范围：ToolDefinition.schema
    // 本身是 ZodRawShape，不存在根级 ZodEffect 挂载点。
    const field = schema?.[key];
    if (field && hasZodEffects(field)) {
      const parsed = field.safeParse(validatedValue);
      if (!parsed.success) {
        const msg = parsed.error.issues.map(i => i.message).join('; ');
        return {
          ok: false,
          error: `${toolName} 的参数 ${key} 无效：${msg}`,
        };
      }
      validatedValue = parsed.data;
    }

    normalized[key] = validatedValue;
  }

  return {ok: true, value: normalized};
}
