/**
 * @license
 * Copyright 2026 Browser-CLI
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * 框架无关的 L0 会话配置单一真源（SESSION_OPTION_SPECS）。
 *
 * 严禁依赖 yargs 或任何 L1-L3 模块（由 scripts/check-arch.ts 守卫）。
 * L3 `src/cli/startOptions.ts` 作为全仓唯一正向投影适配器，负责映射为 yargs Options。
 */

import os from 'node:os';
import path from 'node:path';

import {CHANNELS, type ChannelInput, RUNTIME_DIR_NAME} from './constants.js';
import {
  type BrowserConfig,
  BrowserConfigSchema,
  OUTPUT_FORMATS,
  parseEnvBoolean,
  type SessionConfigData,
  type ToolResultRecordingConfig,
  ToolResultRecordingConfigSchema,
} from './schema.js';

export {CHANNELS, type ChannelInput};

export type ConfigValidationErrorCode =
  | 'VALIDATION'
  | 'BROWSER_CONFIG_CONFLICT';

export class SessionConfigError extends Error {
  constructor(
    readonly code: ConfigValidationErrorCode,
    message: string,
  ) {
    super(message);
  }
}

export type ConfigOptionType = 'boolean' | 'string' | 'number' | 'array';

export interface ConfigOptionSpec {
  type: ConfigOptionType;
  describe: string;
  default?: unknown;
  defaultDescription?: string;
  alias?: string | readonly string[];
  choices?: readonly (string | number)[];
  hidden?: boolean;
  reloadable?: boolean;
  /** 设为 false 表示内部/嵌套/环境专属选项，不暴露为 CLI flag */
  cliFlag?: false;
  /** 对应的顶层环境变量名 */
  envKey?: string;
  /** 对应的嵌套 `browser.*` 键名（用于同优先级回填与 patch 投影） */
  browserKey?: keyof BrowserConfig;
  /** 是否属于运行期 `browser.connect` 18 键补丁集合 */
  connectPatch?: boolean;
  /** 幂等值解析/校验函数（服务于 CLI、config.json strict、config --set、daemon spawn） */
  parse?: (value: unknown) => unknown;
}

export interface CategoryOptionSpec extends ConfigOptionSpec {
  type: 'boolean';
}

export enum ConfigToolCategory {
  INPUT = 'input',
  NAVIGATION = 'navigation',
  EMULATION = 'emulation',
  PERFORMANCE = 'performance',
  NETWORK = 'network',
  NETWORK_MOCKS = 'networkMocks',
  DEBUGGING = 'debugging',
  MEMORY = 'memory',
  EXTENSIONS = 'extensions',
  EXPERIMENTAL_THIRD_PARTY = 'experimentalThirdParty',
  EXPERIMENTAL_WEBMCP = 'experimentalWebmcp',
  PWA = 'pwa',
  WEBAUTHN = 'webauthn',
}

export type CategoryFlagName<
  T extends ConfigToolCategory = ConfigToolCategory,
> = `category${Capitalize<T>}`;
export type CategoryFlags = {
  [K in ConfigToolCategory as CategoryFlagName<K>]: CategoryOptionSpec;
};

const categoryOverrides: Partial<
  Record<
    ConfigToolCategory,
    {
      describe?: string;
      hidden?: boolean;
      offByDefault?: boolean;
      reloadable?: boolean;
    }
  >
> = {
  [ConfigToolCategory.NETWORK_MOCKS]: {
    describe:
      'Set to true to include network mocking tools. Changing this option requires restarting the server.',
    offByDefault: true,
    reloadable: false,
  },
  [ConfigToolCategory.MEMORY]: {hidden: true, offByDefault: true},
  [ConfigToolCategory.EXTENSIONS]: {
    describe: 'Set to true to include tools related to extensions.',
    offByDefault: true,
    reloadable: false,
  },
  [ConfigToolCategory.EXPERIMENTAL_THIRD_PARTY]: {
    describe:
      'Set to true to enable third-party developer tools exposed by the inspected page itself.',
    hidden: true,
    offByDefault: true,
  },
  [ConfigToolCategory.EXPERIMENTAL_WEBMCP]: {hidden: true, offByDefault: true},
  [ConfigToolCategory.PWA]: {
    describe:
      'Set to true to include tools for automating Progressive Web Apps.',
    hidden: true,
    offByDefault: true,
  },
  [ConfigToolCategory.WEBAUTHN]: {
    describe:
      'Set to true to include tools that manage virtual WebAuthn authenticators.',
    hidden: true,
    offByDefault: true,
  },
};

