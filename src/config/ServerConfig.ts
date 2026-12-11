/**
 * @license
 * Copyright 2026 Browser-CLI
 * SPDX-License-Identifier: Apache-2.0
 */

import {isDeepStrictEqual} from 'node:util';

import {yargs} from '../third_party/index.js';

import {
  type ConfigOption,
  DEFAULT_FILESYSTEM_ROOT,
  isReloadableOption,
  type ServerOptions,
  serverOptions,
  serverOptionsForViaCli,
  stripYargsPositionalArgs,
  validateConfigConflicts,
  validateConfigImplications,
} from './options.js';
import {type GlobalConfig, validateGlobalConfig} from './schema.js';

const DEEP_MERGE_KEYS = new Set<string>(['browser', 'toolResultRecording']);
const KNOWN_CONFIG_KEYS = new Set<string>(Object.keys(serverOptions));
const isKnownConfigKey = (key: string): key is keyof ServerOptions => KNOWN_CONFIG_KEYS.has(key);

function copyOption<K extends keyof GlobalConfig>(target: Partial<GlobalConfig>, source: Readonly<Partial<GlobalConfig>>, key: K): void {
  if (key in source && source[key] !== undefined) target[key] = source[key];
  else delete target[key];
}

export function mergeConfigLayers(...layers: Array<Readonly<Partial<GlobalConfig>> | undefined>): GlobalConfig {
  const merged: GlobalConfig = {};
  for (const layer of layers) {
    if (!layer) continue;
    for (const [key, value] of Object.entries(layer)) {
      if (value === undefined) continue;
      if (DEEP_MERGE_KEYS.has(key) && typeof value === 'object' && value !== null && !Array.isArray(value)) {
        const prev = (merged as Record<string, unknown>)[key];
        (merged as Record<string, unknown>)[key] =
          prev && typeof prev === 'object' && !Array.isArray(prev) ? {...(prev as object), ...(value as object)} : {...(value as object)};
      } else {
        (merged as Record<string, unknown>)[key] = value;
      }
    }
  }
  return merged;
}

function mergeReloadableLayer(prev: Readonly<Partial<GlobalConfig>>, next: Readonly<Partial<GlobalConfig>>): Partial<GlobalConfig> {
  const merged: Partial<GlobalConfig> = {...prev};
  for (const name of Object.keys(serverOptions)) {
    if (isKnownConfigKey(name) && isReloadableOption(name)) copyOption(merged, next, name as keyof GlobalConfig);
  }
  return merged;
}

export interface ReadonlyServerConfig {
  readonly resolved: Readonly<GlobalConfig>;
  readonly configPath?: string;
}

export class ServerConfig implements ReadonlyServerConfig {
  #cliArgs: Readonly<Partial<GlobalConfig>>;
  #envArgs: Readonly<Partial<GlobalConfig>>;
  #fileArgs: Readonly<Partial<GlobalConfig>>;
  #cachedArgs: Readonly<Partial<GlobalConfig>>;
  readonly #configPath?: string;
  readonly #env: NodeJS.ProcessEnv;
  #resolved: Readonly<GlobalConfig>;

  constructor(init: {
    cliArgs: Partial<GlobalConfig>; envArgs?: Partial<GlobalConfig>; fileArgs: Partial<GlobalConfig>;
    cachedArgs?: Partial<GlobalConfig>; configPath?: string; env?: NodeJS.ProcessEnv; resolved: GlobalConfig;
  }) {
    this.#cliArgs = {...init.cliArgs};
    this.#envArgs = {...(init.envArgs ?? {})};
    this.#fileArgs = {...init.fileArgs};
    this.#cachedArgs = {...(init.cachedArgs ?? {})};
    this.#configPath = init.configPath;
    this.#env = init.env ?? process.env;
    this.#resolved = {...init.resolved};
  }

  static validateConflicts = validateConfigConflicts;
  static validateImplications = validateConfigImplications;

