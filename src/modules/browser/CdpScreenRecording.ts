/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import {spawn} from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import type {CDPSession, Page} from 'patchright';

import {validateOutputPath} from '../../utils/fsSafe.js';
import {logger} from '../../utils/logger.js';

export type ScreencastStopReason =
  | 'user_stopped'
  | 'duration_limit'
  | 'page_disposed'
  | 'connection_lost';
export type PageDisposeReason = 'page_disposed' | 'connection_lost';
export interface ScreencastStartResult {
  filePath: string;
  maxDurationMs: number;
  browserWindow?: boolean;
  fps?: number;
}
export interface ScreencastResult {
  filePath: string;
  durationMs: number;
  bytes: number;
  stopReason: ScreencastStopReason;
  completeness: 'complete' | 'partial';
}
export interface StartPageScreencastOptions {
  filePath?: string;
  maxDurationMs?: number;
  fps?: number;
  browserWindow?: boolean;
  resolveOutputPath?: (filePath: string) => Promise<`${string}.mp4`>;
}

/**
 * Returns the size of the page viewport or browser window in device pixels.
 */
export async function getPagePixelSize(
  rawPage: Page,
  browserWindow: boolean,
): Promise<{maxWidth: number; maxHeight: number}> {
  const {width, height, dpr} = await rawPage.evaluate(
    wholeWindow => ({
      width: wholeWindow
        ? window.outerWidth || window.innerWidth
        : window.innerWidth,
      height: wholeWindow
        ? window.outerHeight || window.innerHeight
        : window.innerHeight,
      dpr: wholeWindow
        ? Math.max(1, window.devicePixelRatio)
        : window.devicePixelRatio,
    }),
    browserWindow,
  );
  return {
    maxWidth: Math.max(1, Math.round(width * dpr)),
    maxHeight: Math.max(1, Math.round(height * dpr)),
  };
}

export interface StartScreenRecordingOptions {
  path: string;
  fps?: number;
  maxWidth?: number;
  maxHeight?: number;
  audio?: boolean;
  browserWindow?: boolean;
  /** ffmpeg binary used by the `Page.startScreencast` fallback. */
  ffmpegPath?: string;
}

export interface ScreenRecordingHandle {
  stop(): Promise<void>;
}

export interface PageScreenRecorderState {
  recorder: ScreenRecordingHandle;
  filePath: string;
  startedAt: number;
  maxDurationMs: number;
  timer?: ReturnType<typeof setTimeout>;
  /**
   * Shared stop promise so a timer-triggered stop and a concurrent
   * `screencast_stop` call settle on the same result without double-stopping.
   */
  stopping?: Promise<ScreencastResult>;
}

interface RawCdpClient {
  send(method: string, params?: Record<string, unknown>): Promise<unknown>;
  detach(): Promise<void>;
  on?(event: string, listener: (payload: unknown) => void): void;
  off?(event: string, listener: (payload: unknown) => void): void;
}

interface StartScreenRecordingResult {
  stream?: string;
}

interface IoReadResult {
  data?: string;
  base64Encoded?: boolean;
  eof?: boolean;
}

interface ScreencastFramePayload {
  data?: string;
  sessionId?: number;
}

/** Default frame rate used by the screencast fallback when none is requested. */
const FALLBACK_DEFAULT_FPS = 25;
const FALLBACK_JPEG_QUALITY = 80;
/** How long `stop()` waits for a killed ffmpeg to exit before giving up. */
const ABORT_WAIT_MS = 2_000;
/** Tail of ffmpeg stderr kept for error reporting. */
const STDERR_TAIL_LIMIT = 4_000;

/**
 * Turns a stream of JPEG frames into the MP4 at `outputPath`.
 * Separated from the CDP session so tests can inject a fake encoder.
 */
export interface ScreencastEncoder {
  writeFrame(jpeg: Buffer): void;
  /** Flushes the frames and resolves once the MP4 is complete on disk. */
  finish(): Promise<void>;
  /** Drops the encoder without producing a usable MP4. */
  abort(): Promise<void>;
}

export interface FfmpegEncoderOptions {
  ffmpegPath: string;
  outputPath: string;
  fps: number;
}

export interface StartScreenRecordingDeps {
  createEncoder?: (options: FfmpegEncoderOptions) => Promise<ScreencastEncoder>;
}

