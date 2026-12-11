/**
 * @license
 * Copyright 2026 Browser-CLI
 * SPDX-License-Identifier: Apache-2.0
 */

export interface WorkerStartOptions {
  browserUrl?: string;
  wsEndpoint?: string;
  headless?: boolean;
  executablePath?: string;
  traceOutput?: 'errors' | 'all';
  cloak?: boolean;
  jsStealth?: boolean;
  fullStealthArgs?: boolean;
}
