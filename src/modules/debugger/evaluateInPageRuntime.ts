/**
 * @license
 * Copyright 2026 Browser-CLI
 * SPDX-License-Identifier: Apache-2.0
 */
import type {CDPSession, Frame, Page} from '../../third_party/index.js';
import {createToolError, ErrorCodes} from '../../utils/errors.js';
import {withTimeout} from '../../utils/withTimeout.js';

import {selectExecutionContext} from './ExecutionContext.js';

interface RuntimeEvaluateResult<T> {
  exceptionDetails?: {text?: string; exception?: {description?: string}};
  result: {value?: T};
}
interface FrameTreeNode {
  frame?: {id?: string; url?: string; name?: string};
  childFrames?: FrameTreeNode[];
}
export interface CdpEvaluateOptions {
  contextId?: number;
  timeoutMs?: number;
  timeoutMessage?: string;
  signal?: AbortSignal;
  awaitPromise?: boolean;
  returnByValue?: boolean;
}
export interface PageRuntimeEvalOptions {
  timeoutMs?: number;
  signal?: AbortSignal;
  client?: CDPSession;
}

function framePath(
  frame: Frame,
): Array<{url: string; name: string; index: number}> {
  const result: Array<{url: string; name: string; index: number}> = [];
  let current: Frame | null = frame;
  while (current) {
    const parent = current.parentFrame();
    result.unshift({
      url: current.url(),
      name: current.name(),
      index: parent ? parent.childFrames().indexOf(current) : 0,
    });
    current = parent;
  }
  return result;
}
function treePath(root: FrameTreeNode, target: Frame): string | undefined {
  const expectedPath = framePath(target);
  const walk = (node: FrameTreeNode, depth: number): string | undefined => {
    if (!node.frame) return undefined;
    const expected = expectedPath[depth];
    if (
      !expected ||
      node.frame.url !== expected.url ||
      (node.frame.name ?? '') !== expected.name
    )
      return undefined;
    if (depth === expectedPath.length - 1) return node.frame.id;
    const childIndex = expectedPath[depth + 1]?.index;
    const child =
      childIndex === undefined ? undefined : node.childFrames?.[childIndex];
    return child ? walk(child, depth + 1) : undefined;
  };
  return walk(root, 0);
}

export async function resolveFrameId(
  frame: Frame | null,
  client?: CDPSession,
): Promise<string | undefined> {
  if (!frame) return undefined;
  let page: Page;
  try {
    page = frame.page() as Page;
  } catch {
    return undefined;
  }
  const ownClient = !client;
  const activeClient = client ?? (await page.context().newCDPSession(page));
  try {
    const response = (await activeClient.send('Page.getFrameTree')) as {
      frameTree?: FrameTreeNode;
    };
    const root = response.frameTree;
    if (!root) return undefined;
    if (typeof page.mainFrame === 'function' && frame === page.mainFrame())
      return root.frame?.id;
    const byPath =
      typeof frame.parentFrame === 'function' &&
      typeof frame.childFrames === 'function'
        ? treePath(root, frame)
        : undefined;
    if (byPath) return byPath;
    const all: FrameTreeNode[] = [];
    const collect = (node: FrameTreeNode): void => {
      all.push(node);
      for (const child of node.childFrames ?? []) collect(child);
    };
    collect(root);
    const frameUrl = typeof frame.url === 'function' ? frame.url() : undefined;
    const frameName = typeof frame.name === 'function' ? frame.name() : '';
    const index = page.frames().indexOf(frame);
    const fallback = all[index]?.frame;
    return fallback?.url === frameUrl && (fallback.name ?? '') === frameName
      ? fallback.id
      : undefined;
  } catch {
    return undefined;
  } finally {
    if (ownClient) await activeClient.detach().catch(() => undefined);
  }
}

export async function evaluateInCdpContext<T>(
  client: CDPSession,
  expression: string,
  options: CdpEvaluateOptions = {},
): Promise<T> {
  const timeoutMs = options.timeoutMs ?? 10_000;
  options.signal?.throwIfAborted();
  const result = await withTimeout(
    client.send('Runtime.evaluate', {
      expression,
      ...(options.contextId === undefined
        ? {}
        : {contextId: options.contextId}),
      awaitPromise: options.awaitPromise ?? true,
      returnByValue: options.returnByValue ?? true,
    }) as Promise<RuntimeEvaluateResult<T>>,
    timeoutMs,
    options.timeoutMessage ?? 'Runtime.evaluate timed out',
    options.signal,
  );
  if (result.exceptionDetails)
    throw createToolError(
      ErrorCodes.RUNTIME,
      result.exceptionDetails.exception?.description ??
        result.exceptionDetails.text ??
        'Runtime.evaluate failed',
    );
  return result.result.value as T;
}

export async function evaluateInPageRuntime<T>(
  frame: Frame,
  expression: string,
  options: number | PageRuntimeEvalOptions = {},
): Promise<T> {
  const normalized: PageRuntimeEvalOptions =
    typeof options === 'number' ? {timeoutMs: options} : options;
  const frameWithPage = frame as Frame & {page?: () => Page};
  if (typeof frameWithPage.page !== 'function')
    return (await frame.evaluate(expression)) as T;
  const page = frameWithPage.page();
  const client =
    normalized.client ?? (await page.context().newCDPSession(page));
  const ownClient = !normalized.client;
  const contexts: Array<{
    id: number;
    auxData?: {isDefault?: boolean; type?: string; frameId?: string};
  }> = [];
  const onCreated = (event: {context: (typeof contexts)[number]}) =>
    contexts.push(event.context);
  client.on('Runtime.executionContextCreated', onCreated);
  try {
    await client.send('Runtime.enable');
    const frameId = await resolveFrameId(frame, client);
    const pageContexts = contexts.map(context => ({
      id: context.id,
      frameId: context.auxData?.frameId,
      origin: '',
      name: '',
      world:
        context.auxData?.isDefault && context.auxData.type !== 'isolated'
          ? ('page' as const)
          : ('unknown' as const),
    }));
    const selected = selectExecutionContext(pageContexts, {
      context: 'page',
      frameId,
    });
    if (frameId && !selected)
      throw createToolError(
        ErrorCodes.RUNTIME,
        '未找到目标 frame 的主 world 执行上下文',
      );
    if (
      !frameId &&
      pageContexts.filter(context => context.world === 'page').length > 1
    )
      throw createToolError(
        ErrorCodes.RUNTIME,
        '无法唯一确定主 world 执行上下文',
      );
    return await evaluateInCdpContext<T>(client, expression, {
      contextId: selected?.id,
      timeoutMs: normalized.timeoutMs,
      signal: normalized.signal,
    });
  } finally {
    client.off('Runtime.executionContextCreated', onCreated);
    if (ownClient) {
      await client.send('Runtime.disable').catch(() => undefined);
      await client.detach().catch(() => undefined);
    }
  }
}