export interface PageScreenRecorderDeps extends StartScreenRecordingDeps {
  startRecording?: (
    page: Page,
    options: StartScreenRecordingOptions,
  ) => Promise<ScreenRecordingHandle>;
  getPixelSize?: (
    page: Page,
    browserWindow: boolean,
  ) => Promise<{maxWidth: number; maxHeight: number}>;
  now?: () => number;
}

/** Owns the complete lifecycle of one page recording. */
export class PageScreenRecorder {
  #recording: PageScreenRecorderState | null = null;
  #disposed = false;
  #disposeRequested: PageDisposeReason | null = null;
  readonly #page: Page;
  readonly #deps: PageScreenRecorderDeps;

  constructor(page: Page, deps: PageScreenRecorderDeps = {}) {
    this.#page = page;
    this.#deps = deps;
  }

  isActive(): boolean {
    return this.#recording !== null && this.#recording.stopping === undefined;
  }

  async start(
    options: StartPageScreencastOptions = {},
  ): Promise<ScreencastStartResult> {
    if (this.#recording) {
      throw new Error(
        this.#recording.stopping
          ? 'recording is stopping'
          : 'recording is active',
      );
    }
    const requested = options.filePath;
    const rawPath =
      requested ??
      path.join(
        await fs.mkdtemp(path.join(os.tmpdir(), 'browsercli-screencast-')),
        'screencast.mp4',
      );
    const resolvedPath = options.resolveOutputPath
      ? await options.resolveOutputPath(rawPath)
      : (validateOutputPath(rawPath) as `${string}.mp4`);
    let handle: ScreenRecordingHandle;
    try {
      const fh = await fs.open(resolvedPath, 'a');
      await fh.close();
      const size = this.#deps.getPixelSize
        ? await this.#deps.getPixelSize(
            this.#page,
            options.browserWindow === true,
          )
        : await getPagePixelSize(this.#page, options.browserWindow === true);
      handle = this.#deps.startRecording
        ? await this.#deps.startRecording(this.#page, {
            path: resolvedPath,
            fps: options.fps,
            browserWindow: options.browserWindow,
            ...size,
          })
        : await startCdpScreenRecording(
            this.#page,
            {
              path: resolvedPath,
              fps: options.fps,
              browserWindow: options.browserWindow,
              ...size,
            },
            this.#deps,
          );
    } catch (error) {
      if (requested === undefined)
        await fs
          .rm(path.dirname(resolvedPath), {recursive: true, force: true})
          .catch(() => undefined);
      throw error;
    }
    const maxDurationMs = options.maxDurationMs ?? 600_000;
    const data: PageScreenRecorderState = {
      recorder: handle,
      filePath: resolvedPath,
      startedAt: (this.#deps.now ?? Date.now)(),
      maxDurationMs,
    };
    this.#recording = data;
    data.timer = setTimeout(
      () =>
        void this.stop('duration_limit').catch(error =>
          logger.debug('Failed to stop screencast', error),
        ),
      maxDurationMs,
    );
    data.timer.unref?.();
    if (this.#disposed || this.#disposeRequested)
      void this.dispose(this.#disposeRequested ?? 'page_disposed');
    return {
      filePath: resolvedPath,
      maxDurationMs,
      ...(options.browserWindow ? {browserWindow: true} : {}),
      ...(options.fps !== undefined ? {fps: options.fps} : {}),
    };
  }

  async stop(
    reason: ScreencastStopReason = 'user_stopped',
  ): Promise<ScreencastResult> {
    const data = this.#recording;
    if (!data) throw new Error('no active recording');
    data.stopping ??= this.#stop(data, reason);
    return await data.stopping;
  }

  async dispose(
    reason: PageDisposeReason = 'page_disposed',
  ): Promise<ScreencastResult | null> {
    this.#disposed = true;
    this.#disposeRequested = reason;
    if (!this.#recording) return null;
    try {
      return await this.stop(reason);
    } catch (error) {
      logger.debug('Failed to dispose screencast', error);
      return null;
    }
  }

  async #stop(
    data: PageScreenRecorderState,
    reason: ScreencastStopReason,
  ): Promise<ScreencastResult> {
    if (data.timer !== undefined) clearTimeout(data.timer);
    const durationMs = Math.max(
      0,
      (this.#deps.now ?? Date.now)() - data.startedAt,
    );
    try {
      await data.recorder.stop();
    } catch (error) {
      throw new Error(
        `Failed to stop the screencast recording at ${data.filePath}: ${error instanceof Error ? error.message : String(error)}`,
        {cause: error},
      );
    }
    let bytes = 0;
    try {
      bytes = (await fs.stat(data.filePath)).size;
    } catch (error) {
      logger.debug('Failed to stat the screencast file', error);
    }
    return {
      filePath: data.filePath,
      durationMs,
      bytes,
      stopReason: reason,
      completeness: bytes > 0 ? 'complete' : 'partial',
    };
  }
}

function resolveFfmpegPath(options: StartScreenRecordingOptions): string {
  const fromEnv = process.env.BROWSERCLI_FFMPEG_PATH?.trim();
  return options.ffmpegPath?.trim() || fromEnv || 'ffmpeg';
}

function ffmpegUnavailableError(ffmpegPath: string, cause: unknown): Error {
  const reason = cause instanceof Error ? cause.message : String(cause);
  return new Error(
    `Cannot record the screencast: ffmpeg is required to encode Page.startScreencast frames when Chrome lacks Page.startScreenRecording, but "${ffmpegPath}" could not be started (${reason}). Install ffmpeg (apt-get install ffmpeg / brew install ffmpeg) or point BROWSERCLI_FFMPEG_PATH at the ffmpeg binary, then retry screencast_start.`,
    {cause},
  );
}

export function buildFfmpegArgs(options: FfmpegEncoderOptions): string[] {
  const args = [
    '-hide_banner',
    '-loglevel',
    'error',
    '-y',
    // JPEG frames arrive on stdin, one base64-decoded image per frame.
    '-f',
    'image2pipe',
    '-c:v',
    'mjpeg',
    '-framerate',
    String(options.fps),
    '-i',
    'pipe:0',
    '-an',
    '-c:v',
    'libx264',
    '-preset',
    'ultrafast',
    '-pix_fmt',
    'yuv420p',
    // libx264 rejects odd dimensions, which some viewports produce.
    '-vf',
    'scale=trunc(iw/2)*2:trunc(ih/2)*2',
    '-movflags',
    '+faststart',
    options.outputPath,
  ];
  return args;
}

/**
 * Spawns ffmpeg reading JPEG frames from stdin and writing an MP4 to disk.
 */
export async function startFfmpegEncoder(
  options: FfmpegEncoderOptions,
): Promise<ScreencastEncoder> {
  const {ffmpegPath, outputPath} = options;
  const proc = spawn(ffmpegPath, buildFfmpegArgs(options), {
    stdio: ['pipe', 'ignore', 'pipe'],
  });

  let stderrTail = '';
  proc.stderr?.setEncoding('utf8');
  proc.stderr?.on('data', (chunk: string) => {
    stderrTail = (stderrTail + chunk).slice(-STDERR_TAIL_LIMIT);
  });
  // A broken pipe must never surface as an unhandled stream error.
  proc.stdin?.on('error', error => {
    logger.debug('ffmpeg stdin error:', error);
  });

  const exited = new Promise<{code: number | null; signal: string | null}>(
    resolve => {
      proc.once('close', (code, signal) => resolve({code, signal}));
    },
  );

  const spawned = new Promise<void>((resolve, reject) => {
    proc.once('spawn', () => resolve());
    proc.once('error', reject);
  });

  try {
    await spawned;
  } catch (error) {
    throw ffmpegUnavailableError(ffmpegPath, error);
  }
  // Late spawn errors (e.g. the binary disappears) must not crash the daemon.
  proc.on('error', error => {
    logger.debug('ffmpeg process error:', error);
  });

  return {
    writeFrame(jpeg: Buffer) {
      if (proc.stdin.destroyed || !proc.stdin.writable) {
        return;
      }
      proc.stdin.write(jpeg);
    },
    async finish() {
      proc.stdin.end();
      const {code, signal} = await exited;
      if (code !== 0) {
        const detail = stderrTail.trim() || 'no stderr output';
        throw new Error(
          `ffmpeg exited with ${code === null ? `signal ${signal}` : `code ${code}`} while encoding ${outputPath}: ${detail}`,
        );
      }
    },
    async abort() {
      proc.stdin.destroy();
      if (proc.exitCode === null && proc.signalCode === null) {
        proc.kill('SIGKILL');
      }
      await Promise.race([
        exited,
        new Promise<void>(resolve => {
          const timer = setTimeout(resolve, ABORT_WAIT_MS);
          timer.unref?.();
        }),
      ]);
    },
  };
}

/**
 * 基于 CDP `Page.startScreenRecording` / `Page.stopScreenRecording` 与 `IO.read`
 * 的页面原生 MP4 录屏会话（对齐 Puppeteer `CdpScreenRecording` 与 `chrome-devtools-mcp`）。
 */
export class CdpScreenRecording implements ScreenRecordingHandle {
  readonly #client: RawCdpClient;
  readonly #streamHandle: string | undefined;
  readonly #filePath: string;
  #stopPromise?: Promise<void>;

  constructor(
    client: CDPSession,
    streamHandle: string | undefined,
    filePath: string,
  ) {
    this.#client = client as unknown as RawCdpClient;
    this.#streamHandle = streamHandle;
    this.#filePath = filePath;
  }

  async stop(): Promise<void> {
    this.#stopPromise ??= this.#stopImpl();
    await this.#stopPromise;
  }

  async #stopImpl(): Promise<void> {
    let fileHandle: fs.FileHandle | undefined;
    try {
      if (!this.#streamHandle) {
        return;
      }

      await this.#client.send('Page.stopScreenRecording').catch(err => {
        logger.debug('Page.stopScreenRecording failed:', err);
      });

      fileHandle = await fs.open(this.#filePath, 'w');
      let eof = false;
      while (!eof) {
        const chunk = (await this.#client.send('IO.read', {
          handle: this.#streamHandle,
        })) as IoReadResult;
        eof = Boolean(chunk.eof);
        if (chunk.data) {
          const buffer = chunk.base64Encoded
            ? Buffer.from(chunk.data, 'base64')
            : Buffer.from(chunk.data, 'utf8');
          await fileHandle.write(buffer);
        }
      }

      await this.#client
        .send('IO.close', {handle: this.#streamHandle})
        .catch(err => {
          logger.debug('IO.close failed:', err);
        });
    } finally {
      if (fileHandle) {
        await fileHandle.close().catch(() => undefined);
      }
      await this.#client.detach().catch(() => undefined);
    }
  }
}

