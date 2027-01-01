/**
 * @license
 * Copyright 2026 Browser-CLI
 * SPDX-License-Identifier: Apache-2.0
 */

import {existsSync, readFileSync} from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {isDeepStrictEqual} from 'node:util';

import type {BrowserManagerConfig} from '../types/browser.js';
import {getErrorMessage} from '../utils/errors.js';

import type {ConfigLocator} from './ConfigLocator.js';
import {defaultConfigLocator} from './ConfigLocator.js';
import {CHANNELS} from './constants.js';
import {
  type ConfigOptionSpec,
  DEFAULT_FILESYSTEM_ROOT,
  DEFAULT_OUTPUT_MAX_SIZE,
  getBrowserConnectPatchSpecs,
  getCliFlagSpecs,
  getConfigAliasMap,
  getHoistableBrowserKeyPairs,
  getKnownConfigKeys,
  getOptionDefaults,
  getTopLevelEnvEntries,
  isReloadableOption,
  normalizeBrowserUrl,
  parseOptionValue,
  SESSION_OPTION_SPECS,
  SessionConfigError,
  type SessionOptionKey,
  toKebabCase,
  validateConfigConflicts,
  validateConfigImplications,
} from './options.js';
import {
  type BrowserConfig,
  BrowserConfigSchema,
  OUTPUT_FORMATS,
  type OutputFormat,
  parseEnvBoolean,
  type SessionConfigData,
  validateSessionConfig,
} from './schema.js';

export {
  type ConfigValidationErrorCode,
  normalizeBrowserUrl,
  SessionConfigError,
} from './options.js';

export interface ResolvedToolResultRecordingConfig {
  enabled: boolean;
  outputDir: string;
  outputMaxSize: number;
}

export interface ParseConfigFileOptions {
  strict?: boolean;
}

export interface LoadUserConfigOptions {
  locator?: ConfigLocator;
  env?: NodeJS.ProcessEnv;
}

export interface SessionConfigCreateOptions {
  cliArgs?: Partial<SessionConfigData>;
  envArgs?: Partial<SessionConfigData>;
  fileArgs?: Partial<SessionConfigData>;
  configPath?: string;
  env?: NodeJS.ProcessEnv;
  suppressUsageStatisticsNotice?: boolean;
  validate?: boolean;
  applyDefaults?: boolean;
}

const DEEP_MERGE_KEYS = new Set<string>(['browser', 'toolResultRecording']);
const KNOWN_CONFIG_KEYS = new Set<string>(Object.keys(SESSION_OPTION_SPECS));
const KNOWN_STRICT_FILE_KEYS = getKnownConfigKeys();
const CONFIG_ALIAS_MAP = getConfigAliasMap();
const HOISTABLE_BROWSER_KEYS = getHoistableBrowserKeyPairs();
const BROWSER_CONNECT_PATCH_SPECS = getBrowserConnectPatchSpecs();
const FORBIDDEN_FILE_KEYS = new Set(['config', 'help', 'version']);
const FORBIDDEN_SET_KEYS = new Set([
  'config',
  'help',
  'version',
  'viaCli',
  'browser',
  'toolResultRecording',
]);
const CHANNEL_SET = new Set<string>(CHANNELS);
const OUTPUT_FORMAT_SET = new Set<string>(OUTPUT_FORMATS);

const isKnownConfigKey = (key: string): key is SessionOptionKey =>
  KNOWN_CONFIG_KEYS.has(key);

function readEnvString(
  env: NodeJS.ProcessEnv,
  key: string,
): string | undefined {
  const val = env[key];
  return val === undefined || val === '' ? undefined : val;
}

function readEnvNumber(
  env: NodeJS.ProcessEnv,
  key: string,
): number | undefined {
  const raw = readEnvString(env, key);
  if (raw === undefined) return undefined;
  const parsed = Number(raw);
  return Number.isNaN(parsed) ? undefined : parsed;
}

function readEnvBool(env: NodeJS.ProcessEnv, key: string): boolean | undefined {
  return parseEnvBoolean(env[key]);
}

function hasActiveBrowserTarget(
  tier: Readonly<Partial<SessionConfigData>>,
): boolean {
  const b = tier.browser;
  return Boolean(
    tier.browserUrl ||
    tier.wsEndpoint ||
    tier.autoConnect === true ||
    tier.channel ||
    tier.executablePath ||
    b?.browserURL ||
    b?.wsEndpoint ||
    b?.autoConnect === true ||
    b?.channel ||
    b?.executablePath ||
    b?.remoteDebuggingUrl,
  );
}

function clearBrowserTargets(target: Partial<SessionConfigData>): void {
  delete target.browserUrl;
  delete target.wsEndpoint;
  delete target.wsHeaders;
  delete target.autoConnect;
  delete target.channel;
  delete target.executablePath;
  if (target.browser) {
    const nextBrowser: BrowserConfig = {...target.browser};
    delete nextBrowser.browserURL;
    delete nextBrowser.wsEndpoint;
    delete nextBrowser.wsHeaders;
    delete nextBrowser.autoConnect;
    delete nextBrowser.channel;
    delete nextBrowser.executablePath;
    delete nextBrowser.remoteDebuggingUrl;
    target.browser = nextBrowser;
  }
}

function normalizeTier(
  tier: Readonly<Partial<SessionConfigData>>,
): Partial<SessionConfigData> {
  const copy: Partial<SessionConfigData> = {...tier};
  if (
    copy.browser &&
    typeof copy.browser === 'object' &&
    !Array.isArray(copy.browser)
  ) {
    const b = {...copy.browser};
    for (const [bKey, topKey] of HOISTABLE_BROWSER_KEYS) {
      if (copy[topKey] === undefined && b[bKey] !== undefined) {
        (copy as Record<string, unknown>)[topKey] = b[bKey];
      }
    }
    copy.browser = b;
  }
  return copy;
}

