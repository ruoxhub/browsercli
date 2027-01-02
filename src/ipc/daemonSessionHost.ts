/**
 * @license
 * Copyright 2026 Browser-CLI
 * SPDX-License-Identifier: Apache-2.0
 */

import {DEFAULT_IDLE_TIMEOUT_MS} from '../config/options.js';
import {
  normalizeBrowserConnectPatch,
  SessionConfig,
  SessionConfigError,
} from '../config/SessionConfig.js';
import type {ToolMeta} from '../types/tool-manifest.js';
import type {ToolRecovery} from '../utils/errors.js';
import {withTimeout} from '../utils/withTimeout.js';
import {IdleTimeoutController} from '../worker/IdleTimeoutController.js';
import {JobStore} from '../worker/JobStore.js';
import type {SessionContext} from '../worker/SessionContext.js';
import type {ToolExecutor} from '../worker/ToolExecutor.js';
import {
  raceWithAbort,
  type WorkerActivityCoordinator,
  WorkerBusyError,
} from '../worker/WorkerActivityCoordinator.js';

import {
  EventHub,
  type ToolInvokeEvent,
  type Channel,
  type EventSink,
} from './eventHub.js';
import {
  PROTOCOL_VERSION,
  GRACEFUL_SHUTDOWN_TIMEOUT_MS,
  type DaemonPeer,
  type DaemonTransport,
  type DaemonError,
} from './socketConnection.js';

// A non-reading peer must not hold shutdown or consume the disposal budget.
export const STOP_REPLY_TIMEOUT_MS = 2_000;

export function subscribeToolInvokeEvents(
  eventBus: SessionContext['eventBus'],
  listener: (event: ToolInvokeEvent) => void,
): () => void {
  const unsubscribeCalled = eventBus.on('tool:called', payload => {
    listener({
      traceId: payload.traceId,
      toolName: payload.name,
      phase: 'end',
      ts: Date.now(),
      durationMs: payload.durationMs,
      success: true,
    });
  });
  const unsubscribeError = eventBus.on('tool:error', payload => {
    listener({
      traceId: payload.traceId,
      toolName: payload.name,
      phase: 'end',
      ts: Date.now(),
      success: false,
      error: {code: payload.code, message: payload.message},
    });
  });
  return () => {
    unsubscribeCalled();
    unsubscribeError();
  };
}

export interface DaemonDeps {
  sessionName: string;
  version: string;
  startedAt: number;
  contextProvider: SessionContext;
  sessionConfig?: SessionConfig;
  toolExecutor: Pick<ToolExecutor, 'execute'>;
  listToolsMeta: () => ToolMeta[];
  getToolMeta: (name: string) => ToolMeta | undefined;
  beforeDispose?: (preserveFiles: boolean) => Promise<void>;
  onExit: (code: number) => void;
}

type ShutdownReason =
  | 'stop'
  | 'idle-timeout'
  | 'socket-gone'
  | 'SIGINT'
  | 'SIGTERM';
export interface DaemonSessionHost {
  readonly socketPath: string;
  start(): Promise<void>;
  isBusy(): boolean;
  updateIdleTimeout(timeoutMs: number): void;
  shutdown(
    reason: ShutdownReason,
    options?: {preserveFiles?: boolean},
  ): Promise<void>;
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
  ownerConn?: DaemonPeer;
}

