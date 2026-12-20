/**
 * @license
 * Copyright 2026 Browser-CLI
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * `browsercli start` 选项的 CLI 侧薄适配器：
 * - 从 `src/config/options.ts` 派生 yargs 选项表；
 * - 仅将显式传入的 CLI flag 序列化给 daemon spawn（不回填 config.json，ADR-0004）；
 * - 构造 `browser.connect` 负载时将优先级合并、URL 规范化与目标互斥校验统一委托给 `SessionConfig`。
 */

import type {Options} from 'yargs';

import {CHANNELS} from '../config/constants.js';
import {getCliOptions, toKebabCase} from '../config/options.js';
import {parseEnvBoolean} from '../config/schema.js';
import {
  resolveBrowserConnectPatch,
  type CliConfig,
} from '../config/SessionConfig.js';

import type {BrowserConnectOptions} from './types.js';

export {CHANNELS};

function buildStartYargsOptions(): Record<string, Options> {
  const derived: Record<string, Options> = {};
  const deferredCoerceKeys = new Set([
    'browserUrl',
    'wsEndpoint',
    'wsHeaders',
    'viewport',
  ]);
  for (const [key, opt] of Object.entries(getCliOptions())) {
    if (!opt) continue;
    const copy: Options = {...opt};
    if (deferredCoerceKeys.has(key)) {
      delete copy.coerce;
    }
    derived[key] = copy;
  }

  return {
    ...derived,
    noConsole: {type: 'boolean', hidden: true},
    consolePort: {type: 'number', hidden: true},
    force: {type: 'boolean', describe: '强制重新连接浏览器'},
    json: {type: 'boolean', describe: '以 JSON 格式输出结果'},
  };
}

export const START_YARGS_OPTIONS: Record<string, Options> =
  buildStartYargsOptions();

const BROWSER_CONNECT_KEYS = new Set([
  'browserUrl',
  'wsEndpoint',
  'wsHeaders',
  'autoConnect',
  'channel',
  'executablePath',
  'headless',
  'isolated',
  'userDataDir',
  'proxyServer',
  'chromeArg',
  'ignoreDefaultChromeArg',
  'acceptInsecureCerts',
  'viewport',
  'cloak',
  'minimalStealth',
  'fullStealthArgs',
  'jsStealth',
]);

/** 仅 CLI 侧消费、不透传给 daemon spawn 的选项 */
const NON_SPAWN_KEYS = new Set(['json', 'force', 'viewport']);

function parseBool(val: unknown): boolean | undefined {
  if (typeof val === 'boolean') return val;
  if (typeof val === 'string') return parseEnvBoolean(val);
  return undefined;
}

/** 仅将显式传入的 yargs CLI 参数序列化为 daemon spawn 参数（不回填 config.json）。 */
export function serializeStartFlags(argv: Record<string, unknown>): string[] {
  const args: string[] = [];

  for (const key of Object.keys(START_YARGS_OPTIONS)) {
    if (NON_SPAWN_KEYS.has(key)) continue;
    const value = argv[key];
    if (value === undefined || value === null) continue;
    const kebab = toKebabCase(key);
    if (typeof value === 'boolean') {
      args.push(value ? `--${kebab}` : `--no-${kebab}`);
    } else if (Array.isArray(value)) {
      for (const item of value) {
        args.push(`--${kebab}=${String(item)}`);
      }
    } else {
      const serialized =
        typeof value === 'object' ? JSON.stringify(value) : String(value);
      args.push(`--${kebab}=${serialized}`);
    }
  }

  return args;
}

/** 判断命令行是否显式传入了浏览器连接/启动参数。 */
export function hasExplicitBrowserFlags(
  argv: Record<string, unknown>,
): boolean {
  for (const key of BROWSER_CONNECT_KEYS) {
    if (argv[key] !== undefined) return true;
  }
  return false;
}

/** 构造并校验 `browser.connect` 请求体（严格按 ADR-0004：CLI > env > config.json）。 */
export function buildBrowserConnectOptions(
  argv: Record<string, unknown>,
  rawConfigInput: CliConfig = {},
  env: NodeJS.ProcessEnv = process.env,
): BrowserConnectOptions {
  const normalized = resolveBrowserConnectPatch({
    argv,
    fileArgs: rawConfigInput,
    env,
  });
  const options: BrowserConnectOptions = {};
  for (const [k, v] of Object.entries(normalized)) {
    if (v !== undefined) {
      (options as Record<string, unknown>)[k] = v;
    }
  }

  const force = parseBool(argv.force);
  if (force !== undefined) options.force = force;

  return options;
}