function copyOption<K extends keyof SessionConfigData>(
  target: Partial<SessionConfigData>,
  source: Readonly<Partial<SessionConfigData>>,
  key: K,
): void {
  if (key in source && source[key] !== undefined) target[key] = source[key];
  else delete target[key];
}

/**
 * 按递增优先级合并多个配置层；若高优先级层指定了任意浏览器连接目标，
 * 则自动抑制低优先级层中互斥的连接目标（ADR-0004）。
 */
export function mergeConfigTiers(
  ...tiers: Array<Readonly<Partial<SessionConfigData>> | undefined>
): SessionConfigData {
  const merged: Partial<SessionConfigData> = {};
  for (const rawTier of tiers) {
    if (!rawTier) continue;
    const tier = normalizeTier(rawTier);
    if (hasActiveBrowserTarget(tier)) {
      clearBrowserTargets(merged);
    }
    for (const [key, value] of Object.entries(tier)) {
      if (value === undefined) continue;
      if (
        DEEP_MERGE_KEYS.has(key) &&
        typeof value === 'object' &&
        value !== null &&
        !Array.isArray(value)
      ) {
        const prev = (merged as Record<string, unknown>)[key];
        (merged as Record<string, unknown>)[key] =
          prev && typeof prev === 'object' && !Array.isArray(prev)
            ? {...(prev as object), ...(value as object)}
            : {...(value as object)};
      } else {
        (merged as Record<string, unknown>)[key] = value;
      }
    }
  }
  return merged as SessionConfigData;
}

function mergeReloadableTier(
  prev: Readonly<Partial<SessionConfigData>>,
  next: Readonly<Partial<SessionConfigData>>,
): Partial<SessionConfigData> {
  const merged: Partial<SessionConfigData> = {...prev};
  for (const name of Object.keys(SESSION_OPTION_SPECS)) {
    if (isKnownConfigKey(name) && isReloadableOption(name)) {
      copyOption(merged, next, name as keyof SessionConfigData);
    }
  }
  return merged;
}

/**
 * 将环境变量映射为结构化 `Partial<SessionConfigData>`，按 ADR-0004 参与四级合并。
 */
export function parseEnvConfig(
  env: NodeJS.ProcessEnv = process.env,
): Partial<SessionConfigData> {
  const out: Partial<SessionConfigData> = {};
  const browser: BrowserConfig = {};

  for (const {key, envKey, type} of getTopLevelEnvEntries()) {
    if (type === 'number') {
      const raw = readEnvString(env, envKey);
      if (raw !== undefined) {
        (out as Record<string, unknown>)[key] = parseOptionValue(key, raw);
      }
      continue;
    }
    const val =
      type === 'boolean'
        ? readEnvBool(env, envKey)
        : readEnvString(env, envKey);
    if (val !== undefined) {
      (out as Record<string, unknown>)[key] = val;
    }
  }

  const workerEntry =
    readEnvString(env, 'BROWSERCLI_ENTRY') ??
    readEnvString(env, 'PROXYCLI_ENTRY');
  if (workerEntry !== undefined) out.workerEntry = workerEntry;

  const envOutputFormat = readEnvString(env, 'BROWSERCLI_OUTPUT_FORMAT');
  if (envOutputFormat && OUTPUT_FORMAT_SET.has(envOutputFormat)) {
    out.outputFormat = envOutputFormat as OutputFormat;
  }

  const envIsolate =
    readEnvBool(env, 'BROWSERCLI_ISOLATE_WORKSPACE') ??
    readEnvBool(env, 'PROXYCLI_ISOLATE_WORKSPACE');
  if (envIsolate !== undefined) out.isolate_workspace = envIsolate;

  const envWsHeaders = readEnvString(env, 'BROWSER_WS_HEADERS');
  if (envWsHeaders) {
    try {
      const parsed = JSON.parse(envWsHeaders.replace(/^\uFEFF/, '')) as unknown;
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        out.wsHeaders = parsed as Record<string, string>;
      }
    } catch {
      // ignore invalid env json
    }
  }

  const debugRaw = readEnvString(env, 'DEBUG');
  if (debugRaw === 'true' || debugRaw?.includes('mcp')) {
    out.debug = true;
  }

  const browserBoolEntries: ReadonlyArray<
    readonly [keyof BrowserConfig, string]
  > = [
    ['useStealthScripts', 'USE_STEALTH_SCRIPTS'],
    ['devtools', 'BROWSER_DEVTOOLS'],
    ['autoLaunch', 'BROWSER_AUTO_LAUNCH'],
  ];
  for (const [key, envKey] of browserBoolEntries) {
    const val = readEnvBool(env, envKey);
    if (val !== undefined) (browser as Record<string, unknown>)[key] = val;
  }

  const browserStrEntries: ReadonlyArray<
    readonly [keyof BrowserConfig, string]
  > = [
    ['remoteDebuggingUrl', 'REMOTE_DEBUGGING_URL'],
    ['browserPath', 'BROWSER_PATH'],
    ['userAgent', 'BROWSER_USER_AGENT'],
  ];
  for (const [key, envKey] of browserStrEntries) {
    const val = readEnvString(env, envKey);
    if (val !== undefined) (browser as Record<string, unknown>)[key] = val;
  }

  const browserNumEntries: ReadonlyArray<
    readonly [keyof BrowserConfig, string]
  > = [
    ['remoteDebuggingPort', 'REMOTE_DEBUGGING_PORT'],
    ['waitForBrowserTimeoutMs', 'BROWSER_WAIT_TIMEOUT_MS'],
    ['waitForBrowserPollMs', 'BROWSER_WAIT_POLL_MS'],
    ['timeout', 'BROWSER_TIMEOUT'],
    ['maxCollectedUrls', 'BROWSER_MAX_COLLECTED_URLS'],
    ['maxFilesPerCollect', 'BROWSER_MAX_FILES_PER_COLLECT'],
    ['maxTotalContentSize', 'BROWSER_MAX_TOTAL_CONTENT_SIZE'],
    ['maxSingleFileSize', 'BROWSER_MAX_SINGLE_FILE_SIZE'],
  ];
  for (const [key, envKey] of browserNumEntries) {
    const val = readEnvNumber(env, envKey);
    if (val !== undefined) (browser as Record<string, unknown>)[key] = val;
  }

  const envArgs = readEnvString(env, 'BROWSER_ARGS');
  if (envArgs) {
    const split = envArgs
      .split(',')
      .map(s => s.trim())
      .filter(Boolean);
    if (split.length > 0) browser.args = split;
  }

  if (Object.keys(browser).length > 0) {
    out.browser = browser;
  }

  const recordEnabled = readEnvBool(env, 'BROWSER_RECORD_TOOL_RESULTS');
  const recordDir = readEnvString(env, 'BROWSER_TOOL_RESULTS_DIR');
  if (recordEnabled !== undefined || recordDir !== undefined) {
    out.toolResultRecording = {
      ...(recordEnabled !== undefined ? {enabled: recordEnabled} : {}),
      ...(recordDir !== undefined ? {outputDir: recordDir} : {}),
    };
  }

  return out;
}