/** runJob 与 abort 竞速，只等待 Job 结算，底层工具可能仍在运行。 */
function cancelJob(job: ActiveJob, reason: string): Promise<void> {
  job.controller.abort(
    Object.assign(new Error(reason), {code: 'JOB_CANCELLED'}),
  );
  return job.execution;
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

export function createDaemonSessionHost(
  deps: DaemonDeps,
  transport: DaemonTransport,
): DaemonSessionHost {
  const {socketPath} = transport;
  const session = deps.contextProvider;
  const sessionConfig =
    deps.sessionConfig ??
    session.sessionConfig ??
    SessionConfig.create({validate: false});
  const jobStore = new JobStore();
  const hub = new EventHub();
  let activeJob: ActiveJob | undefined;
  let closing: Promise<void> | undefined;
  let preserveFiles = false;
  let stopReply: Promise<void> | undefined;
  const unsubscribe = subscribeToolInvokeEvents(session.eventBus, event =>
    hub.broadcast('tool.invoke', event),
  );
  const hooks = session.getHookManager().getHookStore();
  const sample = (hookId: string, data: unknown) =>
    hub.broadcast(
      'hook.sample',
      {...(data as object), hookId},
      sub => sub.filter?.hookId === undefined || sub.filter.hookId === hookId,
    );
  hooks.events.on('sample', sample);
  function isBusy() {
    const activity = session.activityCoordinator.getState();
    return (
      activity.activeTools > 0 ||
      activity.browserOperation !== undefined ||
      jobStore.hasActiveJobs() ||
      hub.hasActiveSubscribers() ||
      session.hasPausedDebugger() ||
      session.hasActiveScreenRecording()
    );
  }
  const idle = new IdleTimeoutController({
    timeoutMs: sessionConfig.resolved.idleTimeoutMs ?? DEFAULT_IDLE_TIMEOUT_MS,
    isBusy,
    onIdle: () => shutdown('idle-timeout'),
  });
  async function cleanup() {
    unsubscribe();
    hooks.events.off('sample', sample);
    try {
      await transport.close({unlinkSocket: !preserveFiles});
    } finally {
      try {
        await deps.beforeDispose?.(preserveFiles);
      } finally {
        await session.dispose();
      }
    }
  }

  function shutdown(
    reason: ShutdownReason,
    options?: {preserveFiles?: boolean},
  ) {
    preserveFiles ||= options?.preserveFiles === true;
    idle.dispose();
    return (closing ??= finishShutdown(reason));
  }

  async function finishShutdown(reason: ShutdownReason) {
    // A signal during stop must not start the disposal deadline before the reply flushes.
    await stopReply;
    try {
      await withTimeout(
        cleanup(),
        GRACEFUL_SHUTDOWN_TIMEOUT_MS,
        '释放 DaemonSession 超时',
      );
    } catch (err) {
      console.error('[Daemon] 关闭失败', reason, err);
    }
    deps.onExit(0);
  }

  function accept(conn: DaemonPeer) {
    if (closing || stopReply) {
      conn.close();
      return;
    }
    const sink: EventSink = {
      get isOpen() {
        return conn.isOpen;
      },
      emit(frame) {
        void conn.send(frame).catch(() => undefined);
      },
    };
    conn.onClose(() => {
      hub.handleDisconnect(sink);
      if (activeJob?.ownerConn === conn)
        void cancelJob(activeJob, 'client disconnected');
    });
    conn.onMessage(async message => {
      const {id, method, params} = message as {
        id?: number;
        method?: string;
        params?: Record<string, unknown>;
      };
      if (typeof id !== 'number' || typeof method !== 'string') return;
      if (closing || stopReply) {
        await conn
          .send({
            id,
            error: {code: 'DAEMON_STOPPING', message: 'daemon is stopping'},
          })
          .catch(() => undefined);
        return;
      }
      idle.touch();
      if (method === 'stop') {
        stopReply = withTimeout(
          Promise.resolve().then(() => conn.send({id, result: 'ok'})),
          STOP_REPLY_TIMEOUT_MS,
          '发送 stop 响应超时',
        ).catch(() => undefined);
        await shutdown('stop');
        return;
      }
      try {
        const result = await dispatch(conn, sink, method, params ?? {});
        await conn.send({id, result});
      } catch (error) {
        const err = (error ?? {}) as Partial<DaemonError> & {state?: unknown};
        const details = err.state ?? err.details;
        await conn
          .send({
            id,
            error: {
              code: toErrorCode(err),
              message: err.message ?? String(error),
              ...(err.retryable !== undefined
                ? {retryable: err.retryable}
                : {}),
              ...(err.recovery !== undefined ? {recovery: err.recovery} : {}),
              ...(details !== undefined ? {details} : {}),
            },
          })
          .catch(() => undefined);
      }
    });
  }

  function toErrorCode(err: {code?: string; message?: string}): string {
    if (err.code) return err.code;
    if (err.message === 'JOB_NOT_FOUND') return 'JOB_NOT_FOUND';
    return 'INTERNAL';
  }

  async function dispatch(
    conn: DaemonPeer,
    sink: EventSink,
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
          // Only report known switches. Even a browser argument's name can contain user data.
          args: process.argv
            .slice(2)
            .filter(arg =>
              [
                '--daemon',
                '--browsercli-daemon',
                '--headless',
                '--isolated',
                '--no-console',
              ].includes(arg),
            ),
        } satisfies DaemonStatusResult;
      case 'tools.list':
        return {tools: deps.listToolsMeta()};
      case 'tool.invoke':
        return await handleToolInvoke(conn, params);
      case 'browser.status':
        return deps.contextProvider.getBrowserConnectionStatus(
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
          hub.subscribe(
            sink,
            channel as Channel,
            params.filter as Record<string, unknown> | undefined,
          );
        }
        return {subscribed: channels};
      }
      default:
        throw Object.assign(new Error(`unknown method: ${method}`), {
          code: 'UNKNOWN_METHOD',
        });
    }
  }

  async function handleToolInvoke(
    conn: DaemonPeer,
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
    rejectIfBusy(deps.contextProvider.activityCoordinator, 'tool', activeJob);
    const toolParams = (params.params as Record<string, unknown>) ?? {};
    let job;
    try {
      job = jobStore.create(deps.sessionName, tool, toolParams);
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
    const execution = runJob(
      deps,
      jobStore,
      job.jobId,
      meta,
      toolParams,
      controller,
    )
      .catch(() => undefined)
      .finally(() => {
        if (activeJob?.jobId === job.jobId) activeJob = undefined;
      });
    activeJob = {jobId: job.jobId, controller, execution, ownerConn: conn};
    await execution;
    const final = jobStore.get(job.jobId);
    if (final.status !== 'done') {
      throw Object.assign(new Error(final.error?.message ?? 'job failed'), {
        code: final.error?.code ?? 'RUNTIME',
        ...final.error,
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
    const isConnectingSameTarget =
      !force && deps.contextProvider.isConnectingTarget(config);

    if (!isConnectingSameTarget) {
      rejectIfBusy(
        deps.contextProvider.activityCoordinator,
        'browser',
        activeJob,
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
      await deps.contextProvider.connectBrowser(config, {force});
      const status = deps.contextProvider.getBrowserConnectionStatus(config);
      hub.broadcast('worker.status', {browser: status});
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
        activeJob,
      );
    }
    try {
      if (force && activeJob) {
        await cancelJob(activeJob, 'job cancelled by browser disconnect');
      }
      await deps.contextProvider.disconnectBrowser({force});
      const status = deps.contextProvider.getBrowserConnectionStatus(
        sessionConfig.toBrowserManagerConfig(),
      );
      hub.broadcast('worker.status', {browser: status});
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

  return {
    socketPath,
    isBusy,
    shutdown,
    updateIdleTimeout: ms => idle.updateTimeout(ms),
    async start() {
      await transport.start(accept);
      idle.start();
    },
  };
}

/**
 * 单次 job 执行：busy 已由调用方判定，此处只负责状态流转与错误归一化。
 * 与 apiV1 runJob 一致，daemon 侧不挂超时 timer，超时由客户端请求层负责。
 */
async function runJob(
  deps: DaemonDeps,
  jobStore: JobStore,
  jobId: string,
  meta: ToolMeta,
  params: Record<string, unknown>,
  controller: AbortController,
): Promise<void> {
  jobStore.markRunning(jobId);
  try {
    const result = await raceWithAbort(
      deps.toolExecutor.execute(meta, params, controller.signal),
      controller.signal,
    );
    jobStore.complete(jobId, result);
  } catch (err) {
    const e = (err ?? {}) as {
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
    if (e.code === 'JOB_CANCELLED') jobStore.cancel(jobId, error);
    else if (e.code === 'TIMEOUT') jobStore.markTimedOut(jobId, error);
    else jobStore.fail(jobId, error);
  }
}
