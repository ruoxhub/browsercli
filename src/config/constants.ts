/**
 * @license
 * Copyright 2026 Browser-CLI
 * SPDX-License-Identifier: Apache-2.0
 */

export const RUNTIME_DIR_NAME = 'browsercli';
export const USER_CONFIG_DIR_NAME = '.browsercli';
export const LEGACY_CONFIG_DIR_NAME = '.proxycli';
export const USER_CONFIG_FILENAME = 'config.json';
export const PLUGIN_CONFIG_FILENAME = 'browsercli.config.json';

export const CHANNELS = [
  'stable',
  'beta',
  'dev',
  'canary',
  'chrome',
  'chrome-beta',
  'chrome-dev',
  'chrome-canary',
  'chromium',
  'bidi-chromium',
  'bidi-chrome',
  'bidi-chrome-beta',
  'bidi-chrome-dev',
  'bidi-chrome-canary',
  'firefox',
  'moz-firefox',
] as const;

export type ChannelInput = (typeof CHANNELS)[number];