// ---------------------------------------------------------------------------
// CLI flag parser (driven strictly by getCliFlagSpecs(), excluding viaCli)
// ---------------------------------------------------------------------------

const BOOLEAN_FLAG_MAP: Record<string, SessionOptionKey> = {};
const VALUE_FLAG_MAP: Record<string, SessionOptionKey> = {};
const ARRAY_FLAG_MAP: Record<string, SessionOptionKey> = {};

for (const [key, meta] of Object.entries(getCliFlagSpecs()) as Array<
  [SessionOptionKey, ConfigOptionSpec]
>) {
  const targetMap =
    meta.type === 'boolean'
      ? BOOLEAN_FLAG_MAP
      : meta.type === 'array'
        ? ARRAY_FLAG_MAP
        : VALUE_FLAG_MAP;

  targetMap[`--${String(key).toLowerCase()}`] = key;
  targetMap[`--${toKebabCase(String(key)).toLowerCase()}`] = key;

  if (meta.alias) {
    const aliases = Array.isArray(meta.alias) ? meta.alias : [meta.alias];
    for (const alias of aliases) {
      const flag =
        alias.length === 1 ? `-${alias}` : `--${alias.toLowerCase()}`;
      targetMap[flag] = key;
    }
  }
}

/**
 * 解析 daemon spawn 透传的 CLI flag 为 `Partial<SessionConfigData>`。
 * 复用 SESSION_OPTION_SPECS 的幂等 parseOptionValue，确保与 CLI 端 URL/数值/JSON 规范化一致。
 */
export function parseCliFlagArgs(
  args: readonly string[],
): Partial<SessionConfigData> {
  const cliConfig: Partial<SessionConfigData> = {};

  for (let i = 0; i < args.length; i++) {
    const rawArg = args[i];
    let flag = rawArg;
    let inlineValue: string | undefined;

    const eq = rawArg.indexOf('=');
    if (eq > 0) {
      flag = rawArg.slice(0, eq);
      if (eq + 1 < rawArg.length) {
        inlineValue = rawArg.slice(eq + 1);
      } else {
        console.warn(`[Config] 参数 ${rawArg} 缺少值，已忽略`);
        continue;
      }
    }

    const norm = flag.toLowerCase();

    if (norm.startsWith('--no-')) {
      const positiveNorm = '--' + norm.slice(5);
      const boolKey = BOOLEAN_FLAG_MAP[positiveNorm];
      if (boolKey) {
        (cliConfig as Record<string, unknown>)[boolKey] = false;
        continue;
      }
    }

    const boolKey = BOOLEAN_FLAG_MAP[norm];
    if (boolKey) {
      if (inlineValue !== undefined) {
        const parsed = parseEnvBoolean(inlineValue);
        (cliConfig as Record<string, unknown>)[boolKey] = parsed ?? true;
      } else {
        (cliConfig as Record<string, unknown>)[boolKey] = true;
      }
      continue;
    }

    const arrayKey = ARRAY_FLAG_MAP[norm];
    if (arrayKey) {
      let value: string | undefined = inlineValue;
      if (value === undefined) {
        if (i + 1 >= args.length || args[i + 1].startsWith('-')) {
          console.warn(`[Config] 参数 ${rawArg} 缺少值，已忽略`);
          continue;
        }
        value = args[++i];
      }
      const existing = (cliConfig as Record<string, unknown>)[arrayKey];
      const merged = [
        ...(Array.isArray(existing) ? existing : []),
        ...value
          .split(',')
          .map(s => s.trim())
          .filter(Boolean),
      ];
      (cliConfig as Record<string, unknown>)[arrayKey] = parseOptionValue(
        arrayKey,
        merged,
      );
      continue;
    }

    const valueKey = VALUE_FLAG_MAP[norm];
    if (valueKey) {
      let value: string | undefined = inlineValue;
      if (value === undefined) {
        const next = args[i + 1];
        const spec = SESSION_OPTION_SPECS[valueKey];
        const isNegativeNumber =
          spec.type === 'number' && next !== undefined && /^-\d/.test(next);
        if (next === undefined || (next.startsWith('-') && !isNegativeNumber)) {
          console.warn(`[Config] 参数 ${rawArg} 缺少值，已忽略`);
          continue;
        }
        value = args[++i];
      }
      (cliConfig as Record<string, unknown>)[valueKey] = parseOptionValue(
        valueKey,
        value,
      );
      continue;
    }

    console.warn(`[Config] 未知参数: ${rawArg}，已忽略`);
  }

  return cliConfig;
}

// ---------------------------------------------------------------------------
// Config file parsing & `config --set` coercion
// ---------------------------------------------------------------------------

