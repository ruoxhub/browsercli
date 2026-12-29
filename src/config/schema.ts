/**
 * @license
 * Copyright 2026 Browser-CLI
 * SPDX-License-Identifier: Apache-2.0
 */

import type {zod as zodType} from '../third_party/index.js';
import {zod} from '../third_party/index.js';

import {CHANNELS} from './constants.js';

export const ENV_TRUE_VALUES: readonly string[] = ['true', '1', 'yes', 'on'];
export const ENV_FALSE_VALUES: readonly string[] = ['false', '0', 'no', 'off'];
export const OUTPUT_FORMATS = ['md', 'json', 'toon'] as const;
export type OutputFormat = (typeof OUTPUT_FORMATS)[number];

export function parseEnvBoolean(
  value: string | undefined,
): boolean | undefined {
  const normalized = value?.toLowerCase().trim();
  if (!normalized) return undefined;
  if (ENV_TRUE_VALUES.includes(normalized)) return true;
  if (ENV_FALSE_VALUES.includes(normalized)) return false;
  return undefined;
}

function optFields<
  const K extends readonly string[],
  S extends zodType.ZodTypeAny,
>(keys: K, schema: S): Record<K[number], S> {
  return Object.fromEntries(keys.map(k => [k, schema])) as Record<K[number], S>;
}

const optionalStringSchema = zod.string();
const booleanSchema = zod.preprocess(value => {
  if (typeof value !== 'string') return value;
  const n = value.toLowerCase().trim();
  return ENV_TRUE_VALUES.includes(n)
    ? true
    : ENV_FALSE_VALUES.includes(n)
      ? false
      : value;
}, zod.boolean());

const positiveIntSchema = zod.coerce.number().int().positive();
const portSchema = zod.coerce
  .number()
  .int()
  .min(1024, 'Invalid REMOTE_DEBUGGING_PORT')
  .max(65535, 'Invalid REMOTE_DEBUGGING_PORT');
const nonNegativeIntSchema = zod.preprocess(value => {
  if (typeof value === 'number') return value;
  if (typeof value === 'string' && value.trim() !== '') return Number(value);
  return value;
}, zod.number().int().nonnegative());
const stringArraySchema = zod.preprocess(value => {
  if (Array.isArray(value)) return value.map(String);
  if (typeof value === 'string') {
    if (value.startsWith('[') && value.endsWith(']')) {
      try {
        const parsed = JSON.parse(value);
        if (Array.isArray(parsed)) return parsed.map(String);
      } catch {
        /* fallback */
      }
    }
    return value
      .split(',')
      .map(s => s.trim())
      .filter(Boolean);
  }
  return value;
}, zod.array(zod.string()));

const ViewportSchema: zodType.ZodType<{width: number; height: number}> = zod
  .object({width: positiveIntSchema, height: positiveIntSchema})
  .strip() as zodType.ZodType<{width: number; height: number}>;

const TopLevelViewportSchema = zod.preprocess(value => {
  if (typeof value === 'string') {
    const parts = value.split('x');
    if (parts.length === 2)
      return {width: Number(parts[0]), height: Number(parts[1])};
  }
  return value;
}, ViewportSchema);

const CHANNEL_ALIASES = {
  chrome: 'stable',
  'chrome-beta': 'beta',
  'chrome-dev': 'dev',
  'chrome-canary': 'canary',
} as const;

const sharedBrowserFields = {
  channel: zod
    .enum(CHANNELS)
    .transform(ch =>
      ch in CHANNEL_ALIASES
        ? CHANNEL_ALIASES[ch as keyof typeof CHANNEL_ALIASES]
        : ch,
    )
    .optional(),
  ...optFields(
    [
      'headless',
      'isolated',
      'jsStealth',
      'cloak',
      'fullStealthArgs',
      'minimalStealth',
      'autoConnect',
      'acceptInsecureCerts',
      'redactNetworkHeaders',
      'experimentalDevtools',
      'experimentalVision',
      'memoryDebugging',
      'experimentalMemory',
      'experimentalIncludeAllPages',
      'experimentalScreencast',
      'performanceCrux',
      'usageStatistics',
      'javascriptEvaluation',
      'fileNavigations',
      'sourceMaps',
      'allowUnrestrictedPaths',
    ],
    booleanSchema.optional(),
  ),
  ...optFields(
    [
      'executablePath',
      'wsEndpoint',
      'userDataDir',
      'proxyServer',
      'logFile',
      'experimentalFfmpegPath',
    ],
    optionalStringSchema.optional(),
  ),
  ...optFields(
    [
      'chromeArg',
      'ignoreDefaultChromeArg',
      'blockedUrlPattern',
      'allowedUrlPattern',
      'workspace',
      'filesystemRoot',
    ],
    stringArraySchema.optional(),
  ),
  ...optFields(
    [
      'screenshotMaxWidth',
      'screenshotMaxHeight',
      'screencastFps',
      'experimentalScreencastFps',
    ],
    positiveIntSchema.optional(),
  ),
  maxNavigationSaved: zod.coerce.number().int().min(1).max(25).optional(),
  screenshotFormat: zod.enum(['jpeg', 'png', 'webp']).optional(),
  screenshotQuality: zod.coerce.number().int().min(0).max(100).optional(),
};

