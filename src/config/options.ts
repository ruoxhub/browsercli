/**
 * @license
 * Copyright 2026 Browser-CLI
 * SPDX-License-Identifier: Apache-2.0
 */

import os from 'node:os';
import path from 'node:path';

import type {YargsOptions} from '../third_party/index.js';

import {CHANNELS, type ChannelInput, RUNTIME_DIR_NAME} from './constants.js';
import {
  type BrowserConfig,
  BrowserConfigSchema,
  OUTPUT_FORMATS,
  type SessionConfigData,
  type ToolResultRecordingConfig,
  ToolResultRecordingConfigSchema,
} from './schema.js';

export {CHANNELS, type ChannelInput};

export interface ConfigOption extends YargsOptions {
  reloadable?: boolean;
  envKey?: string;
  browserKey?: keyof BrowserConfig;
}
export type ConfigOptionMeta = ConfigOption;

export interface CategoryOption {
  type: 'boolean';
  describe: string;
  default?: boolean;
  defaultDescription?: string;
  hidden?: boolean;
  reloadable?: boolean;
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
  [K in ConfigToolCategory as CategoryFlagName<K>]: CategoryOption;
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
    throw new Error(`Invalid ${flagName} "${raw}": ${msg}`);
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
      throw new Error(
        `Invalid ${flagName} "${raw}": ${err instanceof Error ? err.message : String(err)}`,
        {cause: err},
      );
    }
    if (p.hasRegExpGroups)
      fail(
        raw,
        'a regexp group is not enforced on redirects or subresources. Use an exact value or a "*" wildcard instead.',
      );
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

