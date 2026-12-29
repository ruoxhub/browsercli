/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

export type {Options as YargsOptions} from 'yargs';
export {default as yargs} from 'yargs';
export {hideBin} from 'yargs/helpers';
export {z as zod} from 'zod';
export {getToonEncode, type ToonEncode} from './toon.js';

export type {
  Browser,
  BrowserContext,
  Page,
  Frame,
  Locator,
  CDPSession,
  JSHandle,
  ElementHandle,
  ConsoleMessage,
  Dialog,
  Route,
  Request as HTTPRequest,
  Response as HTTPResponse,
} from 'patchright';

export type ResourceType =
  | 'document'
  | 'stylesheet'
  | 'image'
  | 'media'
  | 'font'
  | 'script'
  | 'text-track'
  | 'xhr'
  | 'fetch'
  | 'event-source'
  | 'websocket'
  | 'manifest'
  | 'signed-exchange'
  | 'ping'
  | 'csp-violation-report'
  | 'prefetch'
  | 'preflight'
  | 'other';

export type CDPCommand = string;
export interface CDPError {
  code: number;
  message: string;
}
export type CommandParams<_T extends CDPCommand> = Record<string, unknown>;
export type CommandResult<_T extends CDPCommand = CDPCommand> = Record<
  string,
  unknown
>;
export interface CDPConnectionObserver {
  onEvent: (event: {
    method: CDPCommand;
    sessionId?: string;
    params: Record<string, unknown>;
  }) => void;
  onDisconnect?: () => void;
}
export interface CDPConnection {
  observe: (observer: CDPConnectionObserver) => void;
  unobserve: (observer: CDPConnectionObserver) => void;
  send: <T extends CDPCommand>(
    method: T,
    params: CommandParams<T>,
    sessionId: string | undefined,
  ) => Promise<{result: CommandResult<T>} | {error: CDPError}>;
}

export interface AggregatedIssue {
  code: () => string;
  title: () => string;
  description: () => string | null;
  getDescription?: () => string | null;
  primaryKey: () => string;
  getAggregatedIssuesCount?: () => number;
}

export type Issue = unknown;
