/**
 * @license
 * Copyright 2026 Browser-CLI
 * SPDX-License-Identifier: Apache-2.0
 */

import os from 'node:os';
import path from 'node:path';

import {parseEnvBoolean} from './browserInvariants.js';
import {loadUserConfigFile} from './ConfigParser.js';
import {RUNTIME_DIR_NAME} from './constants.js';
import {getRuntimeConfigStore} from './RuntimeConfigStore.js';
import {type GlobalConfig, type SystemConfig, validateGlobalConfig} from './schema.js';

export type {GlobalConfig, SystemConfig};

export interface ResolvedConfig {
  browserUrl?: string;
  wsEndpoint?: string;
  headless: boolean;
  executablePath?: string;
  runtimeDirName: string;
  debug: boolean;
  cloak: boolean;
  jsStealth: boolean;
  fullStealthArgs: boolean;
}

export interface ResolvedToolResultRecordingConfig {
  enabled: boolean;
  outputDir: string;
}

export function getEnvValue(key: string, defaultValue?: string): string | undefined {
  const value = process.env[key];
  return value === undefined || value === '' ? defaultValue : value;
}

export function getEnvNumber(key: string, defaultValue?: number): number | undefined {
  const value = process.env[key];
  if (value === undefined || value === '') return defaultValue;
  const parsed = Number(value);
  return Number.isNaN(parsed) ? defaultValue : parsed;
}

export function getEnvBoolean(key: string, defaultValue?: boolean): boolean | undefined {
  return parseEnvBoolean(process.env[key]) ?? defaultValue;
}

export function loadUserConfig(filePath?: string): GlobalConfig {
  return loadUserConfigFile(filePath);
}

export function resolveConfig(envArgs?: Partial<GlobalConfig>): ResolvedConfig {
  const m = validateGlobalConfig({...loadUserConfig(), ...envArgs});
  return {
    browserUrl: m.browserUrl || undefined,
    wsEndpoint: m.wsEndpoint || undefined,
    headless: m.headless ?? false,
    executablePath: m.executablePath,
    runtimeDirName: m.runtimeDirName ?? RUNTIME_DIR_NAME,
    debug: m.debug ?? false,
    cloak: m.cloak ?? false,
    jsStealth: m.jsStealth ?? false,
    fullStealthArgs: m.fullStealthArgs ?? false,
  };
}

export function getToolResultRecordingConfig(): ResolvedToolResultRecordingConfig {
  const cfg = getRuntimeConfigStore().get();
  const outputDir =
    getEnvValue('BROWSER_TOOL_RESULTS_DIR') ??
    cfg.toolResultRecording?.outputDir ??
    (cfg.outputDir ? path.join(cfg.outputDir, 'tool-results') : path.join(os.homedir(), '.browsercli', 'tool-results'));
  return {
    enabled: getEnvBoolean('BROWSER_RECORD_TOOL_RESULTS') ?? cfg.toolResultRecording?.enabled ?? false,
    outputDir,
  };
}