const intCoerce =
  (name: string, min: number, max?: number) =>
  (v: number | undefined): number | undefined => {
    if (v === undefined) return undefined;
    if (!Number.isInteger(v) || v < min || (max !== undefined && v > max)) {
      throw new Error(
        `Invalid ${name} ${v}. Expected ${max !== undefined ? `an integer between ${min} and ${max}` : 'a positive integer'}.`,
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
  const v: unknown = typeof raw === 'string' ? JSON.parse(raw) : raw;
  if (typeof v !== 'object' || v === null || Array.isArray(v))
    throw new Error(`${label} must be a JSON object`);
  return parse(v as Record<string, unknown>);
}

const boolOpt = (
  describe: string,
  def = false,
  extra?: Partial<ConfigOption>,
): ConfigOption => ({type: 'boolean', describe, default: def, ...extra});
const strOpt = (
  describe: string,
  extra?: Partial<ConfigOption>,
): ConfigOption => ({type: 'string', describe, ...extra});
const arrOpt = (
  describe: string,
  extra?: Partial<ConfigOption>,
): ConfigOption => ({type: 'array', string: true, describe, ...extra});

function urlError(prefix: string, url: string, msg: string): never {
  throw new Error(`${prefix} ${url} ${msg}`);
}

export const browserOptions = {
  autoConnect: boolOpt('自动连接到本地运行中的 Chrome 实例 (Chrome 144+)'),
  browserUrl: strOpt(
    '连接运行中的 Chrome 远程调试地址（如 http://127.0.0.1:9222）',
    {
      alias: 'u',
      coerce: (url: string | undefined): string | undefined => {
        if (!url) return undefined;
        try {
          new URL(url);
          return url;
        } catch {
          urlError('Provided browserUrl', url, 'is not valid URL.');
        }
      },
    },
  ),
  wsEndpoint: strOpt(
    'WebSocket 端点地址（如 ws://127.0.0.1:9222/devtools/browser/...）',
    {
      alias: 'w',
      coerce: (url: string | undefined): string | undefined => {
        if (!url) return undefined;
        let parsed: URL;
        try {
          parsed = new URL(url);
        } catch {
          urlError('Provided wsEndpoint', url, 'is not valid URL.');
        }
        if (parsed.protocol !== 'ws:' && parsed.protocol !== 'wss:')
          urlError(
            'Provided wsEndpoint',
            url,
            'must use ws:// or wss:// protocol.',
          );
        return url;
      },
    },
  ),
  wsHeaders: {
    type: 'string',
    describe: 'WebSocket 连接自定义请求头（JSON 对象）',
    coerce: (val: unknown): Record<string, string> | undefined => {
      if (!val) return undefined;
      try {
        return parseJsonObject(val, 'Headers', parsed => {
          for (const [k, v] of Object.entries(parsed))
            if (typeof v !== 'string')
              throw new Error(`Header "${k}" must have a string value`);
          return parsed as Record<string, string>;
        });
      } catch (err) {
        throw new Error(
          `Invalid JSON for wsHeaders: ${err instanceof Error ? err.message : String(err)}`,
        );
      }
    },
  },
  headless: boolOpt('以无头模式运行浏览器'),
  executablePath: strOpt('本地自定义浏览器可执行文件路径', {alias: 'e'}),
  isolated: boolOpt(
    '创建临时 user-data-dir（连接已有浏览器时为本会话创建隔离 BrowserContext），退出后清理',
  ),
  userDataDir: strOpt('指定 Chrome 用户数据目录'),
  channel: strOpt(
    '本地启动浏览器渠道（stable, beta, dev, canary, chrome, firefox 等）',
    {choices: CHANNELS, default: 'stable'},
  ),
  proxyServer: strOpt('代理服务器配置'),
  chromeArg: arrOpt('传递给 Chrome 启动进程的附加参数'),
  ignoreDefaultChromeArg: arrOpt('禁用指定的 Chrome 默认参数'),
  cloak: boolOpt('启用 CloakBrowser 源码级反检测二进制'),
  minimalStealth: boolOpt('启用最小反检测启动参数', true),
  fullStealthArgs: boolOpt('启用全量隐身启动参数'),
  jsStealth: boolOpt('注入 StealthScripts2025 JS 脚本'),
} satisfies Record<string, ConfigOption>;

export type BrowserOptions = typeof browserOptions;

export const runtimeOptions = {
  viewport: {
    type: 'string',
    describe: '窗口视口尺寸（如 1280x720）',
    coerce: (arg: unknown): {width: number; height: number} | undefined => {
      const errMsg =
        'Invalid viewport. Expected format is `1280x720` with positive integer width and height.';
      if (arg === undefined) return undefined;
      const [w, h] =
        typeof arg === 'object' && arg !== null && !Array.isArray(arg)
          ? [
              Number((arg as Record<string, unknown>).width),
              Number((arg as Record<string, unknown>).height),
            ]
          : typeof arg === 'string' && arg.split('x').length === 2
            ? arg.split('x').map(Number)
            : [NaN, NaN];
      if (!Number.isInteger(w) || !Number.isInteger(h) || w <= 0 || h <= 0)
        throw new Error(errMsg);
      return {width: w, height: h};
    },
  },
  acceptInsecureCerts: boolOpt('忽略自签名和过期证书错误'),
  blockedUrlPattern: arrOpt('阻止指定 URL Pattern', {
    reloadable: true,
    coerce: (arg: string[] | undefined) => {
      if (!arg?.length) return undefined;
      validateUrlPatterns(arg, '--blockedUrlPattern');
      return arg;
    },
  }),
  allowedUrlPattern: arrOpt('仅允许指定 URL Pattern', {
    reloadable: true,
    coerce: (arg: string[] | undefined) => {
      if (arg === undefined) return undefined;
      if (arg.length === 0)
        throw new Error(
          'Invalid --allowedUrlPattern: at least one pattern is required.',
        );
      validateUrlPatterns(arg, '--allowedUrlPattern');
      return arg;
    },
  }),
} satisfies Record<string, ConfigOption>;

export const toolOptions = {
  screenshotFormat: strOpt('默认截图格式', {
    default: 'png',
    choices: ['jpeg', 'png', 'webp'],
    reloadable: true,
  }),
  screenshotQuality: {
    type: 'number',
    describe: '截图压缩质量（0-100）',
    reloadable: true,
    coerce: intCoerce('screenshotQuality', 0, 100),
  },
  screenshotMaxWidth: {
    type: 'number',
    describe: '截图最大宽度（px）',
    reloadable: true,
    coerce: intCoerce('screenshotMaxWidth', 1),
  },
  screenshotMaxHeight: {
    type: 'number',
    describe: '截图最大高度（px）',
    reloadable: true,
    coerce: intCoerce('screenshotMaxHeight', 1),
  },
} satisfies Record<string, ConfigOption>;

export const DEFAULT_FILESYSTEM_ROOT: string[] = [os.tmpdir()];
export const DEFAULT_MAX_NAVIGATION_SAVED = 3;
export const MAX_NAVIGATION_SAVED_LIMIT = 25;

export const serverOptions = {
  ...getCategoryOptions(),
  ...browserOptions,
  ...runtimeOptions,
  ...toolOptions,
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
    coerce: intCoerce('screencastFps', 1),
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
    coerce: intCoerce('maxNavigationSaved', 1, MAX_NAVIGATION_SAVED_LIMIT),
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
  }),
  viaCli: boolOpt('Mark that the daemon was launched via CLI client.', false, {
    hidden: true,
  }),
  config: strOpt('指定 JSON 配置文件路径', {
    coerce: (p: string | undefined) => (p ? path.resolve(p) : undefined),
  }),
  watchConfig: boolOpt('监听配置文件变更并热重载'),
  runtimeDirName: strOpt('Worker 运行时目录名称', {
    default: RUNTIME_DIR_NAME,
    hidden: true,
  }),
  debug: boolOpt('启用调试日志', false, {hidden: true, reloadable: true}),
  logLevel: strOpt('日志级别', {hidden: true, reloadable: true}),
  outputDir: strOpt('默认产物输出目录', {hidden: true, reloadable: true}),
  toolResultRecording: strOpt('工具结果落盘记录配置', {
    hidden: true,
    reloadable: true,
    coerce: (raw: unknown): ToolResultRecordingConfig | undefined =>
      parseJsonObject(raw, 'toolResultRecording', v =>
        ToolResultRecordingConfigSchema.parse(v),
      ),
  }),
  browser: strOpt('嵌套浏览器配置对象', {
    hidden: true,
    reloadable: false,
    coerce: (raw: unknown): BrowserConfig | undefined =>
      parseJsonObject(raw, 'browser', v => BrowserConfigSchema.parse(v)),
  }),
  workerEntry: strOpt('自定义 daemon worker 入口脚本路径', {
    hidden: true,
    reloadable: false,
  }),
  isolate_workspace: boolOpt('按当前工作目录隔离 daemon 会话注册表', false, {
    hidden: true,
    reloadable: false,
  }),
  outputFormat: strOpt('CLI 默认输出格式（md, json, toon）', {
    choices: OUTPUT_FORMATS,
    hidden: true,
    reloadable: true,
  }),
} satisfies Record<string, ConfigOption>;