/**
 * `Page.startScreencast` fallback: Chrome < 149 emits JPEG frames over
 * `Page.screencastFrame` (each one must be acked) and ffmpeg turns them into
 * the MP4 the tool promises.
 */
export class CdpScreencastRecording implements ScreenRecordingHandle {
  readonly #client: RawCdpClient;
  readonly #encoder: ScreencastEncoder;
  #frameCount = 0;
  #stopPromise?: Promise<void>;

  constructor(client: RawCdpClient, encoder: ScreencastEncoder) {
    this.#client = client;
    this.#encoder = encoder;
  }

  get frameCount(): number {
    return this.#frameCount;
  }

  handleFrame = (payload: unknown): void => {
    const frame = (payload ?? {}) as ScreencastFramePayload;
    if (typeof frame.data === 'string' && frame.data.length > 0) {
      this.#frameCount++;
      this.#encoder.writeFrame(Buffer.from(frame.data, 'base64'));
    }
    if (frame.sessionId !== undefined) {
      // Without the ack Chrome stops sending frames.
      void this.#client
        .send('Page.screencastFrameAck', {sessionId: frame.sessionId})
        .catch(err => {
          logger.debug('Page.screencastFrameAck failed:', err);
        });
    }
  };

  async stop(): Promise<void> {
    this.#stopPromise ??= this.#stopImpl();
    await this.#stopPromise;
  }