export function categoryToFlagName(
  category: ConfigToolCategory,
): CategoryFlagName {
  return `category${category.charAt(0).toUpperCase()}${category.slice(1)}` as CategoryFlagName;
}

export function getCategoryOptions(): CategoryFlags {
  const options = {} as CategoryFlags;
  for (const cat of Object.values(ConfigToolCategory)) {
    const ov = categoryOverrides[cat] ?? {};
    options[categoryToFlagName(cat)] = {
      type: 'boolean',
      describe: ov.offByDefault
        ? `Set to true to include tools related to ${cat}.`
        : `Set to false to exclude tools related to ${cat}.`,
      reloadable: true,
      ...ov,
      ...(ov.offByDefault ? {} : {default: true}),
    };
  }
  return options;
}

export function isCategoryOffByDefault(category: ConfigToolCategory): boolean {
  const opt = getCategoryOptions()[categoryToFlagName(category)];
  return !('default' in opt) || opt.default !== true;
}

export function getOffByDefaultCategories(): ConfigToolCategory[] {
  return Object.values(ConfigToolCategory).filter(isCategoryOffByDefault);
}

// ─── 校验与幂等解析原语 ──────────────────────────────────

function hasScheme(raw: string): boolean {
  return /^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(raw);
}

/**
 * 规范化并校验浏览器端点 URL（允许 http(s) 省略协议头自动补全 http://）。
 */
export function normalizeBrowserUrl(
  raw: string,
  protocols: readonly string[],
  label: string,
): string {
  const normalized =
    !hasScheme(raw) && protocols.includes('http:') ? `http://${raw}` : raw;
  let protocol: string;
  try {
    protocol = new URL(normalized).protocol;
  } catch {
    throw new SessionConfigError('VALIDATION', `${label} is not a valid URL`);
  }
  if (!protocols.includes(protocol)) {
    throw new SessionConfigError(
      'VALIDATION',
      `${label} must use ${protocols.join(' or ')}`,
    );
  }
  return normalized;
}