export const BrowserConfigSchema = zod
  .object({
    ...sharedBrowserFields,
    ...optFields(
      ['useStealthScripts', 'devtools', 'autoLaunch'],
      booleanSchema.optional(),
    ),
    ...optFields(
      ['browserURL', 'remoteDebuggingUrl', 'browserPath', 'userAgent'],
      optionalStringSchema.optional(),
    ),
    ...optFields(
      [
        'waitForBrowserPollMs',
        'maxCollectedUrls',
        'maxFilesPerCollect',
        'maxTotalContentSize',
        'maxSingleFileSize',
      ],
      positiveIntSchema.optional(),
    ),
    ...optFields(
      ['waitForBrowserTimeoutMs', 'timeout'],
      nonNegativeIntSchema.optional(),
    ),
    viewport: ViewportSchema.optional(),
    remoteDebuggingPort: portSchema.optional(),
    wsHeaders: zod.record(zod.string()).optional(),
    args: zod.array(zod.string()).optional(),
  })
  .strip();

export type BrowserConfig = zodType.infer<typeof BrowserConfigSchema>;

export const ToolResultRecordingConfigSchema = zod
  .object({
    enabled: booleanSchema.optional(),
    outputDir: optionalStringSchema.optional(),
  })
  .strip();

export type ToolResultRecordingConfig = zodType.infer<
  typeof ToolResultRecordingConfigSchema
>;

export const SessionConfigSchema = zod
  .object({
    ...sharedBrowserFields,
    ...optFields(
      [
        'debug',
        'pageIdRouting',
        'viaCli',
        'watchConfig',
        'isolate_workspace',
        'categoryInput',
        'categoryNavigation',
        'categoryEmulation',
        'categoryPerformance',
        'categoryNetwork',
        'categoryNetworkMocks',
        'categoryDebugging',
        'categoryExtensions',
        'categoryExperimentalThirdParty',
        'categoryMemory',
        'categoryExperimentalWebmcp',
        'categoryPwa',
        'categoryWebauthn',
      ],
      booleanSchema.optional(),
    ),
    ...optFields(
      [
        'browserUrl',
        'runtimeDirName',
        'logLevel',
        'outputDir',
        'config',
        'workerEntry',
      ],
      optionalStringSchema.optional(),
    ),
    ...optFields(
      ['outputMaxSize', 'idleTimeoutMs'],
      nonNegativeIntSchema.optional(),
    ),
    outputFormat: zod.enum(OUTPUT_FORMATS).optional(),
    browser: BrowserConfigSchema.optional(),
    toolResultRecording: ToolResultRecordingConfigSchema.optional(),
    viewport: TopLevelViewportSchema.optional(),
    wsHeaders: zod.preprocess(value => {
      if (typeof value === 'string') {
        try {
          return JSON.parse(value);
        } catch {
          return value;
        }
      }
      return value;
    }, zod.record(zod.string()).optional()),
  })
  .strip();

export type SessionConfigData = zodType.infer<typeof SessionConfigSchema>;

export function formatConfigValidationError(error: zodType.ZodError): string {
  return `Invalid configuration: ${error.issues.map(i => `${i.path.length > 0 ? i.path.join('.') : '<root>'}: ${i.message}`).join('; ')}`;
}

export function validateSessionConfig(config: unknown): SessionConfigData {
  const result = SessionConfigSchema.safeParse(config);
  if (!result.success)
    throw new Error(formatConfigValidationError(result.error));
  return result.data;
}
