/**
 * @license
 * Copyright 2026 Browser-CLI
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  buildInspectPageCapture,
  computeWebSocketFrameByteSize,
  summarizeInspectPageCapture,
  type InspectPageCaptureInput,
  type InspectPageConsoleRecord,
  type InspectPageNetworkRecord,
  type InspectPageResource,
  type InspectPageScript,
  type InspectPageWorker,
  type InspectPageWebSocket,
} from '../modules/capture/inspectPage.js';
import {readBrowserStorage} from '../modules/debugger/RuntimeInspector.js';
import {zod} from '../third_party/index.js';
import {createToolError, ErrorCodes} from '../utils/errors.js';

import {ToolCategory} from './categories.js';
import type {DomainManifest} from './manifest.js';
import {definePageTool} from './ToolDefinition.js';

const SECTIONS = [
  'snapshot',
  'scripts',
  'resources',
  'console',
  'network',
  'websockets',
  'storage',
  'workers',
] as const;

const DEFAULT_OBSERVATION_MS = 500;

function sleep(ms: number): Promise<void> {
  return new Promise(resolve => setTimeout(resolve, ms));
}

function toStringRecord(
  values: Record<string, unknown> | undefined,
): Record<string, string> {
  const out: Record<string, string> = {};
  if (!values) return out;
  for (const [key, value] of Object.entries(values)) {
    out[key] = typeof value === 'string' ? value : JSON.stringify(value);
  }
  return out;
}

interface PageCollectionResult {
  scripts?: InspectPageScript[];
  resources?: InspectPageResource[];
  workers?: InspectPageWorker[];
  failed: string[];
}

async function collectPageData(
  rawPage: NonNullable<Parameters<typeof readBrowserStorage>[0]['page']>,
  includeScriptSources: boolean,
): Promise<PageCollectionResult> {
  try {
    const data = await rawPage.evaluate(
      async ({includeSource}: {includeSource: boolean}) => {
        const scripts = Array.from(document.scripts).map(script => ({
          src: script.src || null,
          inline: !script.src,
          type: script.type || null,
          id: script.id || null,
          textLength: (script.text || '').length,
          ...(includeSource && !script.src ? {source: script.text || ''} : {}),
        }));
        const resources = (
          performance.getEntriesByType(
            'resource',
          ) as PerformanceResourceTiming[]
        ).map(entry => ({
          name: entry.name,
          initiatorType: entry.initiatorType || null,
          durationMs: Math.round(entry.duration || 0),
          transferSize: entry.transferSize || 0,
        }));
        const workers: Array<{
          kind: string;
          scope?: string;
          scriptUrl?: string | null;
        }> = [];
        try {
          if (navigator.serviceWorker) {
            const registrations =
              await navigator.serviceWorker.getRegistrations();
            for (const registration of registrations) {
              const active =
                registration.active ||
                registration.installing ||
                registration.waiting;
              workers.push({
                kind: 'service-worker',
                scope: registration.scope,
                scriptUrl: active ? active.scriptURL : null,
              });
            }
          }
        } catch {
          // service worker 不可用时忽略
        }
        return {scripts, resources, workers};
      },
      {includeSource: includeScriptSources},
    );
    return {
      scripts: data.scripts as InspectPageScript[],
      resources: data.resources as InspectPageResource[],
      workers: data.workers as InspectPageWorker[],
      failed: [],
    };
  } catch (error) {
    return {
      failed: [
        `document: ${error instanceof Error ? error.message : String(error)}`,
      ],
    };
  }
}

export const inspectPageTool = definePageTool({
  name: 'inspect_page',
  description:
    '页面观察快照：一次性采集 DOM/可访问性树、脚本元数据（可选源码）、资源、console、网络元数据、WebSocket 帧大小、storage key 名+脱敏指纹（可选值）与 worker，并标注 completeness（complete/truncated/partial）。',
  annotations: {
    category: ToolCategory.REVERSE_ENGINEERING,
    readOnlyHint: true,
    requirements: {browser: 'connected', page: 'selected'},
  },
  schema: {
    detail: zod
      .enum(['summary', 'full'])
      .optional()
      .describe(
        '输出详细程度：summary 返回摘要，full 返回完整快照（默认 full）。',
      ),
    durationMs: zod
      .number()
      .int()
      .min(0)
      .max(60_000)
      .optional()
      .describe(
        `观察窗口毫秒数（默认 ${DEFAULT_OBSERVATION_MS}；0 表示立即采集）。`,
      ),
    sections: zod
      .array(zod.enum(SECTIONS))
      .optional()
      .describe('只采集指定分区，缺省采集全部分区。'),
    includeScriptSources: zod
      .boolean()
      .optional()
      .describe('是否包含内联脚本源码文本（默认 false）。'),
    includeStorageValues: zod
      .boolean()
      .optional()
      .describe('是否返回 storage 值（默认 false，仅返回 key 名与脱敏指纹）。'),
    maxConsole: zod.number().int().min(1).max(5000).optional(),
    maxNetwork: zod.number().int().min(1).max(5000).optional(),
    maxWebSockets: zod.number().int().min(1).max(500).optional(),
    maxWebSocketFrames: zod.number().int().min(1).max(2000).optional(),
    maxScripts: zod.number().int().min(1).max(5000).optional(),
    maxResources: zod.number().int().min(1).max(5000).optional(),
    maxStorageEntries: zod.number().int().min(1).max(5000).optional(),
  },
  handler: async (request, response) => {
    const page = request.page;
    const rawPage = page.rawPage;
    const wanted = new Set<string>(
      request.params.sections && request.params.sections.length > 0
        ? request.params.sections
        : SECTIONS,
    );
    const unavailable: string[] = [];

    const durationMs = request.params.durationMs ?? DEFAULT_OBSERVATION_MS;
    if (durationMs > 0) {
      await sleep(durationMs);
    }

    const input: InspectPageCaptureInput = {
      url: rawPage.url(),
      unavailable,
    };
    try {
      input.title = await rawPage.title();
    } catch {
      // 标题不可用时忽略
    }

    if (wanted.has('snapshot')) {
      try {
        const snapshot = await page.captureSnapshot({verbose: false});
        input.snapshot = {
          snapshotId: snapshot.snapshotId,
          formattedText: snapshot.formattedText,
          nodeCount: snapshot.nodeCount,
        };
      } catch (error) {
        unavailable.push(
          `snapshot: ${error instanceof Error ? error.message : String(error)}`,
        );
      }
    }

    if (wanted.has('console')) {
      try {
        await page.ensureConsoleEnabled();
        const messages = page.getConsoleData(false);
        const records: InspectPageConsoleRecord[] = messages.map(message => {
          if (message instanceof Error) {
            return {type: 'error', text: message.message};
          }
          const location =
            typeof message.location === 'function' ? message.location() : null;
          return {
            type: message.type(),
            text: message.text(),
            ...(location?.url ? {url: location.url} : {}),
            ...(typeof location?.lineNumber === 'number'
              ? {lineNumber: location.lineNumber}
              : {}),
          };
        });
        input.console = records;
      } catch (error) {
        unavailable.push(
          `console: ${error instanceof Error ? error.message : String(error)}`,
        );
      }
    }

    if (wanted.has('network')) {
      try {
        const requests = page.getNetworkRequests(false);
        const records: InspectPageNetworkRecord[] = [];
        for (const req of requests) {
          let status: number | undefined;
          try {
            const resp = await req.response();
            status = resp ? resp.status() : undefined;
          } catch {
            // status 不可用时忽略
          }
          const failure = req.failure();
          records.push({
            url: req.url(),
            method: req.method(),
            ...(req.resourceType() ? {resourceType: req.resourceType()} : {}),
            ...(status !== undefined ? {status} : {}),
            ...(failure?.errorText ? {failure: failure.errorText} : {}),
          });
        }
        input.network = records;
      } catch (error) {
        unavailable.push(
          `network: ${error instanceof Error ? error.message : String(error)}`,
        );
      }
    }

    if (wanted.has('websockets')) {
      try {
        const connections = page.getWebSocketConnections(false);
        const sockets: InspectPageWebSocket[] = connections.map(item => ({
          url: item.connection.url,
          frames: item.frames.map(frame => ({
            direction: frame.direction,
            size: computeWebSocketFrameByteSize(
              frame.payloadData,
              frame.opcode,
            ),
            timestamp: frame.timestamp,
          })),
        }));
        input.websockets = sockets;
      } catch (error) {
        unavailable.push(
          `websockets: ${error instanceof Error ? error.message : String(error)}`,
        );
      }
    }

    if (
      wanted.has('scripts') ||
      wanted.has('resources') ||
      wanted.has('workers')
    ) {
      const collected = await collectPageData(
        rawPage,
        request.params.includeScriptSources ?? false,
      );
      if (collected.failed.length > 0) {
        const reason = collected.failed.join('; ');
        if (wanted.has('scripts')) unavailable.push(`scripts: ${reason}`);
        if (wanted.has('resources')) unavailable.push(`resources: ${reason}`);
        if (wanted.has('workers')) unavailable.push(`workers: ${reason}`);
      }
      if (wanted.has('scripts') && collected.scripts) {
        input.scripts = collected.scripts;
      }
      if (wanted.has('resources') && collected.resources) {
        input.resources = collected.resources;
      }
      if (wanted.has('workers') && collected.workers) {
        input.workers = collected.workers;
      }
    }

    if (wanted.has('storage')) {
      try {
        const frame = page.getSelectedFrameOrNull();
        const storageResult = frame
          ? await readBrowserStorage({
              page: rawPage,
              getFrame: () => frame,
              type: 'all',
            })
          : await readBrowserStorage({page: rawPage, type: 'cookies'});
        if (!frame) {
          unavailable.push(
            'storage.localStorage: 无可用 Frame，无法读取 localStorage',
          );
          unavailable.push(
            'storage.sessionStorage: 无可用 Frame，无法读取 sessionStorage',
          );
        }
        input.storage = {
          ...(storageResult.storage.cookies
            ? {
                cookies: toStringRecord(
                  storageResult.storage.cookies as Record<string, unknown>,
                ),
              }
            : {}),
          ...(storageResult.storage.localStorage
            ? {
                local: toStringRecord(
                  storageResult.storage.localStorage as Record<string, unknown>,
                ),
              }
            : {}),
          ...(storageResult.storage.sessionStorage
            ? {
                session: toStringRecord(
                  storageResult.storage.sessionStorage as Record<
                    string,
                    unknown
                  >,
                ),
              }
            : {}),
        };
      } catch (error) {
        unavailable.push(
          `storage: ${error instanceof Error ? error.message : String(error)}`,
        );
      }
    }

    let capture;
    try {
      capture = buildInspectPageCapture(input, {
        observationMs: durationMs,
        includeScriptSources: request.params.includeScriptSources ?? false,
        includeStorageValues: request.params.includeStorageValues ?? false,
        ...(request.params.maxConsole !== undefined
          ? {maxConsole: request.params.maxConsole}
          : {}),
        ...(request.params.maxNetwork !== undefined
          ? {maxNetwork: request.params.maxNetwork}
          : {}),
        ...(request.params.maxWebSockets !== undefined
          ? {maxWebSockets: request.params.maxWebSockets}
          : {}),
        ...(request.params.maxWebSocketFrames !== undefined
          ? {maxWebSocketFrames: request.params.maxWebSocketFrames}
          : {}),
        ...(request.params.maxScripts !== undefined
          ? {maxScripts: request.params.maxScripts}
          : {}),
        ...(request.params.maxResources !== undefined
          ? {maxResources: request.params.maxResources}
          : {}),
        ...(request.params.maxStorageEntries !== undefined
          ? {maxStorageEntries: request.params.maxStorageEntries}
          : {}),
      });
    } catch (error) {
      throw createToolError(
        ErrorCodes.RUNTIME,
        `页面快照构建失败: ${error instanceof Error ? error.message : String(error)}`,
        {toolName: 'inspect_page'},
      );
    }

    const detail = request.params.detail ?? 'full';
    const data =
      detail === 'summary' ? summarizeInspectPageCapture(capture) : capture;
    response.setStructuredContent({
      success: true,
      message: `页面快照完成（${capture.completeness}）：${capture.summary.scripts} 个脚本，${capture.summary.network} 条网络请求，${capture.summary.console} 条 console 消息`,
      tooltype: 'inspect_page',
      data,
    });
  },
});

export const manifest = {
  name: 'page_capture',
  description: 'Page observation snapshot tools.',
  profile: 'workflow',
  tools: [
    {
      modulePath: './page_capture.js',
      handlerName: 'inspectPageTool',
    },
  ],
} satisfies DomainManifest;
