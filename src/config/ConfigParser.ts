/**
 * @license
 * Copyright 2026 Browser-CLI
 * SPDX-License-Identifier: Apache-2.0
 */

import {existsSync, readFileSync} from 'node:fs';

import type {Argv} from 'yargs';

import {hideBin, yargs, type YargsOptions} from '../third_party/index.js';

import {ConfigLocator, defaultConfigLocator} from './ConfigLocator.js';
import {
  CLI_EXAMPLES,
  getKnownConfigKeys,
  serverOptions,
  stripYargsPositionalArgs,
  withoutDefaults,
} from './options.js';
import {type GlobalConfig, validateGlobalConfig} from './schema.js';
import {ServerConfig} from './ServerConfig.js';

const KNOWN_GLOBAL_CONFIG_KEYS = getKnownConfigKeys();
const FORBIDDEN_FILE_KEYS = new Set(['config', 'help', 'version']);
const getErrorMessage = (err: unknown): string => err instanceof Error ? err.message : String(err);

export interface ParseConfigFileOptions {
  strict?: boolean;
}

export function parseConfigFileContent(rawContent: string, options: ParseConfigFileOptions = {}): GlobalConfig {
  const parsed: unknown = JSON.parse(rawContent.replace(/^\uFEFF/, ''));
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    throw new Error('Config must be a JSON object');
  }
  if (options.strict) {
    for (const key of Object.keys(parsed)) {
      if (FORBIDDEN_FILE_KEYS.has(key)) throw new Error(`Option "${key}" cannot be specified inside a config file`);
    }
    const unknownKeys = Object.keys(parsed).filter(key => !KNOWN_GLOBAL_CONFIG_KEYS.has(key));
    if (unknownKeys.length > 0) throw new Error(`Unknown config option(s): ${unknownKeys.join(', ')}`);
    const configOptions = withoutDefaults(serverOptions);
    delete configOptions.config;
    const yargsParsed = yargs([]).parserConfiguration({'strip-aliased': true, 'camel-case-expansion': false}).options(configOptions).help(false).version(false).config(parsed as Record<string, unknown>).strict().fail(false).exitProcess(false).parseSync([]);
    return validateGlobalConfig(stripYargsPositionalArgs(yargsParsed));
  }
  return validateGlobalConfig(parsed);
}

export function parseConfigFile(configPath: string, rawContent?: string, options: ParseConfigFileOptions = {}): GlobalConfig {
  try { return parseConfigFileContent(rawContent ?? readFileSync(configPath, 'utf-8'), options); } catch (err) {
    throw new Error(`Invalid JSON config file: ${getErrorMessage(err)}`);
  }
}

export class ConfigParser {
  #configPath?: string;
  #cliArgs?: Partial<GlobalConfig>;
  #usageStatisticsNoticeShown = false;
  readonly configLocator: ConfigLocator;

  constructor(
    private version: string, private argv: string[] = process.argv,
    private env: NodeJS.ProcessEnv = process.env, private exitProcess = true, configLocator?: ConfigLocator,
  ) { this.configLocator = configLocator ?? new ConfigLocator(); }

  get configPath(): string | undefined { return this.#configPath; }

  buildCliParser(options: Record<string, YargsOptions> = serverOptions): Argv {
    const inst = yargs(hideBin(this.argv));
    return inst.scriptName('browsercli').parserConfiguration({'strip-aliased': true, 'strip-dashed': true}).options(options)
      .showHelpOnFail(false, 'Specify --help for available options').example(CLI_EXAMPLES)
      .wrap(Math.min(120, inst.terminalWidth())).help().version(this.version);
  }

  parseCliArgs(): Partial<GlobalConfig> {
    return stripYargsPositionalArgs(this.buildCliParser(withoutDefaults(serverOptions)).fail(false).exitProcess(this.exitProcess).parseSync()) as Partial<GlobalConfig>;
  }

  static parseConfigFile(configPath: string, rawContent?: string, options: ParseConfigFileOptions = {strict: true}): GlobalConfig {
    return parseConfigFile(configPath, rawContent, options);
  }
  parseConfigFile(configPath: string, rawContent?: string, options: ParseConfigFileOptions = {strict: true}): GlobalConfig {
    return ConfigParser.parseConfigFile(configPath, rawContent, options);
  }

  warnUnknownArgs(cliArgs: Partial<GlobalConfig>): void {
    const allowed = new Set(Object.keys(serverOptions));
    const unknown = Object.keys(cliArgs).filter(arg => !allowed.has(arg));
    if (unknown.length > 0) console.error(`Unknown arguments: ${unknown.map(arg => `--${arg}`)}`);
  }

  parseConfig(): ServerConfig {
    try {
      const cliArgs = this.parseCliArgs();
      this.#cliArgs = cliArgs;
      this.#configPath = cliArgs.config ?? this.configLocator.locate(this.env);
      this.warnUnknownArgs(cliArgs);
      return this.#resolveConfig(cliArgs);
    } catch (error) {
      if (this.exitProcess) { console.error(getErrorMessage(error)); process.exit(1); }
      throw error;
    }
  }

  parse(): GlobalConfig { return this.parseConfig().resolved; }
  reloadConfig(): ServerConfig { return this.#resolveConfig((this.#cliArgs ??= this.parseCliArgs())); }
  reload(): GlobalConfig { return this.reloadConfig().resolved; }

  #resolveConfig(cliArgs: Partial<GlobalConfig>): ServerConfig {
    const configPath = this.#configPath;
    const config = ServerConfig.create({
      cliArgs, fileArgs: configPath ? this.parseConfigFile(configPath) : {},
      configPath, env: this.env, suppressUsageStatisticsNotice: this.#usageStatisticsNoticeShown,
    });
    this.#usageStatisticsNoticeShown = true;
    return config;
  }
}

export interface LoadUserConfigOptions {
  locator?: ConfigLocator;
  env?: NodeJS.ProcessEnv;
}

export function loadUserConfigFile(filePath?: string, options: LoadUserConfigOptions = {}): GlobalConfig {
  const resolvedPath = filePath ?? (options.locator ?? defaultConfigLocator).locate(options.env);
  if (!resolvedPath || !existsSync(resolvedPath)) return {};
  try {
    const content = readFileSync(resolvedPath, 'utf-8').replace(/^\uFEFF/, '').trim();
    return content ? parseConfigFileContent(content) : {};
  } catch (error) {
    console.warn(`[Config] 读取配置文件失败: ${resolvedPath} — ${getErrorMessage(error)}`);
    return {};
  }
}
