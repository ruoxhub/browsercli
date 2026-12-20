/**
 * @license
 * Copyright 2026 Browser-CLI
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Daemon 端 socket 服务：在本地命名管道（POSIX 为 unix socket）上提供
 * NDJSON 方法分发（tools/browser/events），替代原 /api/v1 HTTP 传输。
 * 客户端见 browsercli/src/daemonClient.ts，帧协议见 ./socketConnection.ts。
 */

import fs from 'node:fs';
import net from 'node:net';

import {
  normalizeBrowserConnectPatch,
  SessionConfig,
  SessionConfigError,
} from '../config/SessionConfig.js';
import type {ToolMeta} from '../tools/tools-meta.js';
import type {ToolRecovery} from '../utils/errors.js';
import {
  connectBrowser,
  disconnectBrowser,
  getBrowserConnectionStatus,
  isSameBrowserTarget,
} from '../worker/BrowserConnectionManager.js';
import type {JobStore} from '../worker/JobStore.js';
import type {SessionContext} from '../worker/SessionContext.js';
import type {ToolExecutor} from '../worker/ToolExecutor.js';
import {
  raceWithAbort,
  type WorkerActivityCoordinator,
  WorkerBusyError,
} from '../worker/WorkerActivityCoordinator.js';

import type {Channel, MinimalWebSocket, WsHub} from './eventHub.js';
import {PROTOCOL_VERSION, SocketConnection} from './socketConnection.js';

export interface DaemonDeps {
  sessionName: string;
  version: string;
  startedAt: number;
  contextProvider: SessionContext;
  sessionConfig?: SessionConfig;
  toolExecutor: Pick<ToolExecutor, 'execute'>;
  jobStore: JobStore;
  wsHub: WsHub;
  listToolsMeta: () => ToolMeta[];
  getToolMeta: (name: string) => ToolMeta | undefined;
  /** stop 方法触发：删 session 文件 + 关监听，由调用方退出进程。 */
  onStop: () => Promise<void>;
}

export interface DaemonHandle {
  socketPath: string;
  close: () => Promise<void>;
}

export interface DaemonStatusResult {
  version: string;
  protocol: number;
  pid: number;
  session: string;
  socketPath: string;
  startDate: string;
  uptimeMs: number;
  args: string[];
}

interface ActiveJob {
  jobId: string;
  controller: AbortController;
  execution: Promise<void>;
  ownerConn?: SocketConnection;
}

type JobAbortCode = 'JOB_CANCELLED';

class JobAbortError extends Error {
  constructor(
    readonly code: JobAbortCode,
    message: string,
  ) {
    super(message);
  }
}

/** 把 ws 文本帧转成 socket NDJSON 帧，供 WsHub 直接推送给 daemon 客户端。 */
class SocketWsAdapter implements MinimalWebSocket {
  readyState = 1;

  constructor(private readonly conn: SocketConnection) {}

  send(data: string): void {
    try {
      void this.conn.send(JSON.parse(data) as object).catch(() => undefined);
    } catch {
      // WsHub 只会 send 自己序列化的 JSON，解析失败视为不可恢复的脏帧
    }
  }
}

function busyError(
  activeJobId: string | undefined,
  state: {activeTools: number; browserOperation?: string},
): Error & {code: string; state: unknown} {
  const message = activeJobId
    ? `worker is busy with job ${activeJobId}`
    : state.browserOperation
      ? `worker is busy with browser ${state.browserOperation}`
      : 'worker is busy running tools';
  return Object.assign(new Error(message), {
    code: 'WORKER_BUSY',
    state: activeJobId
      ? {jobId: activeJobId}
      : state.browserOperation
        ? {operation: state.browserOperation}
        : {activeTools: state.activeTools},
  });
}

