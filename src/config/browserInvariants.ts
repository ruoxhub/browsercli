/**
 * @license
 * Copyright 2026 Browser-CLI
 * SPDX-License-Identifier: Apache-2.0
 */

export const ENV_TRUE_VALUES: readonly string[] = ['true', '1', 'yes', 'on'];
export const ENV_FALSE_VALUES: readonly string[] = ['false', '0', 'no', 'off'];

export function parseEnvBoolean(
  value: string | undefined,
): boolean | undefined {
  const normalized = value?.toLowerCase().trim();
  if (!normalized) return undefined;
  if (ENV_TRUE_VALUES.includes(normalized)) return true;
  if (ENV_FALSE_VALUES.includes(normalized)) return false;
  return undefined;
}

export function getEnvFlag(key: string): boolean | undefined {
  return parseEnvBoolean(process.env[key]);
}
