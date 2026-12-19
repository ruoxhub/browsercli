/**
 * @license
 * Copyright 2026 Browser-CLI
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * browser 连接/断开 IPC 请求体的薄适配器，核心校验与覆盖策略委托给 `SessionConfig`。
 */

import {
  normalizeBrowserConnectPatch,
  SessionConfig,
  SessionConfigError,
} from '../config/SessionConfig.js';
import type {BrowserConfig} from '../config/schema.js';
import type {BrowserManagerConfig} from '../modules/browser/index.js';

export const BrowserConfigRequestError = SessionConfigError;

export function parseBrowserConnectBody(body: unknown): BrowserConfig {
  return normalizeBrowserConnectPatch(body);
}

export function parseBrowserDisconnectBody(
  body: Record<string, unknown>,
): boolean {
  const keys = Object.keys(body);
  if (keys.some(key => key !== 'force')) {
    throw new SessionConfigError(
      'VALIDATION',
      'request body only supports force',
    );
  }
  if (body.force !== undefined && typeof body.force !== 'boolean') {
    throw new SessionConfigError('VALIDATION', 'force must be a boolean');
  }
  return body.force === true;
}

export function effectiveBrowserConfig(
  sessionConfig: SessionConfig,
): BrowserManagerConfig {
  return sessionConfig.toBrowserManagerConfig();
}

export function candidateBrowserConfig(
  sessionConfig: SessionConfig,
  patch: BrowserConfig,
): {
  commit: () => void;
  config: BrowserManagerConfig;
} {
  return sessionConfig.previewBrowserPatch(patch);
}
