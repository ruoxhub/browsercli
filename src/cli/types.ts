/**
 * @license
 * Copyright 2026 Browser-CLI
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * CLI 层共享类型：daemon 会话上下文与 daemon 协议数据形状。
 * 协议方法集与 worker 侧 src/ipc/daemonSessionHost.ts 配对。
 */

import type {BrowserConnectPatch} from '../config/SessionConfig.js';
import type {
  BrowserConnectionMode,
  BrowserConnectionStatus,
} from '../types/browser.js';

export type {BrowserConnectionMode, BrowserConnectionStatus};

export interface BrowserConnectOptions extends BrowserConnectPatch {
  force?: boolean;
}