  async #stopImpl(): Promise<void> {
    try {
      this.#client.off?.('Page.screencastFrame', this.handleFrame);
      await this.#client.send('Page.stopScreencast').catch(err => {
        logger.debug('Page.stopScreencast failed:', err);
      });
      if (this.#frameCount === 0) {
        // No frames means no MP4; leave an empty file so the caller reports a
        // partial recording instead of an ffmpeg failure.
        await this.#encoder.abort().catch(err => {
          logger.debug('Failed to abort the ffmpeg encoder:', err);
        });
        return;
      }
      await this.#encoder.finish();
    } finally {
      await this.#client.detach().catch(() => undefined);
    }
  }
}

/**
 * True when Chrome rejected `Page.startScreenRecording` because the method does
 * not exist in this build (it is CDP tip-of-tree only, Chrome >= 149).
 */
export function isUnsupportedScreenRecordingError(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error);
  if (!message.includes('Page.startScreenRecording')) {
    return false;
  }
  return /wasn't found|not found|not supported|not implemented|method not found/i.test(
    message,
  );
}

async function startScreencastFallback(
  client: CDPSession,
  rawClient: RawCdpClient,
  options: StartScreenRecordingOptions,
  deps: StartScreenRecordingDeps | undefined,
): Promise<CdpScreencastRecording> {
  const fps = options.fps ?? FALLBACK_DEFAULT_FPS;
  const createEncoder = deps?.createEncoder ?? startFfmpegEncoder;
  const encoder = await createEncoder({
    ffmpegPath: resolveFfmpegPath(options),
    outputPath: options.path,
    fps,
  });

  const recording = new CdpScreencastRecording(rawClient, encoder);
  const startParams: Record<string, unknown> = {
    format: 'jpeg',
    quality: FALLBACK_JPEG_QUALITY,
    everyNthFrame: 1,
  };
  if (options.maxWidth !== undefined) startParams.maxWidth = options.maxWidth;
  if (options.maxHeight !== undefined)
    startParams.maxHeight = options.maxHeight;

  rawClient.on?.('Page.screencastFrame', recording.handleFrame);
  try {
    await rawClient.send('Page.startScreencast', startParams);
  } catch (error) {
    rawClient.off?.('Page.screencastFrame', recording.handleFrame);
    await encoder.abort().catch(() => undefined);
    const message = error instanceof Error ? error.message : String(error);
    if (message.includes('Page.startScreencast')) {
      // Keep the legacy wording so the tool still reports "update Chrome".
      throw new Error(
        `Protocol error (Page.startScreenRecording): 'Page.startScreenRecording' wasn't found and Page.startScreencast is unavailable (${message})`,
        {cause: error},
      );
    }
    throw error;
  }
  return recording;
}

