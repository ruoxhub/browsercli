/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

export {
  launch,
  BrowserManager,
  isPatchrightDetachedFrameError,
  isPatchrightSessionClosedError,
} from './browser.js';
export type {BrowserManagerConfig, Channel} from './browser.js';

export {HARMFUL_ARGS, DEFAULT_ARGS, STEALTH_ARGS} from './stealth-args.js';

export {mapCDPError, isCDPSessionGone, wrapCDPCall} from './CDPErrorMapper.js';

export {BrowserTargetInspector} from './BrowserTargetInspector.js';
export type {
  BrowserTargetInspectorOptions,
  DumpTargetScriptsResult,
  ScriptFailure,
  TargetSummary,
} from './BrowserTargetInspector.js';

export {resolveBrowserEndpoint, checkPort} from './browser-discovery.js';
export type {
  BrowserEndpointInput,
  BrowserEndpointDeps,
  BrowserEndpointTarget,
  BrowserVersionInfo,
} from './browser-discovery.js';