/** 校验 browser.disconnect 请求体，仅允许可选布尔字段 force。 */
function parseBrowserDisconnectBody(body: Record<string, unknown>): boolean {
  const keys = Object.keys(body);
  if (keys.some(key => key !== 'force')) {
    throw new SessionConfigError(
      'VALIDATION',
      'request body only supports force',
    );
  }
  if (body.force !== undefined && typeof body.force !== 'boolean') {
    throw new SessionConfigError('VALIDATION', 'force must be a boolean');
  }
  return body.force === true;
}

/** 忙判定语义与原 HTTP apiV1 rejectIfBusy 一致（409 → 抛错带 WORKER_BUSY）。 */
function rejectIfBusy(
  activityCoordinator: WorkerActivityCoordinator,
  operation: 'tool' | 'browser',
  activeJob?: ActiveJob,
): void {
  const activity = activityCoordinator.getState();
  const busyWithBrowser = activity.browserOperation !== undefined;
  const busyWithTool = activeJob !== undefined || activity.activeTools > 0;
  const busy =
    busyWithBrowser ||
    (operation === 'browser' && busyWithTool) ||
    (operation === 'tool' && activeJob !== undefined);
  if (busy) {
    throw busyError(activeJob?.jobId, activity);
  }
}

/** 中止活动 job 并等待其结算（最多 1s）；超时或 force 时强制收尾。 */
async function abortActiveJob(
  getJob: () => ActiveJob | undefined,
  clearJob: (jobId: string) => void,
  jobStore: JobStore,
  force: boolean,
  reason: string,
): Promise<void> {
  const current = getJob();
  if (!current) return;
  current.controller.abort(new JobAbortError('JOB_CANCELLED', reason));
  const settled = await Promise.race([
    current.execution.then(
      () => true,
      () => true,
    ),
    new Promise<boolean>(resolve => setTimeout(() => resolve(false), 1000)),
  ]);
  if (!settled || force) {
    clearJob(current.jobId);
    try {
      jobStore.cancel(current.jobId, {
        code: 'JOB_CANCELLED',
        message: 'job forcefully cancelled by client',
      });
    } catch {
      // 已结算的 job 忽略二次 finalize
    }
  }
}

