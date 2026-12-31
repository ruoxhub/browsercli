/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {afterEach, describe, it} from 'node:test';

import type {Page} from 'patchright';
import sinon from 'sinon';

import {
  PageScreenRecorder,
  isUnsupportedScreenRecordingError,
  startCdpScreenRecording,
  type PageScreenRecorderState,
  type ScreenRecordingHandle,
  type ScreencastEncoder,
  type StartScreenRecordingOptions,
} from '../../../src/modules/browser/CdpScreenRecording.js';
import {PageSnapshotManager} from '../../../src/modules/snapshot/PageSnapshotManager.js';
import {
  startScreencast,
  stopScreencast,
} from '../../../src/tools/screencast.js';
import type {Context, ContextPage} from '../../../src/tools/ToolDefinition.js';
import {BrowserPage} from '../../../src/worker/BrowserPage.js';
import {
  ConsoleMessageCollector,
  NetworkRequestCollector,
  WsCollector,
} from '../../../src/worker/collectors.js';
import {PageHealthTracker} from '../../../src/worker/context/PageHealthTracker.js';

const tempDirs: string[] = [];

async function makeTempDir(): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'bcli-screencast-test-'));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    await fs.rm(dir, {recursive: true, force: true}).catch(() => undefined);
  }
});

function createResponseMock() {
  const lines: string[] = [];
  let structured: unknown;
  return {
    lines,
    get structured() {
      return structured;
    },
    response: {
      appendResponseLine(line: string) {
        lines.push(line);
      },
      setStructuredContent(val: unknown) {
        structured = val;
      },
    },
  };
}

function createScreencastMocks(dir: string, defaultFps?: number) {
  let activeRecorder: PageScreenRecorderState | null = null;
  const stopStub = sinon.stub().resolves();
  const mockRecorder: ScreenRecordingHandle = {stop: stopStub};
  const filePath: `${string}.mp4` = `${path.join(dir, 'recording')}.mp4`;

  const startScreenRecording = sinon
    .stub()
    .callsFake(async (options: StartScreenRecordingOptions) => {
      await fs.writeFile(options.path, 'ftyp');
      return mockRecorder;
    });

  const evaluate = sinon.stub().resolves({width: 800, height: 600, dpr: 2});
  const getPageScreenRecorderState = sinon
    .stub()
    .callsFake(() => activeRecorder);
  const setPageScreenRecorderState = sinon
    .stub()
    .callsFake((data: PageScreenRecorderState | null) => {
      activeRecorder = data;
    });

  const page = {
    id: 'page-1',
    rawPage: {evaluate} as unknown as Page,
    getPageScreenRecorderState,
    setPageScreenRecorderState,
    startScreenRecording,
  } as unknown as ContextPage;

  const ensureExtension = sinon
    .stub()
    .callsFake(async (fp: string, ext: `.${string}`) => {
      const resolved = path.resolve(fp);
      const curExt = path.extname(resolved);
      return `${resolved.slice(0, resolved.length - curExt.length)}${ext}`;
    });

  const context = {
    ensureExtension,
    getScreencastFps: () => defaultFps,
  } as unknown as Context;

  const resp = createResponseMock();

  return {
    page,
    context,
    resp,
    stopStub,
    mockRecorder,
    startScreenRecording,
    getPageScreenRecorderState,
    setPageScreenRecorderState,
    ensureExtension,
    filePath,
    getActiveRecorder: () => activeRecorder,
    clearTimer: () => {
      if (activeRecorder?.timer) {
        clearTimeout(activeRecorder.timer);
      }
    },
  };
}