export function parseConfigFileContent(
  rawContent: string,
  options: ParseConfigFileOptions = {},
): SessionConfigData {
  const parsed: unknown = JSON.parse(rawContent.replace(/^\uFEFF/, ''));
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    throw new Error('Config must be a JSON object');
  }
  if (options.strict) {
    const rawEntries = parsed as Record<string, unknown>;
    for (const key of Object.keys(rawEntries)) {
      if (FORBIDDEN_FILE_KEYS.has(key)) {
        throw new Error(
          `Option "${key}" cannot be specified inside a config file`,
        );
      }
    }
    const unknownKeys = Object.keys(rawEntries).filter(
      key => !KNOWN_STRICT_FILE_KEYS.has(key),
    );
    if (unknownKeys.length > 0) {
      throw new Error(`Unknown config option(s): ${unknownKeys.join(', ')}`);
    }
    const normalized: Record<string, unknown> = {};
    for (const [rawKey, rawValue] of Object.entries(rawEntries)) {
      const canonical = CONFIG_ALIAS_MAP.get(rawKey) ?? rawKey;
      if (!isKnownConfigKey(canonical)) continue;
      const coerced = parseOptionValue(canonical, rawValue);
      if (coerced !== undefined) {
        normalized[canonical] = coerced;
      }
    }
    return validateSessionConfig(normalized);
  }
  return validateSessionConfig(parsed);
}

export function parseConfigFile(
  configPath: string,
  rawContent?: string,
  options: ParseConfigFileOptions = {},
): SessionConfigData {
  try {
    return parseConfigFileContent(
      rawContent ?? readFileSync(configPath, 'utf-8'),
      options,
    );
  } catch (err) {
    throw new Error(`Invalid JSON config file: ${getErrorMessage(err)}`);
  }
}

export function loadUserConfigFile(
  filePath?: string,
  options: LoadUserConfigOptions = {},
): SessionConfigData {
  const resolvedPath =
    filePath ?? (options.locator ?? defaultConfigLocator).locate(options.env);
  if (!resolvedPath || !existsSync(resolvedPath)) return {};
  try {
    const content = readFileSync(resolvedPath, 'utf-8')
      .replace(/^\uFEFF/, '')
      .trim();
    return content ? parseConfigFileContent(content) : {};
  } catch (error) {
    console.warn(
      `[Config] 读取配置文件失败: ${resolvedPath} — ${getErrorMessage(error)}`,
    );
    return {};
  }
}

export function getSettableConfigKeys(): string[] {
  return Object.keys(SESSION_OPTION_SPECS).filter(
    key => !FORBIDDEN_SET_KEYS.has(key),
  );
}

export function isSettableConfigKey(key: string): boolean {
  return isKnownConfigKey(key) && !FORBIDDEN_SET_KEYS.has(key);
}

/**
 * 校验并转换 `browsercli config --set key=value` 的键值对为规范 JSON 类型，
 * 保证写入 `~/.browsercli/config.json` 后可通过 `--config` / `--watch-config` 严格模式解析。
 */
export function parseConfigSetEntry(
  key: string,
  rawValue: string,
): {key: keyof SessionConfigData; value: unknown} {
  if (!isSettableConfigKey(key)) {
    throw new SessionConfigError('VALIDATION', `未知配置键：${key}`);
  }
  const spec = SESSION_OPTION_SPECS[
    key as SessionOptionKey
  ] as ConfigOptionSpec;
  let input: unknown = rawValue;
  if (
    spec.type === 'array' &&
    rawValue.startsWith('[') &&
    rawValue.endsWith(']')
  ) {
    try {
      const parsed = JSON.parse(rawValue);
      if (!Array.isArray(parsed)) throw new Error('expected JSON array');
      input = parsed.map(String);
    } catch (err) {
      throw new SessionConfigError(
        'VALIDATION',
        `配置项 ${key} 需要字符串数组：${getErrorMessage(err)}`,
      );
    }
  }
  let coerced: unknown;
  try {
    coerced = parseOptionValue(key as SessionOptionKey, input);
  } catch (err) {
    if (err instanceof SessionConfigError) throw err;
    throw new SessionConfigError('VALIDATION', getErrorMessage(err));
  }

  try {
    const validated = validateSessionConfig({[key]: coerced});
    return {
      key: key as keyof SessionConfigData,
      value: (validated as Record<string, unknown>)[key],
    };
  } catch (err) {
    throw new SessionConfigError('VALIDATION', getErrorMessage(err));
  }
}

// ---------------------------------------------------------------------------
// Unified browser.connect target normalization & conflict validation
// ---------------------------------------------------------------------------

const BrowserConnectPatchSchema = BrowserConfigSchema.pick({
  acceptInsecureCerts: true,
  autoConnect: true,
  browserURL: true,
  channel: true,
  chromeArg: true,
  cloak: true,
  executablePath: true,
  fullStealthArgs: true,
  headless: true,
  ignoreDefaultChromeArg: true,
  isolated: true,
  jsStealth: true,
  minimalStealth: true,
  proxyServer: true,
  userDataDir: true,
  viewport: true,
  wsEndpoint: true,
  wsHeaders: true,
}).strict();

export type BrowserConnectPatch = Pick<
  BrowserConfig,
  | 'acceptInsecureCerts'
  | 'autoConnect'
  | 'browserURL'
  | 'channel'
  | 'chromeArg'
  | 'cloak'
  | 'executablePath'
  | 'fullStealthArgs'
  | 'headless'
  | 'ignoreDefaultChromeArg'
  | 'isolated'
  | 'jsStealth'
  | 'minimalStealth'
  | 'proxyServer'
  | 'userDataDir'
  | 'viewport'
  | 'wsEndpoint'
  | 'wsHeaders'
>;

function assertNoBrowserTargetConflict(body: Record<string, unknown>): void {
  const hasBrowserUrl =
    Object.hasOwn(body, 'browserURL') && body.browserURL !== undefined;
  const hasWsEndpoint =
    Object.hasOwn(body, 'wsEndpoint') && body.wsEndpoint !== undefined;
  const hasAutoConnect =
    Object.hasOwn(body, 'autoConnect') && body.autoConnect === true;
  const hasChannel =
    Object.hasOwn(body, 'channel') && body.channel !== undefined;
  const hasExecutablePath =
    Object.hasOwn(body, 'executablePath') && body.executablePath !== undefined;

  const remote = hasBrowserUrl || hasWsEndpoint || hasAutoConnect;
  const local = hasChannel || hasExecutablePath;

  if (
    (hasBrowserUrl && hasWsEndpoint) ||
    (hasChannel && hasExecutablePath) ||
    (remote && local)
  ) {
    throw new SessionConfigError(
      'BROWSER_CONFIG_CONFLICT',
      'browserURL, wsEndpoint, channel, and executablePath select mutually exclusive targets',
    );
  }
}

