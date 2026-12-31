/**
 * @license
 * Copyright 2026 Browser-CLI
 * SPDX-License-Identifier: Apache-2.0
 */

import type {ToolArgSpec} from '../types/tool-manifest.js';

export type CoercionErrorReason =
  | 'expected_string'
  | 'expected_number'
  | 'expected_boolean'
  | 'expected_string_array'
  | 'expected_object'
  | 'invalid_json'
  | 'expected_json_container';
export type CoerceResult<T = unknown> =
  | {ok: true; value: T}
  | {ok: false; reason: CoercionErrorReason};

export function parseFiniteNumber(raw: string): number | undefined {
  if (!/^[+-]?(\d+(\.\d+)?|\.\d+)([eE][+-]?\d+)?$/.test(raw.trim()))
    return undefined;
  const value = Number(raw);
  return Number.isFinite(value) ? value : undefined;
}

export function parseBooleanString(raw: string): boolean | undefined {
  const value = raw.trim().toLowerCase();
  if (value === 'true' || value === '1') return true;
  if (value === 'false' || value === '0') return false;
  return undefined;
}

function parseJson(raw: string): unknown | undefined {
  try {
    return JSON.parse(raw);
  } catch {
    return undefined;
  }
}

export function coerceToolArgValue(
  raw: unknown,
  spec: Pick<ToolArgSpec, 'type'>,
): CoerceResult {
  switch (spec.type) {
    case 'string':
      if (typeof raw === 'string') return {ok: true, value: raw};
      if (typeof raw === 'number' && Number.isFinite(raw))
        return {ok: true, value: String(raw)};
      return {ok: false, reason: 'expected_string'};
    case 'number': {
      if (typeof raw === 'number' && Number.isFinite(raw))
        return {ok: true, value: raw};
      if (typeof raw === 'string') {
        const value = parseFiniteNumber(raw);
        if (value !== undefined) return {ok: true, value};
      }
      return {ok: false, reason: 'expected_number'};
    }
    case 'boolean': {
      if (typeof raw === 'boolean') return {ok: true, value: raw};
      if (typeof raw === 'string') {
        const value = parseBooleanString(raw);
        if (value !== undefined) return {ok: true, value};
      }
      return {ok: false, reason: 'expected_boolean'};
    }
    case 'string[]': {
      const value =
        typeof raw === 'string'
          ? parseJson(raw)
          : Array.isArray(raw) && raw.length === 1 && typeof raw[0] === 'string'
            ? (parseJson(raw[0]) ?? raw)
            : raw;
      return Array.isArray(value) &&
        value.every(item => typeof item === 'string')
        ? {ok: true, value}
        : {ok: false, reason: 'expected_string_array'};
    }
    case 'object': {
      const value = typeof raw === 'string' ? parseJson(raw) : raw;
      return value !== null &&
        typeof value === 'object' &&
        !Array.isArray(value)
        ? {ok: true, value}
        : {ok: false, reason: 'expected_object'};
    }
    case 'json': {
      const value = typeof raw === 'string' ? parseJson(raw) : raw;
      if (typeof raw === 'string' && value === undefined)
        return {ok: false, reason: 'invalid_json'};
      return value !== null && typeof value === 'object'
        ? {ok: true, value}
        : {ok: false, reason: 'expected_json_container'};
    }
  }
}

export function coerceUntypedCliValue(raw: unknown): unknown {
  if (typeof raw !== 'string') return raw;
  const parsed = parseJson(raw);
  if (
    parsed !== undefined &&
    (raw.trim().startsWith('{') || raw.trim().startsWith('['))
  )
    return parsed;
  const bool = parseBooleanString(raw);
  if (bool !== undefined && /^(true|false)$/i.test(raw.trim())) return bool;
  const number = parseFiniteNumber(raw);
  return number === undefined ? raw : number;
}
