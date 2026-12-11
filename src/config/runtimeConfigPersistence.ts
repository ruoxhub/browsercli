/**
 * @license
 * Copyright 2026 Browser-CLI
 * SPDX-License-Identifier: Apache-2.0
 */

import {existsSync, mkdirSync, readFileSync, unlinkSync, writeFileSync} from 'node:fs';
import os from 'node:os';
import {dirname, join} from 'node:path';

import {type GlobalConfig, validateGlobalConfig} from './schema.js';

export const RUNTIME_CONFIG_PATH = join(os.homedir(), '.browsercli', 'runtime-config.json');

export function loadCachedRuntimeConfig(): Partial<GlobalConfig> | undefined {
  if (!existsSync(RUNTIME_CONFIG_PATH)) return undefined;
  try {
    const raw = JSON.parse(readFileSync(RUNTIME_CONFIG_PATH, 'utf8').replace(/^\uFEFF/, '')) as object;
    const validated = validateGlobalConfig({...raw});
    return validated.browser !== undefined ? {browser: validated.browser} : undefined;
  } catch {
    return undefined;
  }
}

export function persistRuntimeConfig(config: GlobalConfig): void {
  const persisted: Partial<GlobalConfig> = config.browser !== undefined ? {browser: config.browser} : {};
  try {
    mkdirSync(dirname(RUNTIME_CONFIG_PATH), {recursive: true});
    writeFileSync(RUNTIME_CONFIG_PATH, JSON.stringify(persisted, null, 2), 'utf8');
  } catch (err) {
    console.error('[runtime-config] 保存缓存失败:', err);
  }
}

export function shouldAutoConnectOnStartup(config: GlobalConfig): boolean {
  const b = config.browser;
  return Boolean(
    b?.autoConnect || b?.wsEndpoint || b?.browserURL ||
    (config as Record<string, unknown>).autoConnect || config.wsEndpoint || config.browserUrl,
  );
}

export function deleteRuntimeConfig(): boolean {
  try {
    unlinkSync(RUNTIME_CONFIG_PATH);
    return true;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return true;
    console.error('[runtime-config] 删除缓存失败:', err);
    return false;
  }
}
