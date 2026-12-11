/**
 * @license
 * Copyright 2026 Browser-CLI
 * SPDX-License-Identifier: Apache-2.0
 */

import type {BrowserManagerConfig} from '../types/browser.js';

import {getEnvBoolean, getEnvNumber, getEnvValue} from './resolver.js';
import {getRuntimeConfigStore} from './RuntimeConfigStore.js';
import {type GlobalConfig, type SystemConfig, SystemConfigSchema, validateSystemConfig} from './schema.js';

type Kind = 'boolean' | 'number' | 'value';
type FieldSpec = readonly [keyof BrowserManagerConfig, string, Kind, (boolean | number | string)?, (keyof GlobalConfig)?];

const BROWSER_FIELDS: readonly FieldSpec[] = [
  ['headless', 'BROWSER_HEADLESS', 'boolean', true, 'headless'],
  ['isolated', 'BROWSER_ISOLATED', 'boolean', true, 'isolated'],
  ['useStealthScripts', 'USE_STEALTH_SCRIPTS', 'boolean', false],
  ['jsStealth', 'BROWSER_JS_STEALTH', 'boolean', false, 'jsStealth'],
  ['cloak', 'BROWSER_CLOAK', 'boolean', false, 'cloak'],
  ['fullStealthArgs', 'BROWSER_FULL_STEALTH_ARGS', 'boolean', false, 'fullStealthArgs'],
  ['minimalStealth', 'BROWSER_MINIMAL_STEALTH', 'boolean', true, 'minimalStealth'],
  ['executablePath', 'BROWSER_EXECUTABLE_PATH', 'value', undefined, 'executablePath'],
  ['channel', 'BROWSER_CHANNEL', 'value', undefined, 'channel'],
  ['autoConnect', 'BROWSER_AUTO_CONNECT', 'boolean', undefined, 'autoConnect'],
  ['browserURL', 'BROWSER_URL', 'value', undefined, 'browserUrl'],
  ['wsEndpoint', 'BROWSER_WS_ENDPOINT', 'value', undefined, 'wsEndpoint'],
  ['remoteDebuggingUrl', 'REMOTE_DEBUGGING_URL', 'value'],
  ['remoteDebuggingPort', 'REMOTE_DEBUGGING_PORT', 'number'],
  ['userDataDir', 'BROWSER_USER_DATA_DIR', 'value', undefined, 'userDataDir'],
  ['proxyServer', 'BROWSER_PROXY_SERVER', 'value', undefined, 'proxyServer'],
  ['browserPath', 'BROWSER_PATH', 'value'],
  ['userAgent', 'BROWSER_USER_AGENT', 'value'],
  ['acceptInsecureCerts', 'BROWSER_ACCEPT_INSECURE_CERTS', 'boolean', undefined, 'acceptInsecureCerts'],
  ['devtools', 'BROWSER_DEVTOOLS', 'boolean'],
  ['autoLaunch', 'BROWSER_AUTO_LAUNCH', 'boolean'],
  ['waitForBrowserTimeoutMs', 'BROWSER_WAIT_TIMEOUT_MS', 'number'],
  ['waitForBrowserPollMs', 'BROWSER_WAIT_POLL_MS', 'number'],
  ['timeout', 'BROWSER_TIMEOUT', 'number'],
  ['maxCollectedUrls', 'BROWSER_MAX_COLLECTED_URLS', 'number'],
  ['maxFilesPerCollect', 'BROWSER_MAX_FILES_PER_COLLECT', 'number'],
  ['maxTotalContentSize', 'BROWSER_MAX_TOTAL_CONTENT_SIZE', 'number'],
  ['maxSingleFileSize', 'BROWSER_MAX_SINGLE_FILE_SIZE', 'number'],
];

const ENV_GETTERS = {boolean: getEnvBoolean, number: getEnvNumber, value: getEnvValue};

export function buildBrowserManagerConfig(): BrowserManagerConfig {
  const fileConfig = getRuntimeConfigStore().get();
  const fileBrowser = fileConfig.browser;
  const config: BrowserManagerConfig = {
    headless: true, isolated: true, useStealthScripts: false, jsStealth: false,
    cloak: false, fullStealthArgs: false, minimalStealth: true,
  };

  for (const [key, envKey, kind, def, fallback] of BROWSER_FIELDS) {
    const val = ENV_GETTERS[kind](envKey) ?? fileBrowser?.[key as keyof typeof fileBrowser] ?? (fallback ? fileConfig[fallback] : undefined) ?? def;
    if (val !== undefined) (config as Record<string, unknown>)[key] = val;
  }

  const envWsHeaders = getEnvValue('BROWSER_WS_HEADERS');
  if (envWsHeaders) {
    try { config.wsHeaders = JSON.parse(envWsHeaders.replace(/^\uFEFF/, '')) as Record<string, string>; } catch { /* ignore */ }
  } else if (fileBrowser?.wsHeaders ?? fileConfig.wsHeaders) {
    config.wsHeaders = fileBrowser?.wsHeaders ?? fileConfig.wsHeaders;
  }

  const envArgs = getEnvValue('BROWSER_ARGS');
  if (envArgs) config.args = envArgs.split(',').map(s => s.trim()).filter(Boolean);
  else if (fileBrowser?.args) config.args = fileBrowser.args;

  const chromeArg = fileBrowser?.chromeArg ?? fileConfig.chromeArg;
  if (chromeArg) config.chromeArg = chromeArg;
  const ignoreDefaultChromeArg = fileBrowser?.ignoreDefaultChromeArg ?? fileConfig.ignoreDefaultChromeArg;
  if (ignoreDefaultChromeArg) config.ignoreDefaultChromeArg = ignoreDefaultChromeArg;
  if (fileBrowser?.viewport) config.viewport = fileBrowser.viewport;

  return config;
}

export function getBrowserManagerConfig(): BrowserManagerConfig { return buildBrowserManagerConfig(); }
export const getBrowserConfig = getBrowserManagerConfig;
export function getSystemConfig(): SystemConfig { return validateSystemConfig({browser: getBrowserManagerConfig(), debug: isDebugEnabled()}); }

export function validateConfig(config: SystemConfig): {valid: boolean; errors: string[]} {
  const result = SystemConfigSchema.safeParse(config);
  return result.success ? {valid: true, errors: []} : {valid: false, errors: result.error.issues.map(i => `${i.path.join('.')}: ${i.message}`)};
}

export function getEnv(key: string, defaultValue?: string): string | undefined { return getEnvValue(key, defaultValue); }
export function isDebugEnabled(): boolean {
  const debug = getEnvValue('DEBUG');
  return debug === 'true' || debug?.includes('mcp') || false;
}