/**
 * 校验并规范化一次运行期 `browser.connect` 覆盖补丁，
 * 当补丁指定了连接目标时，清空其余互斥目标字段。
 */
export function normalizeBrowserConnectPatch(body: unknown): BrowserConfig {
  if (body === null || typeof body !== 'object' || Array.isArray(body)) {
    throw new SessionConfigError(
      'VALIDATION',
      'request body must be an object',
    );
  }
  const raw = body as Record<string, unknown>;
  assertNoBrowserTargetConflict(raw);

  if (
    raw.channel !== undefined &&
    typeof raw.channel === 'string' &&
    !CHANNEL_SET.has(raw.channel)
  ) {
    throw new SessionConfigError(
      'VALIDATION',
      `不支持的浏览器 channel：${raw.channel}`,
    );
  }

  const parsed = BrowserConnectPatchSchema.safeParse(raw);
  if (!parsed.success) {
    throw new SessionConfigError(
      'VALIDATION',
      parsed.error.issues
        .map(issue => `${issue.path.join('.') || 'body'}: ${issue.message}`)
        .join('; '),
    );
  }

  const patch: BrowserConfig = {...parsed.data};
  if (patch.browserURL !== undefined) {
    patch.browserURL = normalizeBrowserUrl(
      patch.browserURL,
      ['http:', 'https:'],
      'browserURL',
    );
  }
  if (patch.wsEndpoint !== undefined) {
    patch.wsEndpoint = normalizeBrowserUrl(
      patch.wsEndpoint,
      ['ws:', 'wss:'],
      'wsEndpoint',
    );
  }
  if (patch.executablePath === '') {
    throw new SessionConfigError(
      'VALIDATION',
      'executablePath must not be empty',
    );
  }

  const clearOtherTargets = (
    keepKey: keyof BrowserConfig,
    keepValue: unknown,
  ) => {
    patch.browserURL = undefined;
    patch.wsEndpoint = undefined;
    patch.autoConnect = undefined;
    patch.channel = undefined;
    patch.executablePath = undefined;
    patch.remoteDebuggingUrl = undefined;
    (patch as Record<string, unknown>)[keepKey] = keepValue;
  };

  if (
    Object.hasOwn(parsed.data, 'browserURL') &&
    patch.browserURL !== undefined
  ) {
    clearOtherTargets('browserURL', patch.browserURL);
  } else if (
    Object.hasOwn(parsed.data, 'wsEndpoint') &&
    patch.wsEndpoint !== undefined
  ) {
    clearOtherTargets('wsEndpoint', patch.wsEndpoint);
  } else if (
    Object.hasOwn(parsed.data, 'autoConnect') &&
    patch.autoConnect === true
  ) {
    clearOtherTargets('autoConnect', true);
  } else if (
    Object.hasOwn(parsed.data, 'channel') &&
    patch.channel !== undefined
  ) {
    clearOtherTargets('channel', patch.channel);
  } else if (
    Object.hasOwn(parsed.data, 'executablePath') &&
    patch.executablePath !== undefined
  ) {
    clearOtherTargets('executablePath', patch.executablePath);
  }

  return patch;
}

// ---------------------------------------------------------------------------
// Deep SessionConfig module
// ---------------------------------------------------------------------------

function applyBrowserPatchToManagerConfig(
  base: BrowserManagerConfig,
  patch: Readonly<BrowserConfig> | undefined,
): BrowserManagerConfig {
  if (!patch || Object.keys(patch).length === 0) return base;
  const merged: BrowserManagerConfig = {...base};
  for (const [k, v] of Object.entries(patch)) {
    if (v !== undefined) {
      (merged as Record<string, unknown>)[k] = v;
    }
  }

  if (patch.browserURL) {
    delete merged.wsEndpoint;
    delete merged.autoConnect;
    delete merged.channel;
    delete merged.executablePath;
    delete merged.remoteDebuggingUrl;
    if (patch.wsHeaders === undefined) delete merged.wsHeaders;
  } else if (patch.wsEndpoint) {
    delete merged.browserURL;
    delete merged.autoConnect;
    delete merged.channel;
    delete merged.executablePath;
    delete merged.remoteDebuggingUrl;
    if (patch.wsHeaders === undefined) delete merged.wsHeaders;
  } else if (patch.autoConnect === true) {
    delete merged.browserURL;
    delete merged.wsEndpoint;
    delete merged.channel;
    delete merged.executablePath;
    delete merged.remoteDebuggingUrl;
    if (patch.wsHeaders === undefined) delete merged.wsHeaders;
  } else if (patch.channel) {
    delete merged.browserURL;
    delete merged.wsEndpoint;
    delete merged.autoConnect;
    delete merged.executablePath;
    delete merged.remoteDebuggingUrl;
    if (patch.wsHeaders === undefined) delete merged.wsHeaders;
  } else if (patch.executablePath) {
    delete merged.browserURL;
    delete merged.wsEndpoint;
    delete merged.autoConnect;
    delete merged.channel;
    delete merged.remoteDebuggingUrl;
    if (patch.wsHeaders === undefined) delete merged.wsHeaders;
  }

  return merged;
}