export async function startCdpScreenRecording(
  page: Page,
  options: StartScreenRecordingOptions,
  deps?: StartScreenRecordingDeps,
): Promise<ScreenRecordingHandle> {
  const client = await page.context().newCDPSession(page);
  const rawClient = client as unknown as RawCdpClient;

  const params: Record<string, unknown> = {};
  if (options.audio !== undefined) params.audio = options.audio;
  if (options.maxWidth !== undefined) params.maxWidth = options.maxWidth;
  if (options.maxHeight !== undefined) params.maxHeight = options.maxHeight;
  if (options.fps !== undefined) params.frameRate = options.fps;

  try {
    if (options.browserWindow) {
      // Older Chrome silently ignores captureArea, even when page recording works.
      const {product, userAgent} = await client.send('Browser.getVersion');
      const major = Number(/^Chrome\/(\d+)/.exec(product)?.[1]);
      if (!(major >= 159) || userAgent.includes('HeadlessChrome/')) {
        throw new Error('browserWindow requires headed Chrome 159 or later.');
      }
      params.captureArea = 'browserWindow';
    }
    const result = (await rawClient.send(
      'Page.startScreenRecording',
      params,
    )) as StartScreenRecordingResult;
    return new CdpScreenRecording(client, result?.stream, options.path);
  } catch (error) {
    if (options.browserWindow) {
      await client.detach().catch(() => undefined);
      throw new Error(
        'browserWindow recording failed: ' +
          (error instanceof Error ? error.message : String(error)),
        {cause: error},
      );
    }
    if (!isUnsupportedScreenRecordingError(error)) {
      await client.detach().catch(() => undefined);
      throw error;
    }
    logger.debug(
      'Page.startScreenRecording is unavailable; falling back to Page.startScreencast + ffmpeg',
      error,
    );
  }

  try {
    return await startScreencastFallback(client, rawClient, options, deps);
  } catch (error) {
    await client.detach().catch(() => undefined);
    throw error;
  }
}
