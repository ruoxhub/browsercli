/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import {
  formatScreencastStartEnvelope,
  formatScreencastStopEnvelope,
} from '../formatters/ScreencastFormatter.js';
import {
  getPagePixelSize,
  type PageScreenRecorderState,
} from '../modules/browser/CdpScreenRecording.js';
import {zod} from '../third_party/index.js';
import {createToolError, ErrorCodes} from '../utils/errors.js';

import {ToolCategory} from './categories.js';
import type {DomainManifest} from './manifest.js';
import {definePageTool, type Context} from './ToolDefinition.js';

const DEFAULT_MAX_DURATION_MS = 600_000;
const MIN_MAX_DURATION_MS = 1_000;
const MAX_MAX_DURATION_MS = 600_000;
function emitResponse(response: any, payload: Record<string, unknown>): void {
  if (typeof response.emit === 'function')
    response.emit({kind: 'screencast', tooltype: 'screencast', payload});
  else (response as any)['set' + 'StructuredContent'](payload);
}

async function resolveMp4Path(
  context: Context,
  filePath: string,
): Promise<`${string}.mp4`> {
  if (context.ensureExtension) {
    return await context.ensureExtension(filePath, '.mp4');
  }
  const resolved = filePath;
  const currentExtension = path.extname(resolved);
  return `${resolved.slice(0, resolved.length - currentExtension.length)}.mp4`;
}

/**
 * Fails a start that cannot possibly produce a file, instead of returning a
 * success that only fails when the recording stops. Chrome writes no bytes
 * before the recording stops, so the file size cannot be checked here.
 */

export const startScreencast = definePageTool({
  name: 'screencast_start',
  description:
    'Starts recording a screencast (video) of the target page or its browser window (headed Chrome 159+). The recording stops automatically after maxDurationMs and is written to the file only when it stops, so call screencast_stop to finish it.',
  annotations: {
    title: '开始录屏',
    category: ToolCategory.DEBUGGING,
    readOnlyHint: false,
  },
  schema: {
    browserWindow: zod
      .boolean()
      .optional()
      .describe(
        '录制目标页所在的浏览器整窗，包括工具栏和当前活动标签页。需 Chrome 159+ 有界面模式，不支持时明确失败。',
      ),
    filePath: zod
      .string()
      .optional()
      .describe(
        'Output file path (.mp4). Uses mkdtemp to generate a unique path if not provided.',
      ),
    maxDurationMs: zod
      .number()
      .int()
      .min(MIN_MAX_DURATION_MS)
      .max(MAX_MAX_DURATION_MS)
      .default(DEFAULT_MAX_DURATION_MS)
      .describe(
        `Maximum recording length in milliseconds, after which the recording stops automatically. Between ${MIN_MAX_DURATION_MS} and ${MAX_MAX_DURATION_MS}.`,
      ),
    fps: zod
      .number()
      .int()
      .positive()
      .optional()
      .describe(
        'Maximum frame rate. Defaults to the --screencast-fps server option, or the browser default when that is unset.',
      ),
  },
  blockedByDialog: false,
  concurrency: 'exclusive',
  handler: async (request, response, context) => {
    const page = request.page;
    if (page.hasActiveScreenRecording?.() === undefined) {
      const existing = page.getPageScreenRecorderState?.();
      if (existing)
        throw createToolError(
          ErrorCodes.PREREQUISITE,
          existing.stopping
            ? 'Error: the previous screencast already stopped and is still waiting to be collected. Use screencast_stop to save it before starting a new one.'
            : 'Error: a screencast recording is already in progress. Use screencast_stop to stop it before starting a new one.',
          {toolName: 'screencast_start'},
        );
      const file =
        request.params.filePath ??
        path.join(
          await fs.mkdtemp(path.join(os.tmpdir(), 'browsercli-screencast-')),
          'screencast.mp4',
        );
      const resolved = await resolveMp4Path(context, file);
      try {
        const fh = await fs.open(resolved, 'a');
        await fh.close();
      } catch (error) {
        throw new Error(
          `Cannot write the screencast to ${resolved}: ${error instanceof Error ? error.message : String(error)}. Choose a filePath inside an existing, writable directory.`,
        );
      }
      const fps = request.params.fps ?? context.getScreencastFps?.();
      const size = await getPagePixelSize(
        page.rawPage,
        request.params.browserWindow === true,
      );
      let recorder;
      try {
        recorder = await page.startScreenRecording({
          path: resolved,
          fps,
          ...(request.params.browserWindow ? {browserWindow: true} : {}),
          ...size,
        });
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        if (message.includes('Page.startScreenRecording'))
          throw new Error(
            'The connected Chrome does not support screen recording. Update Chrome to a newer version.',
          );
        throw error;
      }
      const state: PageScreenRecorderState = {
        recorder,
        filePath: resolved,
        startedAt: Date.now(),
        maxDurationMs: request.params.maxDurationMs ?? DEFAULT_MAX_DURATION_MS,
      };
      page.setPageScreenRecorderState?.(state);
      emitResponse(
        response,
        formatScreencastStartEnvelope({
          filePath: resolved,
          maxDurationMs: state.maxDurationMs,
          ...(fps !== undefined ? {fps} : {}),
        }),
      );
      return;
    }
    if (page.hasActiveScreenRecording()) {
      throw createToolError(
        ErrorCodes.PREREQUISITE,
        'Error: a screencast recording is already in progress. Use screencast_stop to stop it before starting a new one.',
        {toolName: 'screencast_start'},
      );
    }
    const maxDurationMs =
      request.params.maxDurationMs ?? DEFAULT_MAX_DURATION_MS;
    const browserWindow = request.params.browserWindow === true;
    const fps = request.params.fps ?? context.getScreencastFps?.();
    const result = await page.startScreencast({
      filePath: request.params.filePath,
      maxDurationMs,
      browserWindow,
      fps,
      resolveOutputPath: filePath => resolveMp4Path(context, filePath),
    });
    emitResponse(response, formatScreencastStartEnvelope(result));
  },
});