function deriveBrowserManagerConfig(
  resolved: Readonly<SessionConfigData>,
): BrowserManagerConfig {
  const nested = resolved.browser;
  const config: BrowserManagerConfig = {
    headless: resolved.headless ?? nested?.headless ?? true,
    isolated: resolved.isolated ?? nested?.isolated ?? true,
    useStealthScripts: nested?.useStealthScripts ?? false,
    jsStealth: resolved.jsStealth ?? nested?.jsStealth ?? false,
    cloak: resolved.cloak ?? nested?.cloak ?? false,
    fullStealthArgs:
      resolved.fullStealthArgs ?? nested?.fullStealthArgs ?? false,
    minimalStealth: resolved.minimalStealth ?? nested?.minimalStealth ?? true,
  };

  const assign = <K extends keyof BrowserManagerConfig>(
    key: K,
    val: BrowserManagerConfig[K] | undefined,
  ) => {
    if (val !== undefined) config[key] = val;
  };

  assign('executablePath', resolved.executablePath ?? nested?.executablePath);
  assign(
    'channel',
    (resolved.channel ?? nested?.channel) as BrowserManagerConfig['channel'],
  );
  assign('autoConnect', resolved.autoConnect ?? nested?.autoConnect);
  assign('browserURL', resolved.browserUrl ?? nested?.browserURL);
  assign('wsEndpoint', resolved.wsEndpoint ?? nested?.wsEndpoint);
  assign('wsHeaders', resolved.wsHeaders ?? nested?.wsHeaders);
  assign('remoteDebuggingUrl', nested?.remoteDebuggingUrl);
  assign('remoteDebuggingPort', nested?.remoteDebuggingPort);
  assign('userDataDir', resolved.userDataDir ?? nested?.userDataDir);
  assign('proxyServer', resolved.proxyServer ?? nested?.proxyServer);
  assign('browserPath', nested?.browserPath);
  assign('userAgent', nested?.userAgent);
  assign(
    'acceptInsecureCerts',
    resolved.acceptInsecureCerts ?? nested?.acceptInsecureCerts,
  );
  assign('devtools', nested?.devtools);
  assign('autoLaunch', nested?.autoLaunch);
  assign('waitForBrowserTimeoutMs', nested?.waitForBrowserTimeoutMs);
  assign('waitForBrowserPollMs', nested?.waitForBrowserPollMs);
  assign('timeout', nested?.timeout);
  assign('maxCollectedUrls', nested?.maxCollectedUrls);
  assign('maxFilesPerCollect', nested?.maxFilesPerCollect);
  assign('maxTotalContentSize', nested?.maxTotalContentSize);
  assign('maxSingleFileSize', nested?.maxSingleFileSize);
  assign('args', nested?.args);
  assign('chromeArg', resolved.chromeArg ?? nested?.chromeArg);
  assign(
    'ignoreDefaultChromeArg',
    resolved.ignoreDefaultChromeArg ?? nested?.ignoreDefaultChromeArg,
  );
  assign('viewport', resolved.viewport ?? nested?.viewport);

  return config;
}

export interface ReadonlySessionConfig {
  readonly resolved: Readonly<SessionConfigData>;
  readonly configPath?: string;
}

export class SessionConfig implements ReadonlySessionConfig {
  #cliArgs: Readonly<Partial<SessionConfigData>>;
  #envArgs: Readonly<Partial<SessionConfigData>>;
  #fileArgs: Readonly<Partial<SessionConfigData>>;
  #browserPatch?: BrowserConfig;
  readonly #configPath?: string;
  readonly #env: NodeJS.ProcessEnv;
  #resolved: Readonly<SessionConfigData>;

  constructor(init: {
    cliArgs: Partial<SessionConfigData>;
    envArgs: Partial<SessionConfigData>;
    fileArgs: Partial<SessionConfigData>;
    configPath?: string;
    env?: NodeJS.ProcessEnv;
    resolved: SessionConfigData;
    browserPatch?: BrowserConfig;
  }) {
    this.#cliArgs = {...init.cliArgs};
    this.#envArgs = {...init.envArgs};
    this.#fileArgs = {...init.fileArgs};
    this.#configPath = init.configPath;
    this.#env = init.env ?? process.env;
    this.#resolved = {...init.resolved};
    this.#browserPatch = init.browserPatch ? {...init.browserPatch} : undefined;
  }

  static validateConflicts = validateConfigConflicts;
  static validateImplications = validateConfigImplications;

  static applyDefaults(
    explicitArgs: Partial<SessionConfigData>,
    options?: {
      env?: NodeJS.ProcessEnv;
      suppressUsageStatisticsNotice?: boolean;
    },
  ): SessionConfigData {
    const env = options?.env ?? process.env;
    const isViaCli = explicitArgs.viaCli === true;
    const defaults = getOptionDefaults(isViaCli);
    const filtered: Partial<SessionConfigData> = {};
    for (const key of Object.keys(explicitArgs)) {
      if (!isKnownConfigKey(key)) continue;
      const typedKey = key as keyof SessionConfigData;
      if (explicitArgs[typedKey] === undefined && key in defaults) {
        continue;
      }
      copyOption(filtered, explicitArgs, typedKey);
    }
    const resolvedArgs = mergeConfigTiers(defaults, filtered);

    const launchesByChannel =
      !resolvedArgs.browserUrl &&
      !resolvedArgs.wsEndpoint &&
      !resolvedArgs.executablePath &&
      !resolvedArgs.autoConnect &&
      !resolvedArgs.browser?.browserURL &&
      !resolvedArgs.browser?.wsEndpoint &&
      !resolvedArgs.browser?.executablePath &&
      !resolvedArgs.browser?.autoConnect;
    if (
      !launchesByChannel &&
      explicitArgs.channel === undefined &&
      explicitArgs.browser?.channel === undefined
    ) {
      delete resolvedArgs.channel;
    }

    if (isViaCli) {
      resolvedArgs.pageIdRouting = true;
      if (
        resolvedArgs.filesystemRoot === DEFAULT_FILESYSTEM_ROOT &&
        explicitArgs.allowUnrestrictedPaths !== false
      ) {
        resolvedArgs.allowUnrestrictedPaths = true;
        resolvedArgs.filesystemRoot = undefined;
      }
      const connectsToExisting = Boolean(
        resolvedArgs.autoConnect ||
        resolvedArgs.browserUrl ||
        resolvedArgs.wsEndpoint ||
        resolvedArgs.browser?.autoConnect ||
        resolvedArgs.browser?.browserURL ||
        resolvedArgs.browser?.wsEndpoint,
      );
      if (
        explicitArgs.isolated === undefined &&
        resolvedArgs.userDataDir === undefined &&
        !connectsToExisting
      ) {
        resolvedArgs.isolated = true;
      }
      if (
        resolvedArgs.categoryExtensions === undefined &&
        !connectsToExisting
      ) {
        resolvedArgs.categoryExtensions = true;
      }
    }

    if (env['CI'] || env['BROWSERCLI_NO_USAGE_STATISTICS']) {
      if (!options?.suppressUsageStatisticsNotice) {
        console.error(
          "turning off usage statistics. process.env['CI'] || process.env['BROWSERCLI_NO_USAGE_STATISTICS'] is set.",
        );
      }
      resolvedArgs.usageStatistics = false;
    }
    if (
      resolvedArgs.categoryExperimentalThirdParty === undefined &&
      env['BROWSERCLI_CATEGORY_EXPERIMENTAL_THIRD_PARTY']
    ) {
      resolvedArgs.categoryExperimentalThirdParty = true;
    }

    const keepDefaultFsRoot =
      resolvedArgs.filesystemRoot === DEFAULT_FILESYSTEM_ROOT;
    const validated = validateSessionConfig(resolvedArgs);
    if (keepDefaultFsRoot) validated.filesystemRoot = DEFAULT_FILESYSTEM_ROOT;
    return validated;
  }