export async function startDaemonServer(
  deps: DaemonDeps,
  socketPath: string,
): Promise<DaemonHandle> {
  if (process.platform !== 'win32') {
    await fs.promises.unlink(socketPath).catch(() => undefined);
  }
  const sessionConfig =
    deps.sessionConfig ??
    deps.contextProvider?.sessionConfig ??
    SessionConfig.create({validate: false});
  let activeJob: ActiveJob | undefined;
  const liveSockets = new Set<net.Socket>();
  const clearActiveJob = (jobId: string) => {
    if (activeJob?.jobId === jobId) activeJob = undefined;
  };
  const getActiveJob = () => activeJob;

  const server = net.createServer(raw => {
    liveSockets.add(raw);
    raw.once('close', () => liveSockets.delete(raw));
    const conn = new SocketConnection(raw);
    const adapter = new SocketWsAdapter(conn);
    conn.onclose = () => {
      adapter.readyState = 0;
      deps.wsHub.handleDisconnect(adapter);
      if (activeJob && activeJob.ownerConn === conn) {
        activeJob.controller.abort(
          new JobAbortError('JOB_CANCELLED', 'client disconnected'),
        );
      }
    };
    conn.onmessage = async message => {
      const {id, method, params} = message as {
        id?: number;
        method?: string;
        params?: Record<string, unknown>;
      };
      if (typeof id !== 'number' || typeof method !== 'string') return;
      try {
        const result = await dispatch(conn, adapter, method, params ?? {});
        await conn.send({id, result});
      } catch (error) {
        const err = error as {code?: string; message?: string};
        await conn
          .send({
            id,
            error: {
              code: toErrorCode(err),
              message: err.message ?? String(error),
              ...('state' in err
                ? {details: (err as {state: unknown}).state}
                : {}),
            },
          })
          .catch(() => undefined);
      }
    };
  });

  function toErrorCode(err: {code?: string; message?: string}): string {
    if (err.code) return err.code;
    if (err.message === 'JOB_NOT_FOUND') return 'JOB_NOT_FOUND';
    return 'INTERNAL';
  }

  async function dispatch(
    conn: SocketConnection,
    adapter: SocketWsAdapter,
    method: string,
    params: Record<string, unknown>,
  ): Promise<unknown> {
    switch (method) {
      case 'status':
      case 'hello':
        return {
          version: deps.version,
          protocol: PROTOCOL_VERSION,
          pid: process.pid,
          session: deps.sessionName,
          socketPath,
          startDate: new Date(deps.startedAt).toISOString(),
          uptimeMs: Date.now() - deps.startedAt,
          args: process.argv.slice(2),
        } satisfies DaemonStatusResult;
      case 'tools.list':
        return {tools: deps.listToolsMeta()};
      case 'tool.invoke':
        return await handleToolInvoke(conn, params);
      case 'browser.status':
        return getBrowserConnectionStatus(
          deps.contextProvider,
          sessionConfig.toBrowserManagerConfig(),
        );
      case 'browser.connect':
        return await handleBrowserConnect(params);
      case 'browser.disconnect':
        return await handleBrowserDisconnect(params);
      case 'subscribe': {
        const channels = Array.isArray(params.channels)
          ? (params.channels as string[])
          : [];
        for (const channel of channels) {
          deps.wsHub.subscribe(adapter, channel as Channel);
        }
        return {subscribed: channels};
      }
      case 'stop':
        queueMicrotask(() => void deps.onStop().catch(() => undefined));
        return 'ok';
      default:
        throw Object.assign(new Error(`unknown method: ${method}`), {
          code: 'UNKNOWN_METHOD',
        });
    }
  }

  async function handleToolInvoke(
    conn: SocketConnection,
    params: Record<string, unknown>,
  ): Promise<unknown> {
    const tool = params.tool;
    if (!tool || typeof tool !== 'string') {
      throw Object.assign(new Error('body.tool (string) is required'), {
        code: 'VALIDATION',
      });
    }
    const meta = deps.getToolMeta(tool);
    if (!meta) {
      throw Object.assign(new Error(`tool not found: ${tool}`), {
        code: 'TOOL_NOT_FOUND',
      });
    }
    rejectIfBusy(
      deps.contextProvider.activityCoordinator,
      'tool',
      getActiveJob(),
    );
    const toolParams = (params.params as Record<string, unknown>) ?? {};
    let job;
    try {
      job = deps.jobStore.create(deps.sessionName, tool, toolParams);
    } catch (error) {
      if (error instanceof Error && error.message === 'JOB_STORE_FULL') {
        throw Object.assign(
          new Error(
            'too many active jobs; retry after an existing job finishes',
          ),
          {code: 'JOB_STORE_FULL'},
        );
      }
      throw error;
    }
    const controller = new AbortController();
    const execution = runJob(deps, job.jobId, meta, toolParams, controller)
      .catch(() => undefined)
      .finally(() => clearActiveJob(job.jobId));
    activeJob = {jobId: job.jobId, controller, execution, ownerConn: conn};
    await execution;
    const final = deps.jobStore.get(job.jobId);
    if (final.status !== 'done') {
      throw Object.assign(new Error(final.error?.message ?? 'job failed'), {
        code: final.error?.code ?? 'RUNTIME',
      });
    }
    return final.result;
  }

  async function handleBrowserConnect(
    params: Record<string, unknown>,
  ): Promise<unknown> {
    const rawBody = (params.body ?? params.options ?? {}) as Record<
      string,
      unknown
    >;
    const force = rawBody.force === true || params.force === true;
    let patch;
    try {
      const {force: _ignoredForce, ...cleanBody} = rawBody;
      patch = normalizeBrowserConnectPatch(cleanBody);
    } catch (error) {
      if (error instanceof SessionConfigError) throw error;
      throw error;
    }
    const {commit, config} = sessionConfig.previewBrowserPatch(patch);
    const inFlightTarget = deps.contextProvider.inFlightBrowserConnectTarget;
    const isConnectingSameTarget =
      !force &&
      inFlightTarget != null &&
      isSameBrowserTarget(inFlightTarget, config);

    if (!isConnectingSameTarget) {
      rejectIfBusy(
        deps.contextProvider.activityCoordinator,
        'browser',
        getActiveJob(),
      );
    }
    try {
      commit();
    } catch (error) {
      throw Object.assign(new Error('failed to persist browser config'), {
        code: 'BROWSER_CONFIG_COMMIT_FAILED',
        cause: error,
      });
    }
    try {
      await connectBrowser(deps.contextProvider, config, {force});
      const status = getBrowserConnectionStatus(deps.contextProvider, config);
      deps.wsHub.broadcast('worker.status', {browser: status});
      return status;
    } catch (error) {
      if (error instanceof WorkerBusyError) throw error;
      const detail = error instanceof Error ? error.message : String(error);
      throw Object.assign(new Error(`failed to connect browser: ${detail}`), {
        code: 'BROWSER_CONNECT_FAILED',
        cause: error,
      });
    }
  }

  async function handleBrowserDisconnect(
    params: Record<string, unknown>,
  ): Promise<unknown> {
    const force = parseBrowserDisconnectBody(
      (params.body as Record<string, unknown>) ?? {},
    );
    if (!force) {
      rejectIfBusy(
        deps.contextProvider.activityCoordinator,
        'browser',
        getActiveJob(),
      );
    }
    try {
      await abortActiveJob(
        getActiveJob,
        clearActiveJob,
        deps.jobStore,
        force,
        'job cancelled by browser disconnect',
      );
      await disconnectBrowser(deps.contextProvider, {force});
      const status = getBrowserConnectionStatus(
        deps.contextProvider,
        sessionConfig.toBrowserManagerConfig(),
      );
      deps.wsHub.broadcast('worker.status', {browser: status});
      return status;
    } catch (error) {
      if (error instanceof WorkerBusyError) throw error;
      const detail = error instanceof Error ? error.message : String(error);
      throw Object.assign(
        new Error(`failed to disconnect browser: ${detail}`),
        {
          code: 'BROWSER_DISCONNECT_FAILED',
          cause: error,
        },
      );
    }
  }

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(socketPath, () => resolve());
  });

  return {
    socketPath,
    close: async () => {
      for (const socket of liveSockets) {
        socket.destroy();
      }
      await new Promise<void>(resolve => server.close(() => resolve()));
      if (process.platform !== 'win32') {
        await fs.promises.unlink(socketPath).catch(() => undefined);
      }
    },
  };
}

