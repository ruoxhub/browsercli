/**
 * @license
 * Copyright 2026 Browser-CLI
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * 场景值解析：literal / cookie / saved / secret，以及 JSON 路径取值与秘密脱敏。
 */

import type {ScenarioValueSource} from './schema.js';

export const REDACTED = '[REDACTED]';

export class ScenarioValueError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ScenarioValueError';
  }
}

export interface ScenarioValueContext {
  cookies: Record<string, string>;
  saved: Map<string, string | number>;
  secrets: Record<string, string>;
}

/**
 * 解析点号路径（支持数组下标），例如 `data.items[0].token`、`$.user.id`。
 */
export function resolveJsonPath(value: unknown, rawPath: string): unknown {
  let path = rawPath.trim();
  if (path.startsWith('$')) {
    path = path.slice(1);
  }
  if (path.startsWith('.')) {
    path = path.slice(1);
  }
  if (!path) return value;

  const segments: Array<string | number> = [];
  const tokenPattern = /([^.[\]]+)|\[(\d+)\]/g;
  let match: RegExpExecArray | null;
  while ((match = tokenPattern.exec(path)) !== null) {
    if (match[1] !== undefined) {
      segments.push(match[1]);
    } else if (match[2] !== undefined) {
      segments.push(Number(match[2]));
    }
  }

  let current: unknown = value;
  for (const segment of segments) {
    if (current === null || current === undefined) {
      throw new ScenarioValueError(`JSON 路径 ${rawPath} 不存在`);
    }
    if (typeof segment === 'number') {
      if (!Array.isArray(current)) {
        throw new ScenarioValueError(`JSON 路径 ${rawPath} 期望数组`);
      }
      if (segment < 0 || segment >= current.length) {
        throw new ScenarioValueError(`JSON 路径 ${rawPath} 下标越界`);
      }
      current = current[segment];
    } else {
      if (typeof current !== 'object') {
        throw new ScenarioValueError(`JSON 路径 ${rawPath} 期望对象`);
      }
      const record = current as Record<string, unknown>;
      if (!(segment in record)) {
        throw new ScenarioValueError(
          `JSON 路径 ${rawPath} 缺少字段 ${segment}`,
        );
      }
      current = record[segment];
    }
  }
  return current;
}

export function toScalarValue(value: unknown, label: string): string | number {
  if (typeof value === 'string' || typeof value === 'number') {
    return value;
  }
  if (typeof value === 'boolean') {
    return String(value);
  }
  throw new ScenarioValueError(
    `${label} 必须是字符串、数字或布尔值，实际为 ${value === null ? 'null' : typeof value}`,
  );
}

export async function resolveScenarioValue(
  source: ScenarioValueSource,
  context: ScenarioValueContext,
): Promise<string> {
  switch (source.source) {
    case 'literal':
      return String(source.value);
    case 'cookie': {
      if (!(source.name in context.cookies)) {
        throw new ScenarioValueError(`cookie 不存在: ${source.name}`);
      }
      return context.cookies[source.name];
    }
    case 'saved': {
      const value = context.saved.get(source.name);
      if (value === undefined) {
        throw new ScenarioValueError(`saved 值不存在: ${source.name}`);
      }
      return String(value);
    }
    case 'secret': {
      if (!(source.name in context.secrets)) {
        throw new ScenarioValueError(`secret 未声明: ${source.name}`);
      }
      return context.secrets[source.name];
    }
  }
}

export function saveResponseValue(
  context: ScenarioValueContext,
  name: string,
  jsonValue: unknown,
  path?: string,
): string | number {
  const picked = path ? resolveJsonPath(jsonValue, path) : jsonValue;
  const scalar = toScalarValue(picked, `saveResponse(${name})`);
  context.saved.set(name, scalar);
  return scalar;
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * 递归脱敏：把已声明 secret 的字面值替换为 [REDACTED]。
 * 同时收集 secret 值出现的通用模式（空串忽略）。
 */
export function createSecretRedactor(
  secrets: Record<string, string>,
): (value: unknown) => unknown {
  const secretValues = Array.from(
    new Set(Object.values(secrets).filter(value => value.length > 0)),
  ).sort((a, b) => b.length - a.length);

  const redactString = (input: string): string => {
    let output = input;
    for (const secret of secretValues) {
      if (output.includes(secret)) {
        output = output.replace(
          new RegExp(escapeRegExp(secret), 'g'),
          REDACTED,
        );
      }
    }
    return output;
  };

  const walk = (value: unknown): unknown => {
    if (typeof value === 'string') return redactString(value);
    if (Array.isArray(value)) return value.map(walk);
    if (value && typeof value === 'object') {
      const out: Record<string, unknown> = {};
      for (const [key, item] of Object.entries(
        value as Record<string, unknown>,
      )) {
        out[key] = walk(item);
      }
      return out;
    }
    return value;
  };

  return walk;
}