export type ServerOptions = typeof serverOptions;

export const serverOptionsForViaCli: ServerOptions = {
  ...serverOptions,
  headless: {...serverOptions.headless, default: true},
  categoryExtensions: {
    ...serverOptions.categoryExtensions,
    defaultDescription:
      'true unless autoConnect, browserUrl or wsEndpoint is set',
  },
  isolated: {
    ...serverOptions.isolated,
    defaultDescription:
      'true unless userDataDir, autoConnect, browserUrl or wsEndpoint is set',
  },
};

export function getCliOptions(): Partial<
  Record<keyof ServerOptions, YargsOptions>
> {
  const options: Partial<Record<keyof ServerOptions, YargsOptions>> =
    withoutDefaults(serverOptionsForViaCli);
  for (const k of [
    'browser',
    'toolResultRecording',
    'runtimeDirName',
    'debug',
    'logLevel',
    'outputDir',
    'viaCli',
    'workerEntry',
    'isolate_workspace',
    'outputFormat',
  ] as const)
    delete options[k];
  return options;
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

export const CONFLICTING_ARGS: ReadonlyArray<
  ReadonlyArray<keyof ServerOptions>
> = [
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
  readonly [keyof ServerOptions, keyof ServerOptions]
> = [['wsHeaders', 'wsEndpoint']];

export function withoutDefaults(
  options: Record<string, YargsOptions>,
): Record<string, YargsOptions> {
  const result: Record<string, YargsOptions> = {};
  for (const [key, option] of Object.entries(options)) {
    const copy: YargsOptions = {...option};
    if (copy.default !== undefined) {
      copy.defaultDescription ??= JSON.stringify(copy.default);
      delete copy.default;
    }
    result[key] = copy;
  }
  return result;
}

export function stripYargsPositionalArgs<T extends {_?: unknown; $0?: unknown}>(
  parsed: T,
): {
  [K in keyof T as string extends K
    ? never
    : K extends '_' | '$0'
      ? never
      : K]: T[K];
} {
  const copy = {...parsed};
  delete copy._;
  delete copy.$0;
  return copy;
}

const RELOADABLE_KEYS: ReadonlySet<keyof ServerOptions> = new Set(
  (Object.entries(serverOptions) as Array<[keyof ServerOptions, ConfigOption]>)
    .filter(([, m]) => m.reloadable === true)
    .map(([k]) => k),
);

export const isReloadableOption = (name: keyof ServerOptions): boolean =>
  RELOADABLE_KEYS.has(name);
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
    if (hit.length > 1)
      throw new Error(
        `Arguments ${String(hit[0])} and ${String(hit[1])} are mutually exclusive`,
      );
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
      throw new Error(
        `Implications failed:\n  ${String(key)} -> ${String(implied)}`,
      );
    }
  }
}

export const toKebabCase = (key: string): string =>
  key.replace(/[A-Z]/g, m => `-${m.toLowerCase()}`);

export function getKnownConfigKeys(): Set<string> {
  const keys = new Set<string>(Object.keys(serverOptions));
  for (const option of Object.values(serverOptions) as ConfigOption[]) {
    if (!option.alias) continue;
    for (const alias of Array.isArray(option.alias)
      ? option.alias
      : [option.alias])
      keys.add(alias);
  }
  return keys;
}

export const CONFIG_OPTIONS: Partial<
  Record<keyof SessionConfigData, ConfigOption>
> = serverOptions as Partial<Record<keyof SessionConfigData, ConfigOption>>;