  /**
   * 严格按 ADR-0004 四级优先级创建生效配置：`CLI > env > config.json > defaults`。
   * 若未显式传入 `envArgs`，则自动从 `env`（默认 `process.env`）解析。
   */
  static create(options: SessionConfigCreateOptions = {}): SessionConfig {
    const env = options.env ?? process.env;
    const cliArgs = options.cliArgs ? {...options.cliArgs} : {};
    const envArgs =
      options.envArgs !== undefined
        ? {...options.envArgs}
        : parseEnvConfig(env);
    const fileArgs = options.fileArgs ? {...options.fileArgs} : {};

    const explicitMerged = mergeConfigTiers(
      fileArgs,
      envArgs,
      cliArgs,
      options.configPath ? {config: options.configPath} : undefined,
    );
    if (options.validate !== false) {
      SessionConfig.validateConflicts(explicitMerged);
      SessionConfig.validateImplications(explicitMerged);
    }

    const resolved =
      options.applyDefaults === false
        ? validateSessionConfig(explicitMerged)
        : SessionConfig.applyDefaults(explicitMerged, {
            env,
            suppressUsageStatisticsNotice:
              options.suppressUsageStatisticsNotice,
          });
    return new SessionConfig({
      cliArgs,
      envArgs,
      fileArgs,
      configPath: options.configPath,
      env,
      resolved,
    });
  }

  /**
   * 从 daemon 启动参数与环境一步构建生效的 `SessionConfig`。
   */
  static fromDaemonPlan(
    plan: {spawnFlags: readonly string[]},
    options: {env?: NodeJS.ProcessEnv; locator?: ConfigLocator} = {},
  ): SessionConfig {
    const env = options.env ?? process.env;
    const locator = options.locator ?? defaultConfigLocator;
    const cliFlags = parseCliFlagArgs(plan.spawnFlags);
    const cliSeed: Partial<SessionConfigData> = {
      viaCli: true,
      ...cliFlags,
    };

    const explicitConfigPath = cliFlags.config
      ? path.resolve(cliFlags.config)
      : undefined;
    const configPath = explicitConfigPath ?? locator.locate(env);
    const fileArgs = explicitConfigPath
      ? parseConfigFile(explicitConfigPath, undefined, {strict: true})
      : configPath
        ? loadUserConfigFile(configPath, {locator, env})
        : {};

    return SessionConfig.create({
      cliArgs: cliSeed,
      fileArgs,
      configPath,
      env,
      suppressUsageStatisticsNotice: true,
      validate: Boolean(explicitConfigPath),
    });
  }

  get cliArgs(): Readonly<Partial<SessionConfigData>> {
    return this.#cliArgs;
  }
  get envArgs(): Readonly<Partial<SessionConfigData>> {
    return this.#envArgs;
  }
  get fileArgs(): Readonly<Partial<SessionConfigData>> {
    return this.#fileArgs;
  }
  get configPath(): string | undefined {
    return this.#configPath;
  }
  get resolved(): Readonly<SessionConfigData> {
    return this.#resolved;
  }

