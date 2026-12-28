/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

export type Channel =
  | 'stable'
  | 'beta'
  | 'dev'
  | 'canary'
  | 'chromium'
  | 'bidi-chromium'
  | 'bidi-chrome'
  | 'bidi-chrome-beta'
  | 'bidi-chrome-dev'
  | 'bidi-chrome-canary'
  | 'firefox'
  | 'moz-firefox';

export type BrowserConnectionMode =
  | 'attach'
  | 'ws-endpoint'
  | 'launch'
  | 'disconnected';

export interface BrowserConnectionStatus {
  connected: boolean;
  mode: BrowserConnectionMode;
  pages: number;
}

export interface BrowserManagerConfig {
  autoConnect?: boolean;
  headless?: boolean;
  executablePath?: string;
  channel?: Channel;
  isolated?: boolean;
  browserURL?: string;
  wsEndpoint?: string;
  remoteDebuggingUrl?: string;
  remoteDebuggingPort?: number;
  wsHeaders?: Record<string, string>;
  useStealthScripts?: boolean;
  cloak?: boolean;
  jsStealth?: boolean;
  fullStealthArgs?: boolean;
  minimalStealth?: boolean;
  acceptInsecureCerts?: boolean;
  userDataDir?: string;
  viewport?: {width: number; height: number};
  args?: string[];
  devtools?: boolean;
  proxyServer?: string;
  chromeArg?: string[];
  ignoreDefaultChromeArg?: string[];
  autoLaunch?: boolean;
  browserPath?: string;
  waitForBrowserTimeoutMs?: number;
  waitForBrowserPollMs?: number;
  timeout?: number;
  maxCollectedUrls?: number;
  maxFilesPerCollect?: number;
  maxTotalContentSize?: number;
  maxSingleFileSize?: number;
  userAgent?: string;
}