  static applyDefaults(
    explicitArgs: Partial<GlobalConfig>,
    options?: {env?: NodeJS.ProcessEnv; suppressUsageStatisticsNotice?: boolean},
  ): GlobalConfig {
    const env = options?.env ?? process.env;
    const isViaCli = explicitArgs.viaCli === true;
    const baseOptions: Record<string, ConfigOption> = isViaCli ? serverOptionsForViaCli : serverOptions;
    const parsed = yargs([]).parserConfiguration({'strip-aliased': true, 'camel-case-expansion': false}).options(baseOptions).parseSync([]);
    const defaults = {...(stripYargsPositionalArgs(parsed) as Partial<GlobalConfig>), filesystemRoot: DEFAULT_FILESYSTEM_ROOT};
    const filtered: Partial<GlobalConfig> = {};
    for (const key of Object.keys(explicitArgs)) {
      if (!isKnownConfigKey(key)) continue;
      const typedKey = key as keyof GlobalConfig;
      if (explicitArgs[typedKey] === undefined && baseOptions[key] && 'default' in baseOptions[key]) continue;
      copyOption(filtered, explicitArgs, typedKey);
    }
    const resolvedArgs = mergeConfigLayers(defaults, filtered);

    const launchesByChannel =
      !resolvedArgs.browserUrl && !resolvedArgs.wsEndpoint && !resolvedArgs.executablePath &&
      !resolvedArgs.browser?.browserURL && !resolvedArgs.browser?.wsEndpoint && !resolvedArgs.browser?.executablePath;
    if (!launchesByChannel && explicitArgs.channel === undefined && explicitArgs.browser?.channel === undefined) delete resolvedArgs.channel;

    if (isViaCli) {
      resolvedArgs.pageIdRouting = true;
      if (resolvedArgs.filesystemRoot === DEFAULT_FILESYSTEM_ROOT && explicitArgs.allowUnrestrictedPaths !== false) {
        resolvedArgs.allowUnrestrictedPaths = true;
        resolvedArgs.filesystemRoot = undefined;
      }
      const connectsToExisting = Boolean(
        resolvedArgs.autoConnect || resolvedArgs.browserUrl || resolvedArgs.wsEndpoint ||
        resolvedArgs.browser?.autoConnect || resolvedArgs.browser?.browserURL || resolvedArgs.browser?.wsEndpoint,
      );
      if (explicitArgs.isolated === undefined && resolvedArgs.userDataDir === undefined && !connectsToExisting) resolvedArgs.isolated = true;
      if (resolvedArgs.categoryExtensions === undefined && !connectsToExisting) resolvedArgs.categoryExtensions = true;
    }

    if (env['CI'] || env['BROWSERCLI_NO_USAGE_STATISTICS']) {
      if (!options?.suppressUsageStatisticsNotice) {
        console.error("turning off usage statistics. process.env['CI'] || process.env['BROWSERCLI_NO_USAGE_STATISTICS'] is set.");
      }
      resolvedArgs.usageStatistics = false;
    }
    if (resolvedArgs.categoryExperimentalThirdParty === undefined && env['BROWSERCLI_CATEGORY_EXPERIMENTAL_THIRD_PARTY']) {
      resolvedArgs.categoryExperimentalThirdParty = true;
    }

    const keepDefaultFsRoot = resolvedArgs.filesystemRoot === DEFAULT_FILESYSTEM_ROOT;
    const validated = validateGlobalConfig(resolvedArgs);
    if (keepDefaultFsRoot) validated.filesystemRoot = DEFAULT_FILESYSTEM_ROOT;
    return validated;
  }

  static create(options: {
    cliArgs?: Partial<GlobalConfig>; envArgs?: Partial<GlobalConfig>; fileArgs?: Partial<GlobalConfig>;
    cachedArgs?: Partial<GlobalConfig>; configPath?: string; env?: NodeJS.ProcessEnv;
    suppressUsageStatisticsNotice?: boolean; validate?: boolean; applyDefaults?: boolean;
  } = {}): ServerConfig {
    const cliArgs = options.cliArgs ? {...options.cliArgs} : {};
    const envArgs = options.envArgs ? {...options.envArgs} : {};
    const fileArgs = options.fileArgs ? {...options.fileArgs} : {};
    const cachedArgs = options.cachedArgs ? {...options.cachedArgs} : {};
    const explicitMerged = mergeConfigLayers(fileArgs, envArgs, cliArgs, options.configPath ? {config: options.configPath} : undefined);
    if (options.validate !== false) {
      ServerConfig.validateConflicts(explicitMerged);
      ServerConfig.validateImplications(explicitMerged);
    }
    const combined = mergeConfigLayers(cachedArgs, explicitMerged);
    const resolved = options.applyDefaults === false
      ? validateGlobalConfig(combined)
      : ServerConfig.applyDefaults(combined, {env: options.env, suppressUsageStatisticsNotice: options.suppressUsageStatisticsNotice});
    return new ServerConfig({cliArgs, envArgs, fileArgs, cachedArgs, configPath: options.configPath, env: options.env, resolved});
  }

  get cliArgs(): Readonly<Partial<GlobalConfig>> { return this.#cliArgs; }
  get envArgs(): Readonly<Partial<GlobalConfig>> { return this.#envArgs; }
  get fileArgs(): Readonly<Partial<GlobalConfig>> { return this.#fileArgs; }
  get cachedArgs(): Readonly<Partial<GlobalConfig>> { return this.#cachedArgs; }
  get configPath(): string | undefined { return this.#configPath; }
  get resolved(): Readonly<GlobalConfig> { return this.#resolved; }

  withFileArgs(fileArgs: Partial<GlobalConfig>): ServerConfig {
    return ServerConfig.create({
      cliArgs: {...this.#cliArgs}, envArgs: {...this.#envArgs}, fileArgs,
      cachedArgs: {...this.#cachedArgs}, configPath: this.#configPath, env: this.#env, suppressUsageStatisticsNotice: true,
    });
  }

  mergeReloadable(next: ServerConfig, options?: {env?: NodeJS.ProcessEnv}): ServerConfig {
    return ServerConfig.create({
      cliArgs: mergeReloadableLayer(this.#cliArgs, next.#cliArgs),
      envArgs: mergeReloadableLayer(this.#envArgs, next.#envArgs),
      fileArgs: mergeReloadableLayer(this.#fileArgs, next.#fileArgs),
      cachedArgs: {...this.#cachedArgs}, configPath: this.#configPath, env: options?.env ?? this.#env, suppressUsageStatisticsNotice: true,
    });
  }

  getRestartRequiredChanges(next: ServerConfig): Array<keyof GlobalConfig> {
    const changed: Array<keyof GlobalConfig> = [];
    for (const name of Object.keys(serverOptions)) {
      if (!isKnownConfigKey(name) || isReloadableOption(name)) continue;
      const k = name as keyof GlobalConfig;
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

  commit(next: ServerConfig): void {
    this.#cliArgs = next.#cliArgs; this.#envArgs = next.#envArgs;
    this.#fileArgs = next.#fileArgs; this.#cachedArgs = next.#cachedArgs; this.#resolved = next.#resolved;
  }
}