  toBrowserManagerConfig(): BrowserManagerConfig {
    return this.resolveBrowserManagerConfig(this.#browserPatch);
  }

  private resolveBrowserManagerConfig(
    patch?: BrowserConfig,
  ): BrowserManagerConfig {
    const config = applyBrowserPatchToManagerConfig(
      deriveBrowserManagerConfig(this.#resolved),
      patch,
    );
    // 本地启动的默认隔离只适用于 launch，运行时切换目标后只沿用显式设置。
    if (
      config.browserURL ||
      config.wsEndpoint ||
      config.autoConnect ||
      config.remoteDebuggingUrl
    ) {
      config.isolated =
        patch?.isolated ??
        mergeConfigTiers(this.#fileArgs, this.#envArgs, this.#cliArgs)
          .isolated ??
        false;
    }
    return config;
  }

  toToolResultRecordingConfig(): ResolvedToolResultRecordingConfig {
    const cfg = this.#resolved;
    const outputDir =
      cfg.toolResultRecording?.outputDir ??
      (cfg.outputDir
        ? path.join(cfg.outputDir, 'tool-results')
        : path.join(os.homedir(), '.browsercli', 'tool-results'));
    return {
      enabled: cfg.toolResultRecording?.enabled ?? false,
      outputDir,
      outputMaxSize: cfg.outputMaxSize ?? DEFAULT_OUTPUT_MAX_SIZE,
    };
  }

  getScreencastFps(): number | undefined {
    const cfg = this.#resolved;
    return (
      cfg.screencastFps ??
      cfg.experimentalScreencastFps ??
      cfg.browser?.screencastFps ??
      cfg.browser?.experimentalScreencastFps
    );
  }

  /**
   * 预览一次运行期 `browser.connect` 覆盖补丁（不写盘，按 ADR-0004）；
   * 调用 `commit()` 后原子更新内存中的浏览器覆盖态。
   */
  previewBrowserPatch(patch: BrowserConfig): {
    commit: () => void;
    config: BrowserManagerConfig;
  } {
    const nextPatch: BrowserConfig = this.#browserPatch
      ? {...this.#browserPatch}
      : {};
    for (const [k, v] of Object.entries(patch)) {
      if (v !== undefined) {
        (nextPatch as Record<string, unknown>)[k] = v;
      }
    }
    if (patch.browserURL) {
      delete nextPatch.wsEndpoint;
      delete nextPatch.autoConnect;
      delete nextPatch.channel;
      delete nextPatch.executablePath;
      delete nextPatch.remoteDebuggingUrl;
    } else if (patch.wsEndpoint) {
      delete nextPatch.browserURL;
      delete nextPatch.autoConnect;
      delete nextPatch.channel;
      delete nextPatch.executablePath;
      delete nextPatch.remoteDebuggingUrl;
    } else if (patch.autoConnect === true) {
      delete nextPatch.browserURL;
      delete nextPatch.wsEndpoint;
      delete nextPatch.channel;
      delete nextPatch.executablePath;
      delete nextPatch.remoteDebuggingUrl;
    } else if (patch.channel) {
      delete nextPatch.browserURL;
      delete nextPatch.wsEndpoint;
      delete nextPatch.autoConnect;
      delete nextPatch.executablePath;
      delete nextPatch.remoteDebuggingUrl;
    } else if (patch.executablePath) {
      delete nextPatch.browserURL;
      delete nextPatch.wsEndpoint;
      delete nextPatch.autoConnect;
      delete nextPatch.channel;
      delete nextPatch.remoteDebuggingUrl;
    }

    const previewConfig = this.resolveBrowserManagerConfig(nextPatch);
    return {
      commit: () => {
        this.#browserPatch = nextPatch;
      },
      config: previewConfig,
    };
  }

  withFileArgs(fileArgs: Partial<SessionConfigData>): SessionConfig {
    return SessionConfig.create({
      cliArgs: {...this.#cliArgs},
      envArgs: {...this.#envArgs},
      fileArgs,
      configPath: this.#configPath,
      env: this.#env,
      suppressUsageStatisticsNotice: true,
    });
  }

  mergeReloadable(
    next: SessionConfig,
    options?: {env?: NodeJS.ProcessEnv},
  ): SessionConfig {
    const merged = SessionConfig.create({
      cliArgs: mergeReloadableTier(this.#cliArgs, next.#cliArgs),
      envArgs: mergeReloadableTier(this.#envArgs, next.#envArgs),
      fileArgs: mergeReloadableTier(this.#fileArgs, next.#fileArgs),
      configPath: this.#configPath,
      env: options?.env ?? this.#env,
      suppressUsageStatisticsNotice: true,
    });
    if (this.#browserPatch) {
      merged.#browserPatch = {...this.#browserPatch};
    }
    return merged;
  }

  getRestartRequiredChanges(
    next: SessionConfig,
  ): Array<keyof SessionConfigData> {
    const changed: Array<keyof SessionConfigData> = [];
    for (const name of Object.keys(SESSION_OPTION_SPECS)) {
      if (!isKnownConfigKey(name) || isReloadableOption(name)) continue;
      const k = name as keyof SessionConfigData;
      if (
        (!isDeepStrictEqual(this.#fileArgs[k], next.#fileArgs[k]) ||
          !isDeepStrictEqual(this.#envArgs[k], next.#envArgs[k]) ||
          !isDeepStrictEqual(this.#cliArgs[k], next.#cliArgs[k])) &&
        !isDeepStrictEqual(this.#resolved[k], next.#resolved[k])
      ) {
        changed.push(k);
      }
    }
    return changed.sort();
  }

  commit(next: SessionConfig): void {
    this.#cliArgs = next.#cliArgs;
    this.#envArgs = next.#envArgs;
    this.#fileArgs = next.#fileArgs;
    this.#resolved = next.#resolved;
    if (next.#browserPatch !== undefined) {
      this.#browserPatch = {...next.#browserPatch};
    }
  }
}

export function cliConfigPath(): string {
  return (
    defaultConfigLocator.locate() ?? defaultConfigLocator.getPrimaryConfigPath()
  );
}

export type CliConfig = SessionConfigData;

export function loadCliConfig(): CliConfig {
  const located = defaultConfigLocator.locate();
  if (!located) return {};
  return loadUserConfigFile(located);
}

export function isWorkspaceIsolationEnabled(): boolean {
  if (process.env.BROWSERCLI_WORKSPACE || process.env.PROXYCLI_WORKSPACE) {
    return true;
  }
  const envOverride =
    process.env.BROWSERCLI_ISOLATE_WORKSPACE ??
    process.env.PROXYCLI_ISOLATE_WORKSPACE;
  if (envOverride !== undefined) {
    return envOverride === 'true' || envOverride === '1';
  }
  const cfg = loadCliConfig();
  return cfg.isolate_workspace === true;
}

/** 只投影显式浏览器参数。省略的字段由 DaemonSession 在当前 SessionConfig 上合并。 */
export function resolveBrowserConnectPatch(
  argv: Record<string, unknown>,
): BrowserConnectPatch {
  const candidate: Record<string, unknown> = {};
  for (const {topKey, browserKey} of BROWSER_CONNECT_PATCH_SPECS) {
    const raw = argv[topKey];
    if (raw !== undefined) {
      candidate[browserKey] = parseOptionValue(topKey, raw);
    }
  }
  return normalizeBrowserConnectPatch(candidate);
}
