/**
 * @license
 * Copyright 2026 Browser-CLI
 * SPDX-License-Identifier: Apache-2.0
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import {parseEnvBoolean} from './schema.js';
import {
  LEGACY_CONFIG_DIR_NAME,
  PLUGIN_CONFIG_FILENAME,
  RUNTIME_DIR_NAME,
  USER_CONFIG_DIR_NAME,
  USER_CONFIG_FILENAME,
} from './constants.js';

export const CONFIG_FILE_NAME = PLUGIN_CONFIG_FILENAME;
export const NO_CONFIG_DISCOVERY_ENV = 'BROWSERCLI_NO_CONFIG_DISCOVERY';

const isFile = (filePath: string): boolean => {
  try {
    return fs.statSync(filePath, {throwIfNoEntry: false})?.isFile() ?? false;
  } catch {
    return false;
  }
};

export class ConfigLocator {
  getPrimaryConfigPath(
    env: NodeJS.ProcessEnv = process.env,
    homedir = os.homedir(),
  ): string {
    const customDir =
      env['BROWSERCLI_CONFIG_DIR'] ?? env['PROXYCLI_CONFIG_DIR'];
    return customDir
      ? path.join(customDir, USER_CONFIG_FILENAME)
      : path.join(homedir, USER_CONFIG_DIR_NAME, USER_CONFIG_FILENAME);
  }

  getPlatformConfigPath(
    env: NodeJS.ProcessEnv = process.env,
    platform: NodeJS.Platform = process.platform,
    homedir = os.homedir(),
  ): string {
    if (platform === 'win32' && env['LOCALAPPDATA']) {
      return path.join(
        env['LOCALAPPDATA'],
        RUNTIME_DIR_NAME,
        USER_CONFIG_FILENAME,
      );
    }
    if (
      platform !== 'win32' &&
      env['XDG_CONFIG_HOME'] &&
      path.isAbsolute(env['XDG_CONFIG_HOME'])
    ) {
      return path.join(
        env['XDG_CONFIG_HOME'],
        RUNTIME_DIR_NAME,
        USER_CONFIG_FILENAME,
      );
    }
    return path.join(
      homedir,
      '.config',
      RUNTIME_DIR_NAME,
      USER_CONFIG_FILENAME,
    );
  }

  getGlobalConfigPath(
    env: NodeJS.ProcessEnv = process.env,
    platform: NodeJS.Platform = process.platform,
    homedir = os.homedir(),
  ): string {
    return this.getPlatformConfigPath(env, platform, homedir);
  }

  getSearchPaths(
    env: NodeJS.ProcessEnv = process.env,
    platform: NodeJS.Platform = process.platform,
    homedir = os.homedir(),
  ): string[] {
    const customDir =
      env['BROWSERCLI_CONFIG_DIR'] ?? env['PROXYCLI_CONFIG_DIR'];
    if (customDir) return [path.join(customDir, USER_CONFIG_FILENAME)];

    const candidates: string[] = [];
    if (env['PLUGIN_DATA'])
      candidates.push(path.join(env['PLUGIN_DATA'], PLUGIN_CONFIG_FILENAME));
    candidates.push(
      path.join(homedir, USER_CONFIG_DIR_NAME, USER_CONFIG_FILENAME),
      this.getPlatformConfigPath(env, platform, homedir),
      path.join(homedir, LEGACY_CONFIG_DIR_NAME, USER_CONFIG_FILENAME),
    );
    const seen = new Set<string>();
    return candidates.filter(c => {
      const norm = path.normalize(c);
      if (seen.has(norm)) return false;
      seen.add(norm);
      return true;
    });
  }

  locate(
    env: NodeJS.ProcessEnv = process.env,
    checkIsFile: (filePath: string) => boolean = isFile,
    platform: NodeJS.Platform = process.platform,
    homedir = os.homedir(),
  ): string | undefined {
    const disabled = env[NO_CONFIG_DISCOVERY_ENV];
    if (disabled && parseEnvBoolean(disabled) !== false) return undefined;
    return this.getSearchPaths(env, platform, homedir).find(p =>
      checkIsFile(p),
    );
  }
}

export const defaultConfigLocator = new ConfigLocator();
