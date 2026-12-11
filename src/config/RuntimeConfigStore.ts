/**
 * @license
 * Copyright 2026 Browser-CLI
 * SPDX-License-Identifier: Apache-2.0
 */

import {loadUserConfigFile} from './ConfigParser.js';
import {type GlobalConfig, validateGlobalConfig} from './schema.js';
import {mergeConfigLayers, type ServerConfig} from './ServerConfig.js';

export class RuntimeConfigStore {
  private config: GlobalConfig;
  private serverConfig?: ServerConfig;

  constructor(seed: GlobalConfig = loadUserConfigFile()) { this.config = validateGlobalConfig(seed); }
  get(): Readonly<GlobalConfig> { return this.config; }
  getServerConfig(): ServerConfig | undefined { return this.serverConfig; }
  setServerConfig(serverConfig: ServerConfig): void {
    this.serverConfig = serverConfig;
    this.config = validateGlobalConfig(serverConfig.resolved);
  }
  preview(partial: Partial<GlobalConfig>): GlobalConfig {
    return validateGlobalConfig(mergeConfigLayers(this.config, partial));
  }
  update(partial: Partial<GlobalConfig>): GlobalConfig { return (this.config = this.preview(partial)); }
  commit(config: GlobalConfig): void { this.config = validateGlobalConfig(config); }
  reset(seed?: GlobalConfig): void {
    this.serverConfig = undefined;
    this.config = validateGlobalConfig(seed ?? loadUserConfigFile());
  }
}

let store: RuntimeConfigStore | undefined;
export const getRuntimeConfigStore = (): RuntimeConfigStore => (store ??= new RuntimeConfigStore());
export const resetRuntimeConfigStore = (seed?: GlobalConfig): void => { store = new RuntimeConfigStore(seed); };