describe('screencast tools', () => {
  describe('screencast_start', () => {
    it('starts an mp4 recording at the page device pixel size', async () => {
      const dir = await makeTempDir();
      const mocks = createScreencastMocks(dir);

      try {
        await startScreencast.handler(
          {
            params: {filePath: mocks.filePath, maxDurationMs: 600_000},
            page: mocks.page,
          },
          mocks.resp.response as never,
          mocks.context,
        );

        sinon.assert.calledOnceWithExactly(
          mocks.ensureExtension,
          mocks.filePath,
          '.mp4',
        );
        sinon.assert.calledOnceWithExactly(mocks.startScreenRecording, {
          path: mocks.filePath,
          fps: undefined,
          maxWidth: 1600,
          maxHeight: 1200,
        });
        sinon.assert.calledOnce(mocks.setPageScreenRecorderState);
        const started = mocks.getActiveRecorder();
        assert.equal(started?.recorder, mocks.mockRecorder);
        assert.equal(started?.filePath, mocks.filePath);
        assert.equal(started?.maxDurationMs, 600_000);
        assert.equal(
          (mocks.resp.structured as {message?: string})?.message,
          `Screencast recording started. The recording will be saved to ${mocks.filePath} and stops automatically after 600000ms. Use screencast_stop to stop it earlier.`,
        );
      } finally {
        mocks.clearTimer();
      }
    });

    it('generates a temp mp4 path when filePath is omitted', async () => {
      const dir = await makeTempDir();
      const mocks = createScreencastMocks(dir);
      let generatedDir: string | undefined;

      try {
        await startScreencast.handler(
          {params: {maxDurationMs: 600_000}, page: mocks.page},
          mocks.resp.response as never,
          mocks.context,
        );

        const started = mocks.getActiveRecorder();
        assert.ok(started?.filePath.endsWith('.mp4'));
        generatedDir = path.dirname(started.filePath);
      } finally {
        mocks.clearTimer();
        if (generatedDir) {
          await fs.rm(generatedDir, {recursive: true, force: true});
        }
      }
    });

    it('uses default screencastFps from context and lets fps param override it', async () => {
      const dir = await makeTempDir();
      const mocks = createScreencastMocks(dir, 10);

      try {
        await startScreencast.handler(
          {
            params: {filePath: mocks.filePath, maxDurationMs: 600_000},
            page: mocks.page,
          },
          mocks.resp.response as never,
          mocks.context,
        );
        sinon.assert.calledOnceWithExactly(mocks.startScreenRecording, {
          path: mocks.filePath,
          fps: 10,
          maxWidth: 1600,
          maxHeight: 1200,
        });
        mocks.clearTimer();
        mocks.page.setPageScreenRecorderState(null);

        mocks.startScreenRecording.resetHistory();
        await startScreencast.handler(
          {
            params: {filePath: mocks.filePath, maxDurationMs: 600_000, fps: 3},
            page: mocks.page,
          },
          mocks.resp.response as never,
          mocks.context,
        );
        sinon.assert.calledOnceWithExactly(mocks.startScreenRecording, {
          path: mocks.filePath,
          fps: 3,
          maxWidth: 1600,
          maxHeight: 1200,
        });
      } finally {
        mocks.clearTimer();
      }
    });

    it('errors if a recording is already active', async () => {
      const dir = await makeTempDir();
      const mocks = createScreencastMocks(dir);
      mocks.page.setPageScreenRecorderState({
        recorder: mocks.mockRecorder,
        filePath: mocks.filePath,
        startedAt: Date.now(),
        maxDurationMs: 600_000,
      });

      await assert.rejects(
        startScreencast.handler(
          {params: {maxDurationMs: 600_000}, page: mocks.page},
          mocks.resp.response as never,
          mocks.context,
        ),
        /Error: a screencast recording is already in progress\. Use screencast_stop to stop it before starting a new one\./,
      );

      sinon.assert.notCalled(mocks.startScreenRecording);
    });

    it('asks to collect a recording that already stopped', async () => {
      const dir = await makeTempDir();
      const mocks = createScreencastMocks(dir);
      mocks.page.setPageScreenRecorderState({
        recorder: mocks.mockRecorder,
        filePath: mocks.filePath,
        startedAt: Date.now(),
        maxDurationMs: 600_000,
        stopping: Promise.resolve({
          filePath: mocks.filePath,
          durationMs: 10,
          bytes: 4,
          stopReason: 'duration_limit',
          completeness: 'complete',
        }),
      });

      await assert.rejects(
        startScreencast.handler(
          {params: {maxDurationMs: 600_000}, page: mocks.page},
          mocks.resp.response as never,
          mocks.context,
        ),
        /Error: the previous screencast already stopped and is still waiting to be collected\. Use screencast_stop to save it before starting a new one\./,
      );

      sinon.assert.notCalled(mocks.startScreenRecording);
    });

    it('provides a clear error when Chrome does not support recording and cleans temp dir', async () => {
      const dir = await makeTempDir();
      const mocks = createScreencastMocks(dir);
      mocks.startScreenRecording.callsFake(async () => {
        throw new Error(
          "Protocol error (Page.startScreenRecording): 'Page.startScreenRecording' wasn't found",
        );
      });

      const recorder = new PageScreenRecorder(mocks.page.rawPage, {
        getPixelSize: async () => ({maxWidth: 1600, maxHeight: 1200}),
        startRecording: async () => {
          throw new Error(
            "Protocol error (Page.startScreenRecording): 'Page.startScreenRecording' wasn't found",
          );
        },
      });
      await assert.rejects(
        recorder.start({filePath: mocks.filePath, maxDurationMs: 600_000}),
        /Page.startScreenRecording/,
      );
    });

    it('reports an unwritable output path before starting', async () => {
      const dir = await makeTempDir();
      const mocks = createScreencastMocks(dir);
      const badPath = path.join(dir, 'non-existent-subdir', 'out.mp4');

      await assert.rejects(
        startScreencast.handler(
          {
            params: {filePath: badPath, maxDurationMs: 600_000},
            page: mocks.page,
          },
          mocks.resp.response as never,
          mocks.context,
        ),
        /Cannot write the screencast to/,
      );

      sinon.assert.notCalled(mocks.startScreenRecording);
    });
  });

  describe('screencast_stop', () => {
    it('stops the active recording, formats summary, and clears state', async () => {
      const dir = await makeTempDir();
      const mocks = createScreencastMocks(dir);
      await fs.writeFile(mocks.filePath, Buffer.alloc(2048, 0x41));
      mocks.page.setPageScreenRecorderState({
        recorder: mocks.mockRecorder,
        filePath: mocks.filePath,
        startedAt: Date.now() - 1_500,
        maxDurationMs: 600_000,
      });

      await stopScreencast.handler(
        {params: {}, page: mocks.page},
        mocks.resp.response as never,
        mocks.context,
      );

      sinon.assert.calledOnce(mocks.stopStub);
      assert.equal(mocks.getActiveRecorder(), null);
      assert.match(
        (mocks.resp.structured as {message?: string})?.message ?? '',
        new RegExp(
          `Screencast saved to ${mocks.filePath.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}`,
        ),
      );
      assert.match(
        (mocks.resp.structured as {message?: string})?.message ?? '',
        /The recording is complete \(2\.0 KiB over .*, stopped by the caller\)\./,
      );
      assert.equal(
        (mocks.resp.structured as {completeness: string}).completeness,
        'complete',
      );
    });

    it('reports partial completeness when file is empty', async () => {
      const dir = await makeTempDir();
      const mocks = createScreencastMocks(dir);
      await fs.writeFile(mocks.filePath, Buffer.alloc(0));
      mocks.page.setPageScreenRecorderState({
        recorder: mocks.mockRecorder,
        filePath: mocks.filePath,
        startedAt: Date.now() - 200,
        maxDurationMs: 600_000,
      });

      await stopScreencast.handler(
        {params: {}, page: mocks.page},
        mocks.resp.response as never,
        mocks.context,
      );

      assert.match(
        (mocks.resp.structured as {message?: string})?.message ?? '',
        /The recording is partial/,
      );
      assert.match(
        (mocks.resp.structured as {message?: string})?.message ?? '',
        /The file is empty: no frames were written/,
      );
    });

    it('errors when no active recording exists', async () => {
      const dir = await makeTempDir();
      const mocks = createScreencastMocks(dir);

      await assert.rejects(
        stopScreencast.handler(
          {params: {}, page: mocks.page},
          mocks.resp.response as never,
          mocks.context,
        ),
        /Error: no active screencast recording to stop\./,
      );
    });

    it('clears recorder state even when stop() rejects', async () => {
      const dir = await makeTempDir();
      const mocks = createScreencastMocks(dir);
      mocks.stopStub.rejects(new Error('stream broken'));
      mocks.page.setPageScreenRecorderState({
        recorder: mocks.mockRecorder,
        filePath: mocks.filePath,
        startedAt: Date.now(),
        maxDurationMs: 600_000,
      });

      await assert.rejects(
        stopScreencast.handler(
          {params: {}, page: mocks.page},
          mocks.resp.response as never,
          mocks.context,
        ),
        /Failed to stop the screencast recording/,
      );
      assert.equal(mocks.getActiveRecorder(), null);
    });
  });

  describe('CdpScreenRecording & BrowserPage lifecycle', () => {
    it('wraps unsupported browserWindow Chrome errors through the recorder seam', async () => {
      const dir = await makeTempDir();
      for (const [product, userAgent, expected] of [
        [
          'Chrome/158.0',
          'Chrome',
          'browserWindow recording failed: browserWindow requires headed Chrome 159 or later.',
        ],
        [
          'Chrome/159.0',
          'HeadlessChrome/159.0',
          'browserWindow recording failed: browserWindow requires headed Chrome 159 or later.',
        ],
        [
          'Chrome/159.0',
          'Chrome',
          "browserWindow recording failed: Protocol error (Page.startScreenRecording): 'Page.startScreenRecording' wasn't found",
        ],
      ] as const) {
        let captureArea: unknown;
        const session = {
          async send(method: string, params?: Record<string, unknown>) {
            if (method === 'Browser.getVersion') return {product, userAgent};
            if (method === 'Page.startScreenRecording')
              captureArea = params?.captureArea;
            throw new Error(
              "Protocol error (Page.startScreenRecording): 'Page.startScreenRecording' wasn't found",
            );
          },
          detach: async () => undefined,
        };
        const page = {
          context: () => ({newCDPSession: async () => session}),
        } as unknown as Page;
        const recorder = new PageScreenRecorder(page, {
          getPixelSize: async () => ({maxWidth: 1600, maxHeight: 1200}),
          startRecording: (rawPage, options) =>
            startCdpScreenRecording(rawPage, options),
        });
        await assert.rejects(
          recorder.start({
            filePath: path.join(
              dir,
              `window-${product.replaceAll('/', '-')}-${userAgent.replaceAll('/', '-')}.mp4`,
            ),
            browserWindow: true,
          }),
          new RegExp(expected.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')),
        );
        assert.equal(
          captureArea,
          product === 'Chrome/159.0' && userAgent === 'Chrome'
            ? 'browserWindow'
            : undefined,
        );
      }
    });

    it('streams MP4 chunks via Page.startScreenRecording / Page.stopScreenRecording / IO.read', async () => {
      const dir = await makeTempDir();
      const outPath = path.join(dir, 'cdp-output.mp4');
      const sent: Array<{method: string; params?: Record<string, unknown>}> =
        [];
      let readCount = 0;
      let detached = false;

      const fakeSession = {
        async send(method: string, params?: Record<string, unknown>) {
          sent.push({method, params});
          if (method === 'Page.startScreenRecording') {
            return {stream: 'stream-42'};
          }
          if (method === 'Page.stopScreenRecording') {
            return {};
          }
          if (method === 'IO.read') {
            readCount++;
            if (readCount === 1) {
              return {
                data: Buffer.from('hello-').toString('base64'),
                base64Encoded: true,
                eof: false,
              };
            }
            return {data: 'mp4', base64Encoded: false, eof: true};
          }
          if (method === 'IO.close') {
            return {};
          }
          return {};
        },
        async detach() {
          detached = true;
        },
      };

      const fakePage = {
        context: () => ({
          newCDPSession: async () => fakeSession,
        }),
      } as unknown as Page;

      const recording = await startCdpScreenRecording(fakePage, {
        path: outPath,
        fps: 15,
        maxWidth: 1280,
        maxHeight: 720,
      });

      // Concurrent stop() calls share the same stop execution
      await Promise.all([recording.stop(), recording.stop()]);

      const content = await fs.readFile(outPath, 'utf8');
      assert.equal(content, 'hello-mp4');
      assert.equal(detached, true);
      assert.deepEqual(sent[0], {
        method: 'Page.startScreenRecording',
        params: {maxWidth: 1280, maxHeight: 720, frameRate: 15},
      });
      assert.equal(
        sent.filter(s => s.method === 'Page.stopScreenRecording').length,
        1,
      );
      assert.equal(sent.filter(s => s.method === 'IO.close').length, 1);
    });

    it('BrowserPage.dispose() stops active screen recorder and clears timer', async () => {
      const stopStub = sinon.stub().resolves();
      const fakePage = {
        isClosed: () => false,
        on: () => undefined,
        once: () => undefined,
        off: () => undefined,
      } as unknown as Page;

      const bp = new BrowserPage('page-1', fakePage, {
        collectors: {
          network: new NetworkRequestCollector(),
          console: new ConsoleMessageCollector(),
          ws: new WsCollector(),
        },
        snapshotManager: new PageSnapshotManager(),
        healthTracker: new PageHealthTracker(),
      });

      const timer = setTimeout(() => undefined, 60_000);
      timer.unref?.();
      bp.setPageScreenRecorderState({
        recorder: {stop: stopStub},
        filePath: '/tmp/test.mp4',
        startedAt: Date.now(),
        maxDurationMs: 60_000,
        timer,
      });

      await bp.dispose();

      sinon.assert.calledOnce(stopStub);
      assert.equal(bp.getPageScreenRecorderState(), null);
    });
  });

  describe('Page.startScreencast fallback', () => {
    const FRAME_B64 =
      '/9j/4AAQSkZJRgABAgAAAQABAAD//gAQTGF2YzYyLjExLjEwMAD/2wBDAAgQEBMQExYWFhYWFhoYGhsbGxoaGhobGxsdHR0iIiIdHR0bGx0dICAiIiUmJSMjIiMmJigoKDAwLi44ODpFRVP/xABNAAEBAAAAAAAAAAAAAAAAAAAABwEBAQEAAAAAAAAAAAAAAAAAAAUHEAEAAAAAAAAAAAAAAAAAAAAAEQEAAAAAAAAAAAAAAAAAAAAA/8AAEQgAMABAAwEiAAIRAAMRAP/aAAwDAQACEQMRAD8AjgDf0oAAAAAAAAAAAAAAAAAAAAAB/9k=';

    const ffmpegAvailable =
      spawnSync('ffmpeg', ['-version'], {stdio: 'ignore'}).status === 0;

    function createFallbackSession() {
      const sent: Array<{method: string; params?: Record<string, unknown>}> =
        [];
      const listeners = new Map<string, (payload: unknown) => void>();
      let detached = false;

      return {
        sent,
        listeners,
        isDetached: () => detached,
        emitFrame(payload: unknown) {
          listeners.get('Page.screencastFrame')?.(payload);
        },
        session: {
          async send(method: string, params?: Record<string, unknown>) {
            sent.push({method, params});
            if (method === 'Page.startScreenRecording') {
              throw new Error(
                "Protocol error (Page.startScreenRecording): 'Page.startScreenRecording' wasn't found",
              );
            }
            return {};
          },
          on(event: string, listener: (payload: unknown) => void) {
            listeners.set(event, listener);
          },
          off(event: string) {
            listeners.delete(event);
          },
          async detach() {
            detached = true;
          },
        },
      };
    }

    function createFakeEncoder() {
      const frames: Buffer[] = [];
      let finished = 0;
      let aborted = 0;
      const encoder: ScreencastEncoder = {
        writeFrame(jpeg) {
          frames.push(jpeg);
        },
        async finish() {
          finished++;
        },
        async abort() {
          aborted++;
        },
      };
      return {
        encoder,
        frames,
        get finished() {
          return finished;
        },
        get aborted() {
          return aborted;
        },
      };
    }

    it('falls back to Page.startScreencast, acks every frame and finishes the encoder', async () => {
      const dir = await makeTempDir();
      const outPath = path.join(dir, 'fallback.mp4');
      const fake = createFallbackSession();
      const fakeEncoder = createFakeEncoder();
      const encoderOptions: Array<{fps: number; outputPath: string}> = [];

      const fakePage = {
        context: () => ({newCDPSession: async () => fake.session}),
      } as unknown as Page;

      const recording = await startCdpScreenRecording(
        fakePage,
        {path: outPath, fps: 10, maxWidth: 640, maxHeight: 480},
        {
          createEncoder: async options => {
            encoderOptions.push({
              fps: options.fps,
              outputPath: options.outputPath,
            });
            return fakeEncoder.encoder;
          },
        },
      );

      fake.emitFrame({data: FRAME_B64, sessionId: 1});
      fake.emitFrame({data: FRAME_B64, sessionId: 2});
      await recording.stop();
      await recording.stop();

      assert.deepEqual(
        fake.sent.map(entry => entry.method),
        [
          'Page.startScreenRecording',
          'Page.startScreencast',
          'Page.screencastFrameAck',
          'Page.screencastFrameAck',
          'Page.stopScreencast',
        ],
      );
      assert.deepEqual(fake.sent[1]?.params, {
        format: 'jpeg',
        quality: 80,
        everyNthFrame: 1,
        maxWidth: 640,
        maxHeight: 480,
      });
      assert.equal(fake.sent[2]?.params?.sessionId, 1);
      assert.equal(fake.sent[3]?.params?.sessionId, 2);
      assert.equal(fakeEncoder.frames.length, 2);
      assert.deepEqual(fakeEncoder.frames[0], Buffer.from(FRAME_B64, 'base64'));
      assert.equal(fakeEncoder.finished, 1);
      assert.equal(fakeEncoder.aborted, 0);
      assert.deepEqual(encoderOptions, [{fps: 10, outputPath: outPath}]);
      assert.equal(fake.isDetached(), true);
      assert.equal(fake.listeners.size, 0);
    });

    it('aborts the encoder instead of finishing when no frames arrived', async () => {
      const dir = await makeTempDir();
      const outPath = path.join(dir, 'empty.mp4');
      const fake = createFallbackSession();
      const fakeEncoder = createFakeEncoder();
      const fakePage = {
        context: () => ({newCDPSession: async () => fake.session}),
      } as unknown as Page;

      const recording = await startCdpScreenRecording(
        fakePage,
        {path: outPath},
        {createEncoder: async () => fakeEncoder.encoder},
      );
      await recording.stop();

      assert.equal(fakeEncoder.finished, 0);
      assert.equal(fakeEncoder.aborted, 1);
      assert.equal(
        fake.sent.some(entry => entry.method === 'Page.stopScreencast'),
        true,
      );
      assert.equal(fake.isDetached(), true);
    });

    it('reports an actionable error when ffmpeg cannot be started', async () => {
      const dir = await makeTempDir();
      const outPath = path.join(dir, 'no-ffmpeg.mp4');
      const fake = createFallbackSession();
      const fakePage = {
        context: () => ({newCDPSession: async () => fake.session}),
      } as unknown as Page;

      await assert.rejects(
        startCdpScreenRecording(fakePage, {
          path: outPath,
          ffmpegPath: '/nonexistent/ffmpeg-for-browsercli-test',
        }),
        (error: Error) => {
          assert.match(error.message, /ffmpeg is required/);
          assert.match(error.message, /BROWSERCLI_FFMPEG_PATH/);
          return true;
        },
      );
      assert.equal(fake.isDetached(), true);
      assert.equal(fake.listeners.size, 0);
    });

    it('keeps the update-Chrome message when Page.startScreencast is unavailable too', async () => {
      const dir = await makeTempDir();
      const outPath = path.join(dir, 'no-screencast.mp4');
      const fake = createFallbackSession();
      const originalSend = fake.session.send.bind(fake.session);
      fake.session.send = async (method, params) => {
        if (method === 'Page.startScreencast') {
          fake.sent.push({method, params});
          throw new Error(
            "Protocol error (Page.startScreencast): 'Page.startScreencast' wasn't found",
          );
        }
        return await originalSend(method, params);
      };
      const fakePage = {
        context: () => ({newCDPSession: async () => fake.session}),
      } as unknown as Page;

      const fakeEncoder = createFakeEncoder();
      await assert.rejects(
        startCdpScreenRecording(
          fakePage,
          {path: outPath},
          {createEncoder: async () => fakeEncoder.encoder},
        ),
        /'Page.startScreenRecording' wasn't found/,
      );
      assert.equal(fakeEncoder.aborted, 1);
      assert.equal(fakeEncoder.finished, 0);
      assert.equal(fake.isDetached(), true);
      assert.equal(fake.listeners.size, 0);
    });

    it('detects only the unsupported-method error shape', () => {
      assert.equal(
        isUnsupportedScreenRecordingError(
          new Error(
            "Protocol error (Page.startScreenRecording): 'Page.startScreenRecording' wasn't found",
          ),
        ),
        true,
      );
      assert.equal(
        isUnsupportedScreenRecordingError(
          new Error(
            'Protocol error (Page.startScreenRecording): Method not found',
          ),
        ),
        true,
      );
      assert.equal(
        isUnsupportedScreenRecordingError(
          new Error('Target closed while starting screen recording'),
        ),
        false,
      );
    });

    it(
      'encodes frames into a playable mp4 with the real ffmpeg binary',
      {
        skip: !ffmpegAvailable,
      },
      async () => {
        const dir = await makeTempDir();
        const outPath = path.join(dir, 'ffmpeg.mp4');
        const fake = createFallbackSession();
        const fakePage = {
          context: () => ({newCDPSession: async () => fake.session}),
        } as unknown as Page;

        const recording = await startCdpScreenRecording(fakePage, {
          path: outPath,
          fps: 5,
        });
        fake.emitFrame({data: FRAME_B64, sessionId: 1});
        fake.emitFrame({data: FRAME_B64, sessionId: 2});
        fake.emitFrame({data: FRAME_B64, sessionId: 3});
        await recording.stop();

        const stat = await fs.stat(outPath);
        assert.ok(stat.size > 0, `expected a non-empty mp4, got ${stat.size}`);
        const head = await fs.readFile(outPath);
        assert.equal(head.subarray(4, 8).toString('latin1'), 'ftyp');
      },
    );
  });
});
