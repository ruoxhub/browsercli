/**
 * @license
 * Copyright 2026 Browser-CLI
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * `browsercli start` 选项的唯一 L3 正向投影适配器：
 * - 从框架无关的 L0 `SESSION_OPTION_SPECS`（`getCliFlagSpecs()`）正向投影为 yargs Options；
 * - 挂载幂等 `coerce` 实现 `ensureDaemon()` 前 fail-fast 校验，不再剥离 coerce；
 * - 仅将显式传入的 CLI flag 序列化给 daemon spawn（不回填 config.json，ADR-0004）；
 * - 构造 `browser.connect` 负载统一委托给 `SessionConfig`。
 */

import type {Options} from 'yargs';

import {CHANNELS} from '../config/constants.js';
import {
  type ConfigOptionSpec,
  getBrowserConnectPatchSpecs,
  getCliFlagSpecs,
  toKebabCase,
} from '../config/options.js';
import {parseEnvBoolean} from '../config/schema.js';
import {
  resolveBrowserConnectPatch,
  type CliConfig,
} from '../config/SessionConfig.js';

import type {BrowserConnectOptions} from './types.js';

export {CHANNELS};

function toYargsOption(spec: ConfigOptionSpec): Options {
  const opt: Options = {
    type: spec.type,
    describe: spec.describe,
  };
  if (spec.type === 'array') {
    opt.string = true;
  }
  if (spec.alias !== undefined) {
    opt.alias = Array.isArray(spec.alias) ? [...spec.alias] : spec.alias;
  }
  if (spec.choices !== undefined) {
    opt.choices = [...spec.choices];
  }
  if (spec.hidden !== undefined) {
    opt.hidden = spec.hidden;
  }
  // 故意不设置 default：保证 serializeStartFlags 只透传用户显式输入的 flag（ADR-0004）
  if (spec.defaultDescription !== undefined) {
    opt.defaultDescription = spec.defaultDescription;
  } else if (spec.default !== undefined) {
    opt.defaultDescription = JSON.stringify(spec.default);
  }
  if (spec.parse) {
    opt.coerce = spec.parse;
  }
  return opt;
}

function buildStartYargsOptions(): Record<string, Options> {
  const derived: Record<string, Options> = {};
  for (const [key, spec] of Object.entries(getCliFlagSpecs())) {
    if (!spec) continue;
    derived[key] = toYargsOption(spec);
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

const BROWSER_CONNECT_KEYS: ReadonlySet<string> = new Set(
  getBrowserConnectPatchSpecs().map(entry => entry.topKey),
);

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