export function validateUrlPatterns(
  patterns: string[],
  flagName: string,
): void {
  const Ctor = (
    globalThis as unknown as {
      URLPattern?: new (
        input: string,
      ) => Record<
        | 'protocol'
        | 'username'
        | 'password'
        | 'hostname'
        | 'port'
        | 'pathname'
        | 'search'
        | 'hash',
        string
      > & {hasRegExpGroups?: boolean};
    }
  ).URLPattern;
  const fail = (raw: string, msg: string): never => {
    throw new SessionConfigError(
      'VALIDATION',
      `Invalid ${flagName} "${raw}": ${msg}`,
    );
  };
  for (const raw of patterns) {
    const hostPort = (/:\/\/([^/?#]+)/.exec(raw)?.[1] ?? '').replace(
      /^.*@/,
      '',
    );
    const host = hostPort.startsWith('[') ? '' : hostPort.replace(/:.*$/, '');
    if (
      host.includes('*') &&
      /^(?:\d+|0[xX][0-9a-fA-F]*)$/.test(
        host
          .replaceAll(/[{}*\\]/g, '')
          .replace(/\.+$/, '')
          .split('.')
          .at(-1) ?? '',
      )
    ) {
      fail(
        raw,
        'a partial IPv4 wildcard is not enforced on redirects or subresources. Use an exact IPv4 address or a "*" wildcard instead.',
      );
    }
    if (typeof Ctor !== 'function') continue;
    let p: InstanceType<typeof Ctor>;
    try {
      p = new Ctor(raw);
    } catch (err) {
      throw new SessionConfigError(
        'VALIDATION',
        `Invalid ${flagName} "${raw}": ${err instanceof Error ? err.message : String(err)}`,
      );
    }
    if (p.hasRegExpGroups) {
      fail(
        raw,
        'a regexp group is not enforced on redirects or subresources. Use an exact value or a "*" wildcard instead.',
      );
    }
    if (
      [
        p.protocol,
        p.username,
        p.password,
        p.hostname,
        p.port,
        p.pathname,
        p.search,
        p.hash,
      ].some(c => c.replaceAll('\\\\', '').replaceAll('\\:', '').includes(':'))
    ) {
      fail(
        raw,
        'a ":name" named group is not enforced on redirects or subresources. Use an exact value or a "*" wildcard instead.',
      );
    }
  }
}

const nonNegativeIntParser =
  (name: string) =>
  (raw: unknown): number | undefined => {
    if (raw === undefined) return undefined;
    let v: number;
    if (typeof raw === 'number') {
      v = raw;
    } else if (typeof raw === 'string' && raw.trim() !== '') {
      v = Number(raw);
    } else {
      v = Number.NaN;
    }
    if (!Number.isInteger(v) || v < 0) {
      throw new SessionConfigError(
        'VALIDATION',
        `Invalid ${name} ${String(raw)}. Expected a non-negative integer.`,
      );
    }
    return v;
  };

const intParser =
  (name: string, min: number, max?: number) =>
  (raw: unknown): number | undefined => {
    if (raw === undefined) return undefined;
    const v =
      typeof raw === 'string' && raw.trim() !== '' ? Number(raw) : Number(raw);
    if (!Number.isInteger(v) || v < min || (max !== undefined && v > max)) {
      throw new SessionConfigError(
        'VALIDATION',
        `Invalid ${name} ${String(raw)}. Expected ${max !== undefined ? `an integer between ${min} and ${max}` : 'a positive integer'}.`,
      );
    }
    return v;
  };

function parseJsonObject<T>(
  raw: unknown,
  label: string,
  parse: (v: Record<string, unknown>) => T,
): T | undefined {
  if (raw === undefined) return undefined;
  let v: unknown;
  try {
    v = typeof raw === 'string' ? JSON.parse(raw) : raw;
  } catch (err) {
    throw new SessionConfigError(
      'VALIDATION',
      `Invalid JSON for ${label}: ${err instanceof Error ? err.message : String(err)}`,
    );
  }
  if (typeof v !== 'object' || v === null || Array.isArray(v)) {
    throw new SessionConfigError(
      'VALIDATION',
      `${label} must be a JSON object`,
    );
  }
  return parse(v as Record<string, unknown>);
}

function parseBrowserUrlOption(raw: unknown): string | undefined {
  if (raw === undefined || raw === '') return undefined;
  if (typeof raw !== 'string') {
    throw new SessionConfigError('VALIDATION', 'browserUrl must be a string');
  }
  return normalizeBrowserUrl(raw, ['http:', 'https:'], 'browserUrl');
}

function parseWsEndpointOption(raw: unknown): string | undefined {
  if (raw === undefined || raw === '') return undefined;
  if (typeof raw !== 'string') {
    throw new SessionConfigError('VALIDATION', 'wsEndpoint must be a string');
  }
  return normalizeBrowserUrl(raw, ['ws:', 'wss:'], 'wsEndpoint');
}

function parseWsHeadersOption(
  raw: unknown,
): Record<string, string> | undefined {
  if (raw === undefined || raw === '') return undefined;
  let parsed: unknown;
  if (typeof raw === 'string') {
    try {
      parsed = JSON.parse(raw);
    } catch {
      throw new SessionConfigError(
        'VALIDATION',
        'Invalid wsHeaders: 必须是合法 JSON',
      );
    }
  } else {
    parsed = raw;
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new SessionConfigError(
      'VALIDATION',
      'Invalid wsHeaders: 必须是字符串键值对象',
    );
  }
  for (const [k, v] of Object.entries(parsed)) {
    if (typeof v !== 'string') {
      throw new SessionConfigError(
        'VALIDATION',
        `Invalid wsHeaders: 必须是字符串键值对象（Header "${k}" must have a string value）`,
      );
    }
  }
  return parsed as Record<string, string>;
}

function parseViewportOption(
  raw: unknown,
): {width: number; height: number} | undefined {
  if (raw === undefined) return undefined;
  let w: number;
  let h: number;
  if (typeof raw === 'object' && raw !== null && !Array.isArray(raw)) {
    w = Number((raw as Record<string, unknown>).width);
    h = Number((raw as Record<string, unknown>).height);
  } else if (typeof raw === 'string') {
    const m = /^(\d+)x(\d+)$/.exec(raw);
    if (!m) {
      throw new SessionConfigError(
        'VALIDATION',
        'Invalid viewport: 格式必须为 宽x高（如 1280x720）',
      );
    }
    w = Number(m[1]);
    h = Number(m[2]);
  } else {
    w = NaN;
    h = NaN;
  }
  if (!Number.isInteger(w) || !Number.isInteger(h) || w <= 0 || h <= 0) {
    throw new SessionConfigError(
      'VALIDATION',
      'Invalid viewport: 宽x高必须为正整数（如 1280x720）',
    );
  }
  return {width: w, height: h};
}

function parseStringArrayOption(raw: unknown): string[] | undefined {
  if (raw === undefined) return undefined;
  const items = Array.isArray(raw) ? raw.map(String) : [String(raw)];
  return items
    .flatMap(item => item.split(','))
    .map(s => s.trim())
    .filter(Boolean);
}

const boolOpt = (
  describe: string,
  def = false,
  extra?: Partial<ConfigOptionSpec>,
): ConfigOptionSpec => ({type: 'boolean', describe, default: def, ...extra});
const strOpt = (
  describe: string,
  extra?: Partial<ConfigOptionSpec>,
): ConfigOptionSpec => ({type: 'string', describe, ...extra});
const arrOpt = (
  describe: string,
  extra?: Partial<ConfigOptionSpec>,
): ConfigOptionSpec => ({type: 'array', describe, ...extra});

export const DEFAULT_FILESYSTEM_ROOT: string[] = [os.tmpdir()];
export const DEFAULT_MAX_NAVIGATION_SAVED = 3;
export const MAX_NAVIGATION_SAVED_LIMIT = 25;
export const DEFAULT_OUTPUT_MAX_SIZE = 104_857_600;
export const DEFAULT_IDLE_TIMEOUT_MS = 3_600_000;

// ─── 单一真源规格表 ──────────────────────────────────────

export const SESSION_OPTION_SPECS = {
  ...getCategoryOptions(),

  // Browser connection & launch options
  autoConnect: boolOpt(
    '自动连接到本地运行中的 Chrome 实例 (Chrome 144+)',
    false,
    {
      envKey: 'BROWSER_AUTO_CONNECT',
      browserKey: 'autoConnect',
      connectPatch: true,
    },
  ),
  browserUrl: strOpt(
    '连接运行中的 Chrome 远程调试地址（如 http://127.0.0.1:9222）',
    {
      alias: 'u',
      envKey: 'BROWSER_URL',
      browserKey: 'browserURL',
      connectPatch: true,
      parse: parseBrowserUrlOption,
    },
  ),
  wsEndpoint: strOpt(
    'WebSocket 端点地址（如 ws://127.0.0.1:9222/devtools/browser/...）',
    {
      alias: 'w',
      envKey: 'BROWSER_WS_ENDPOINT',
      browserKey: 'wsEndpoint',
      connectPatch: true,
      parse: parseWsEndpointOption,
    },
  ),
  wsHeaders: strOpt('WebSocket 连接自定义请求头（JSON 对象）', {
    browserKey: 'wsHeaders',
    connectPatch: true,
    parse: parseWsHeadersOption,
  }),
  headless: boolOpt('以无头模式运行浏览器', false, {
    envKey: 'BROWSER_HEADLESS',
    browserKey: 'headless',
    connectPatch: true,
  }),
  executablePath: strOpt('本地自定义浏览器可执行文件路径', {
    alias: 'e',
    envKey: 'BROWSER_EXECUTABLE_PATH',
    browserKey: 'executablePath',
    connectPatch: true,
  }),
  isolated: boolOpt(
    '创建临时 user-data-dir（连接已有浏览器时为本会话创建隔离 BrowserContext），退出后清理',
    false,
    {
      envKey: 'BROWSER_ISOLATED',
      browserKey: 'isolated',
      connectPatch: true,
    },
  ),
  userDataDir: strOpt('指定 Chrome 用户数据目录', {
    envKey: 'BROWSER_USER_DATA_DIR',
    browserKey: 'userDataDir',
    connectPatch: true,
  }),
  channel: strOpt(
    '本地启动浏览器渠道（stable, beta, dev, canary, chrome, firefox 等）',
    {
      choices: CHANNELS,
      default: 'stable',
      envKey: 'BROWSER_CHANNEL',
      browserKey: 'channel',
      connectPatch: true,
    },
  ),
  proxyServer: strOpt('代理服务器配置', {
    envKey: 'BROWSER_PROXY_SERVER',
    browserKey: 'proxyServer',
    connectPatch: true,
  }),
  chromeArg: arrOpt('传递给 Chrome 启动进程的附加参数', {
    browserKey: 'chromeArg',
    connectPatch: true,
    parse: parseStringArrayOption,
  }),
  ignoreDefaultChromeArg: arrOpt('禁用指定的 Chrome 默认参数', {
    browserKey: 'ignoreDefaultChromeArg',
    connectPatch: true,
    parse: parseStringArrayOption,
  }),
  cloak: boolOpt('启用 CloakBrowser 源码级反检测二进制', false, {
    envKey: 'BROWSER_CLOAK',
    browserKey: 'cloak',
    connectPatch: true,
  }),
  minimalStealth: boolOpt('启用最小反检测启动参数', true, {
    envKey: 'BROWSER_MINIMAL_STEALTH',
    browserKey: 'minimalStealth',
    connectPatch: true,
  }),
  fullStealthArgs: boolOpt('启用全量隐身启动参数', false, {
    envKey: 'BROWSER_FULL_STEALTH_ARGS',
    browserKey: 'fullStealthArgs',
    connectPatch: true,
  }),
  jsStealth: boolOpt('注入 StealthScripts2025 JS 脚本', false, {
    envKey: 'BROWSER_JS_STEALTH',
    browserKey: 'jsStealth',
    connectPatch: true,
  }),

  // Runtime options
  viewport: strOpt('窗口视口尺寸（如 1280x720）', {
    browserKey: 'viewport',
    connectPatch: true,
    parse: parseViewportOption,
  }),
  acceptInsecureCerts: boolOpt('忽略自签名和过期证书错误', false, {
    envKey: 'BROWSER_ACCEPT_INSECURE_CERTS',
    browserKey: 'acceptInsecureCerts',
    connectPatch: true,
  }),
  blockedUrlPattern: arrOpt('阻止指定 URL Pattern', {
    reloadable: true,
    parse: (raw: unknown) => {
      const arr = parseStringArrayOption(raw);
      if (!arr?.length) return undefined;
      validateUrlPatterns(arr, '--blockedUrlPattern');
      return arr;
    },
  }),
  allowedUrlPattern: arrOpt('仅允许指定 URL Pattern', {
    reloadable: true,
    parse: (raw: unknown) => {
      if (raw === undefined) return undefined;
      const arr = parseStringArrayOption(raw);
      if (!arr || arr.length === 0) {
        throw new SessionConfigError(
          'VALIDATION',
          'Invalid --allowedUrlPattern: at least one pattern is required.',
        );
      }
      validateUrlPatterns(arr, '--allowedUrlPattern');
      return arr;
    },
  }),

  // Tool & screenshot options
  screenshotFormat: strOpt('默认截图格式', {
    default: 'png',
    choices: ['jpeg', 'png', 'webp'],
    reloadable: true,
  }),
  screenshotQuality: {
    type: 'number',
    describe: '截图压缩质量（0-100）',
    reloadable: true,
    parse: intParser('screenshotQuality', 0, 100),
  },
  screenshotMaxWidth: {
    type: 'number',
    describe: '截图最大宽度（px）',
    reloadable: true,
    parse: intParser('screenshotMaxWidth', 1),
  },
  screenshotMaxHeight: {
    type: 'number',
    describe: '截图最大高度（px）',
    reloadable: true,
    parse: intParser('screenshotMaxHeight', 1),
  },

  // Server / daemon options
  logFile: strOpt('调试日志写入文件路径'),
  pageIdRouting: boolOpt(
    'Require pageId on page-scoped tools and route requests by page ID.',
    true,
    {reloadable: true},
  ),
  experimentalDevtools: boolOpt('启用 DevTools Target 操作'),
  experimentalVision: boolOpt('启用基于坐标的视觉工具', false, {
    reloadable: true,
  }),
  memoryDebugging: boolOpt('启用内存调试工具', false, {
    hidden: true,
    alias: 'experimentalMemory',
    reloadable: true,
  }),
  experimentalIncludeAllPages: boolOpt('包含全部页面/webview', false, {
    reloadable: true,
  }),
  experimentalScreencast: boolOpt('启用录屏功能', false, {reloadable: true}),
  experimentalFfmpegPath: strOpt('自定义 ffmpeg 可执行文件路径', {
    hidden: true,
  }),
  screencastFps: {
    type: 'number',
    alias: 'experimentalScreencastFps',
    describe: '录屏帧率',
    reloadable: true,
    browserKey: 'screencastFps',
    parse: intParser('screencastFps', 1),
  },
  performanceCrux: boolOpt('启用 CrUX 性能数据集成', true, {
    hidden: true,
    reloadable: true,
  }),
  usageStatistics: boolOpt('是否允许发送匿名使用统计', true, {hidden: true}),
  javascriptEvaluation: boolOpt('允许执行自定义 JS', true, {reloadable: true}),
  fileNavigations: boolOpt('允许导航到 file: URL', true, {reloadable: true}),
  sourceMaps: boolOpt('启用 DevTools source maps', true, {reloadable: true}),
  maxNavigationSaved: {
    type: 'number',
    default: DEFAULT_MAX_NAVIGATION_SAVED,
    describe: `每个页面保留日志的导航次数（1-${MAX_NAVIGATION_SAVED_LIMIT}）`,
    parse: intParser('maxNavigationSaved', 1, MAX_NAVIGATION_SAVED_LIMIT),
  },
  outputMaxSize: {
    type: 'number',
    default: DEFAULT_OUTPUT_MAX_SIZE,
    describe: '受控产物目录最大总字节数（0 表示禁用 LRU 清理）',
    reloadable: true,
    envKey: 'BROWSERCLI_OUTPUT_MAX_SIZE',
    parse: nonNegativeIntParser('outputMaxSize'),
  },
  idleTimeoutMs: {
    type: 'number',
    default: DEFAULT_IDLE_TIMEOUT_MS,
    describe: 'Daemon 空闲自动退出超时毫秒数（0 表示禁用）',
    reloadable: true,
    envKey: 'BROWSERCLI_IDLE_TIMEOUT_MS',
    parse: nonNegativeIntParser('idleTimeoutMs'),
  },
  redactNetworkHeaders: boolOpt('脱敏敏感网络请求头', false, {
    reloadable: true,
  }),
  allowUnrestrictedPaths: boolOpt('解除受限工作区路径限制', false, {
    reloadable: true,
  }),
  filesystemRoot: arrOpt('允许文件系统工具访问的目录', {
    alias: 'workspace',
    default: DEFAULT_FILESYSTEM_ROOT,
    defaultDescription: 'OS temp directory',
    reloadable: true,
    parse: parseStringArrayOption,
  }),
  viaCli: boolOpt('Mark that the daemon was launched via CLI client.', false, {
    hidden: true,
    cliFlag: false,
  }),
  config: strOpt('指定 JSON 配置文件路径', {
    parse: (raw: unknown) =>
      typeof raw === 'string' && raw ? path.resolve(raw) : undefined,
  }),
  watchConfig: boolOpt('监听配置文件变更并热重载'),
  runtimeDirName: strOpt('Worker 运行时目录名称', {
    default: RUNTIME_DIR_NAME,
    hidden: true,
    cliFlag: false,
  }),
  debug: boolOpt('启用调试日志', false, {
    hidden: true,
    reloadable: true,
    cliFlag: false,
  }),
  logLevel: strOpt('日志级别', {
    hidden: true,
    reloadable: true,
    cliFlag: false,
  }),
  outputDir: strOpt('默认产物输出目录', {
    hidden: true,
    reloadable: true,
    cliFlag: false,
  }),
  toolResultRecording: strOpt('工具结果落盘记录配置', {
    hidden: true,
    reloadable: true,
    cliFlag: false,
    parse: (raw: unknown): ToolResultRecordingConfig | undefined =>
      parseJsonObject(raw, 'toolResultRecording', v =>
        ToolResultRecordingConfigSchema.parse(v),
      ),
  }),
  browser: strOpt('嵌套浏览器配置对象', {
    hidden: true,
    reloadable: false,
    cliFlag: false,
    parse: (raw: unknown): BrowserConfig | undefined =>
      parseJsonObject(raw, 'browser', v => BrowserConfigSchema.parse(v)),
  }),
  workerEntry: strOpt('自定义 daemon worker 入口脚本路径', {
    hidden: true,
    reloadable: false,
    cliFlag: false,
  }),
  isolate_workspace: boolOpt('按当前工作目录隔离 daemon 会话注册表', false, {
    hidden: true,
    reloadable: false,
    cliFlag: false,
  }),
  outputFormat: strOpt('CLI 默认输出格式（md, json, toon）', {
    choices: OUTPUT_FORMATS,
    hidden: true,
    reloadable: true,
    cliFlag: false,
  }),
} satisfies Record<string, ConfigOptionSpec>;

export type SessionOptionKey = keyof typeof SESSION_OPTION_SPECS;

// ─── 派生投影与查询原语 ──────────────────────────────────

export function parseOptionValue(
  key: SessionOptionKey,
  rawValue: unknown,
): unknown {
  const spec = SESSION_OPTION_SPECS[key] as ConfigOptionSpec;
  if (rawValue === undefined) return undefined;

  let value: unknown = rawValue;
  if (spec.parse) {
    value = spec.parse(rawValue);
  } else if (spec.type === 'boolean') {
    const parsed =
      typeof rawValue === 'boolean'
        ? rawValue
        : typeof rawValue === 'string'
          ? parseEnvBoolean(rawValue)
          : undefined;
    if (parsed === undefined) {
      throw new SessionConfigError(
        'VALIDATION',
        `配置项 ${String(key)} 需要布尔值（true/false），收到：${String(rawValue)}`,
      );
    }
    value = parsed;
  } else if (spec.type === 'number') {
    const num =
      typeof rawValue === 'string' && rawValue.trim() !== ''
        ? Number(rawValue)
        : rawValue;
    if (typeof num !== 'number' || Number.isNaN(num)) {
      throw new SessionConfigError(
        'VALIDATION',
        `配置项 ${String(key)} 需要数字，收到：${String(rawValue)}`,
      );
    }
    value = num;
  } else if (spec.type === 'array') {
    value = parseStringArrayOption(rawValue);
  }

  if (
    value !== undefined &&
    Array.isArray(spec.choices) &&
    !spec.choices.includes(value as never)
  ) {
    throw new SessionConfigError(
      'VALIDATION',
      `无效的 ${String(key)} 值：${String(rawValue)}（支持 ${spec.choices.join('、')}）`,
    );
  }
  return value;
}

/** 返回可暴露为 CLI flag 的规格子集（自动排除 viaCli 与内部/嵌套键）。 */
export function getCliFlagSpecs(): Partial<
  Record<SessionOptionKey, ConfigOptionSpec>
> {
  const result: Partial<Record<SessionOptionKey, ConfigOptionSpec>> = {};
  for (const [key, spec] of Object.entries(SESSION_OPTION_SPECS) as Array<
    [SessionOptionKey, ConfigOptionSpec]
  >) {
    if (spec.cliFlag === false) continue;
    if (key === 'headless') {
      result[key] = {...spec, default: true};
    } else if (key === 'categoryExtensions') {
      result[key] = {
        ...spec,
        defaultDescription:
          'true unless autoConnect, browserUrl or wsEndpoint is set',
      };
    } else if (key === 'isolated') {
      result[key] = {
        ...spec,
        defaultDescription:
          'true unless userDataDir, autoConnect, browserUrl or wsEndpoint is set',
      };
    } else {
      result[key] = spec;
    }
  }
  return result;
}

/** 返回默认值对象（无 yargs 依赖）。 */
export function getOptionDefaults(
  isViaCli: boolean,
): Partial<SessionConfigData> {
  const defaults: Record<string, unknown> = {};
  for (const [key, spec] of Object.entries(SESSION_OPTION_SPECS) as Array<
    [SessionOptionKey, ConfigOptionSpec]
  >) {
    if (key === 'headless' && isViaCli) {
      defaults[key] = true;
    } else if (spec.default !== undefined) {
      defaults[key] = spec.default;
    }
  }
  defaults.filesystemRoot = DEFAULT_FILESYSTEM_ROOT;
  return defaults as Partial<SessionConfigData>;
}

/** 派生可热重载选项集合。 */
const RELOADABLE_KEYS: ReadonlySet<SessionOptionKey> = new Set(
  (
    Object.entries(SESSION_OPTION_SPECS) as Array<
      [SessionOptionKey, ConfigOptionSpec]
    >
  )
    .filter(([, spec]) => spec.reloadable === true)
    .map(([key]) => key),
);

export const isReloadableOption = (name: SessionOptionKey): boolean =>
  RELOADABLE_KEYS.has(name);

/** 派生顶层环境变量映射表（嵌套 `browser.*` 保留在 parseEnvConfig）。 */
export function getTopLevelEnvEntries(): ReadonlyArray<{
  key: SessionOptionKey;
  envKey: string;
  type: ConfigOptionType;
}> {
  const entries: Array<{
    key: SessionOptionKey;
    envKey: string;
    type: ConfigOptionType;
  }> = [];
  for (const [key, spec] of Object.entries(SESSION_OPTION_SPECS) as Array<
    [SessionOptionKey, ConfigOptionSpec]
  >) {
    if (spec.envKey) {
      entries.push({key, envKey: spec.envKey, type: spec.type});
    }
  }
  return entries;
}

/** 派生同优先级 `browser.* -> topLevel` 回填键对（含实验别名 `experimentalScreencastFps`）。 */
export function getHoistableBrowserKeyPairs(): ReadonlyArray<
  readonly [keyof BrowserConfig, keyof SessionConfigData]
> {
  const pairs: Array<readonly [keyof BrowserConfig, keyof SessionConfigData]> =
    [];
  for (const [key, spec] of Object.entries(SESSION_OPTION_SPECS) as Array<
    [SessionOptionKey, ConfigOptionSpec]
  >) {
    if (spec.browserKey) {
      pairs.push([spec.browserKey, key as keyof SessionConfigData]);
    }
  }
  pairs.push(['experimentalScreencastFps', 'experimentalScreencastFps']);
  return pairs;
}

/** 派生运行期 `browser.connect` 18 键补丁规格列表。 */
export function getBrowserConnectPatchSpecs(): ReadonlyArray<{
  topKey: SessionOptionKey;
  browserKey: keyof BrowserConfig;
}> {
  const entries: Array<{
    topKey: SessionOptionKey;
    browserKey: keyof BrowserConfig;
  }> = [];
  for (const [key, spec] of Object.entries(SESSION_OPTION_SPECS) as Array<
    [SessionOptionKey, ConfigOptionSpec]
  >) {
    if (spec.connectPatch && spec.browserKey) {
      entries.push({topKey: key, browserKey: spec.browserKey});
    }
  }
  return entries;
}

/** 派生 alias -> canonical key 映射表。 */
export function getConfigAliasMap(): Map<string, SessionOptionKey> {
  const map = new Map<string, SessionOptionKey>();
  for (const [key, spec] of Object.entries(SESSION_OPTION_SPECS) as Array<
    [SessionOptionKey, ConfigOptionSpec]
  >) {
    if (!spec.alias) continue;
    for (const alias of Array.isArray(spec.alias) ? spec.alias : [spec.alias]) {
      map.set(alias, key);
    }
  }
  return map;
}

export const CLI_EXAMPLES: Array<[string, string]> = [
  [
    '$0 --browserUrl http://127.0.0.1:9222',
    'Connect to an existing browser instance via HTTP',
  ],
  [
    '$0 --wsEndpoint ws://127.0.0.1:9222/devtools/browser/abc123',
    'Connect to an existing browser instance via WebSocket',
  ],
  ['$0 --channel beta', 'Use Chrome Beta installed on this system'],
  ['$0 --no-headless', 'Launch browser in headed mode'],
  ['$0 --cloak', 'Launch CloakBrowser anti-detection binary'],
  [
    '$0 --config ./browsercli.config.json --watch-config',
    'Load and watch config file',
  ],
];

export const CONFLICTING_ARGS: ReadonlyArray<ReadonlyArray<SessionOptionKey>> =
  [
    ['channel', 'executablePath', 'browserUrl', 'wsEndpoint'],
    ['userDataDir', 'browserUrl', 'wsEndpoint'],
    ['userDataDir', 'isolated'],
    ['autoConnect', 'isolated'],
    ['autoConnect', 'executablePath'],
    ['blockedUrlPattern', 'allowedUrlPattern'],
    ['allowUnrestrictedPaths', 'filesystemRoot'],
    ['categoryPwa', 'autoConnect'],
    ['categoryPwa', 'browserUrl', 'wsEndpoint'],
  ];

export const IMPLICATIONS: ReadonlyArray<
  readonly [SessionOptionKey, SessionOptionKey]
> = [['wsHeaders', 'wsEndpoint']];

const isOptionActive = (v: unknown): boolean => v !== undefined && v !== false;

export function validateConfigConflicts(
  explicitArgs: Record<string, unknown>,
): void {
  const active = new Set(
    Object.entries(explicitArgs)
      .filter(([, v]) => isOptionActive(v))
      .map(([k]) => k),
  );
  if (active.has('workspace')) active.add('filesystemRoot');
  for (const group of CONFLICTING_ARGS) {
    const hit = group.filter(arg => active.has(arg));
    if (hit.length > 1) {
      throw new SessionConfigError(
        'BROWSER_CONFIG_CONFLICT',
        `Arguments ${String(hit[0])} and ${String(hit[1])} are mutually exclusive`,
      );
    }
  }
}

export function validateConfigImplications(
  explicitArgs: Record<string, unknown>,
): void {
  for (const [key, implied] of IMPLICATIONS) {
    if (
      isOptionActive(explicitArgs[key]) &&
      !isOptionActive(explicitArgs[implied])
    ) {
      throw new SessionConfigError(
        'VALIDATION',
        `Implications failed:\n  ${String(key)} -> ${String(implied)}`,
      );
    }
  }
}

export const toKebabCase = (key: string): string =>
  key.replace(/[A-Z]/g, m => `-${m.toLowerCase()}`);

export function getKnownConfigKeys(): Set<string> {
  const keys = new Set<string>(Object.keys(SESSION_OPTION_SPECS));
  for (const alias of getConfigAliasMap().keys()) {
    keys.add(alias);
  }
  return keys;
}