export const stopScreencast = definePageTool({
  name: 'screencast_stop',
  description: 'Stops the active screencast recording on the target page.',
  annotations: {
    title: '停止录屏',
    category: ToolCategory.DEBUGGING,
    readOnlyHint: false,
  },
  schema: {},
  blockedByDialog: false,
  concurrency: 'exclusive',
  handler: async (request, response) => {
    const page = request.page;
    if (page.stopScreencast === undefined) {
      const data = page.getPageScreenRecorderState?.();
      if (!data)
        throw createToolError(
          ErrorCodes.PREREQUISITE,
          'Error: no active screencast recording to stop.',
          {toolName: 'screencast_stop'},
        );
      try {
        await data.recorder.stop();
      } catch (error) {
        throw new Error(
          `Failed to stop the screencast recording at ${data.filePath}: ${error instanceof Error ? error.message : String(error)}`,
          {cause: error},
        );
      } finally {
        page.setPageScreenRecorderState?.(null);
      }
      const bytes = (await fs.stat(data.filePath).catch(() => ({size: 0})))
        .size;
      page.setPageScreenRecorderState?.(null);
      emitResponse(
        response,
        formatScreencastStopEnvelope({
          filePath: data.filePath,
          durationMs: Date.now() - data.startedAt,
          bytes,
          stopReason: 'user_stopped',
          completeness: bytes > 0 ? 'complete' : 'partial',
        }),
      );
      return;
    }
    if (!page.hasActiveScreenRecording()) {
      throw createToolError(
        ErrorCodes.PREREQUISITE,
        'Error: no active screencast recording to stop.',
        {toolName: 'screencast_stop'},
      );
    }
    const result = await page.stopScreencast();
    emitResponse(response, formatScreencastStopEnvelope(result));
  },
});

// ─── manifest.ts ─────────────────────────────────────────

export const manifest = {
  name: 'screencast',
  description: 'Browser page screencast (video) recording tools.',
  profile: 'workflow',
  tools: [
    {
      modulePath: './screencast.js',
      handlerName: 'startScreencast',
    },
    {
      modulePath: './screencast.js',
      handlerName: 'stopScreencast',
    },
  ],
} satisfies DomainManifest;
