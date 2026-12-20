/**
 * @license
 * Copyright 2026 Browser-CLI
 * SPDX-License-Identifier: Apache-2.0
 */
export type ExecutionContextWorld = 'page' | 'content-script' | 'unknown';

export interface RawExecutionContextDescription {
  id: number;
  origin?: string;
  name?: string;
  auxData?: {frameId?: string; type?: string; isDefault?: boolean};
}

export interface ExecutionContextInfo {
  id: number;
  frameId?: string;
  origin: string;
  name: string;
  world: ExecutionContextWorld;
  extensionId?: string;
}

export interface MonitorRecord {
  target: EventTarget;
  listeners: Record<string, EventListener>;
}
export interface MonitorWindow extends Window {
  __mcp_monitors__?: Record<string, MonitorRecord>;
}
export type SelectableExecutionContextWorld = Exclude<
  ExecutionContextWorld,
  'unknown'
>;
export interface SelectExecutionContextParams {
  context?: SelectableExecutionContextWorld;
  frameId?: string;
  extensionId?: string;
  fallbackToFirst?: boolean;
}

const EXTENSION_PREFIX = 'chrome-extension://';

export function extractExtensionId(value?: string): string | undefined {
  if (!value?.startsWith(EXTENSION_PREFIX)) return undefined;
  const rest = value.slice(EXTENSION_PREFIX.length);
  const slash = rest.indexOf('/');
  return slash === -1 ? rest || undefined : rest.slice(0, slash);
}

export function classifyExecutionContextWorld(
  context: RawExecutionContextDescription,
): ExecutionContextWorld {
  if (context.auxData?.isDefault || context.auxData?.type === 'default')
    return 'page';
  if (
    extractExtensionId(context.origin) ||
    context.auxData?.type === 'isolated'
  )
    return 'content-script';
  return 'unknown';
}

export function createExecutionContextInfo(
  context: RawExecutionContextDescription,
): ExecutionContextInfo {
  return {
    id: context.id,
    frameId: context.auxData?.frameId,
    origin: context.origin ?? '',
    name: context.name ?? '',
    world: classifyExecutionContextWorld(context),
    extensionId:
      extractExtensionId(context.origin) ?? extractExtensionId(context.name),
  };
}

export function selectExecutionContext(
  contexts: ExecutionContextInfo[],
  params: SelectExecutionContextParams = {},
): ExecutionContextInfo | null {
  let candidates = contexts.filter(c => c.world === (params.context ?? 'page'));
  if (params.extensionId)
    candidates = candidates.filter(c => c.extensionId === params.extensionId);
  if (params.frameId)
    candidates = candidates.filter(c => c.frameId === params.frameId);
  if (candidates.length === 1) return candidates[0] ?? null;
  return candidates.length > 1 && params.fallbackToFirst
    ? (candidates[0] ?? null)
    : null;
}