/**
 * 单次 job 执行：busy 已由调用方判定，此处只负责状态流转与错误归一化。
 * 与 apiV1 runJob 一致，daemon 侧不挂超时 timer，超时由客户端请求层负责。
 */
async function runJob(
  deps: DaemonDeps,
  jobId: string,
  meta: ToolMeta,
  params: Record<string, unknown>,
  controller: AbortController,
): Promise<void> {
  deps.jobStore.markRunning(jobId);
  try {
    const result = await raceWithAbort(
      deps.toolExecutor.execute(meta, params, controller.signal),
      controller.signal,
    );
    deps.jobStore.complete(jobId, result);
  } catch (err) {
    const e = err as {
      code?: string;
      message?: string;
      retryable?: boolean;
      recovery?: ToolRecovery;
      details?: Record<string, unknown>;
    };
    const error = {
      code: e.code ?? 'RUNTIME',
      message: e.message ?? String(err),
      ...(e.retryable !== undefined ? {retryable: e.retryable} : {}),
      ...(e.recovery !== undefined ? {recovery: e.recovery} : {}),
      ...(e.details !== undefined ? {details: e.details} : {}),
    };
    if (e.code === 'JOB_CANCELLED') deps.jobStore.cancel(jobId, error);
    else deps.jobStore.fail(jobId, error);
  }
}
