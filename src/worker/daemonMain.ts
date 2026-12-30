/**
 * @license
 * Copyright 2026 Browser-CLI
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Daemon 模式入口：由 src/index.ts 调用。
 * 单向引导链：SessionConfig → BrowserManager + SessionContext → ToolExecutor →
 * 本地 IPC 管道监听 → 写会话注册表（零 getRuntime() / 全局配置单例依赖，ADR-0008）。
 */

import {existsSync, rmSync} from 'node:fs';
import net from 'node:net';

import {type ConfigLocator} from '../config/ConfigLocator.js';
import {ConfigWatcher} from '../config/ConfigWatcher.js';
import {DEFAULT_IDLE_TIMEOUT_MS} from '../config/options.js';
import {parseConfigFile, SessionConfig} from '../config/SessionConfig.js';
import type {DaemonPlan} from '../ipc/daemonArgs.js';
import {startDaemonServer, type DaemonHandle} from '../ipc/daemonServer.js';
import {type ToolInvokeEvent, WsHub} from '../ipc/eventHub.js';
import {
  computeClientInfo,
  deleteSessionFile,
  isPidAlive,
  killPidForce,
  loadSessionFile,
  makePipePath,
  readPackageVersion,
  saveSessionFile,
  type SessionFile,
} from '../ipc/registry.js';
import {PROTOCOL_VERSION} from '../ipc/socketConnection.js';
import {SocketWatchdog} from '../ipc/socketWatchdog.js';
import {
  ensureToolsMeta,
  getAllToolsMeta,
  getToolMeta,
} from '../tools/tools-meta.js';

import {IdleTimeoutController} from './IdleTimeoutController.js';
import {JobStore} from './JobStore.js';
import {getBrowserConnectionMode, SessionContext} from './SessionContext.js';
import {ToolExecutor} from './ToolExecutor.js';
import {createGracefulShutdown} from './WorkerLifecycle.js';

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

export interface DaemonRunResult {
  handle: DaemonHandle;
  stop: () => Promise<void>;
}

/**
 * 按 ADR-0004 四级优先级（`CLI > env > config.json > defaults`）构建本次
 * `DaemonSession` 的生效 `SessionConfig` 实例：
 * - 显式 `--config <path>` 按严格模式解析并校验冲突；
 * - 未显式传 `--config` 时，通过 `ConfigLocator` 自动发现用户级配置文件；
 * - 返回的实例可直接驱动 `--watch-config` 热重载并注入 `SessionContext`。
 */
export function seedConfig(
  plan: DaemonPlan,
  options?: {env?: NodeJS.ProcessEnv; locator?: ConfigLocator},
): SessionConfig {
  return SessionConfig.fromDaemonPlan(plan, options);
}

export interface StartDaemonConfigWatcherOptions {
  onReload?: (config: SessionConfig) => void;
}

/**
 * 若启用 `--watch-config` 且存在已定位的配置文件，启动热重载监听：
 * - 仅应用 `reloadable: true` 的配置变更，保留 CLI 与 env 高优先级覆盖；
 * - 对无效配置变更保留旧配置并输出清晰错误；
 * - 对需重启才能生效的变更打印告警日志。
 */
export function startDaemonConfigWatcher(
  sessionConfig: SessionConfig | undefined,
  options?: StartDaemonConfigWatcherOptions,
): ConfigWatcher | undefined {
  if (!sessionConfig?.resolved.watchConfig || !sessionConfig.configPath) {
    return undefined;
  }
  const watchPath = sessionConfig.configPath;
  const watcher = new ConfigWatcher(watchPath, async content => {
    let candidate: SessionConfig;
    let merged: SessionConfig;
    try {
      const nextFileArgs = parseConfigFile(watchPath, content, {strict: true});
      candidate = sessionConfig.withFileArgs(nextFileArgs);
      merged = sessionConfig.mergeReloadable(candidate);
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      console.error(
        `[Daemon] 保持旧配置，热重载 ${watchPath} 失败: ${message}`,
      );
      return;
    }
    const restartRequired = sessionConfig.getRestartRequiredChanges(candidate);
    sessionConfig.commit(merged);
    options?.onReload?.(sessionConfig);
    if (restartRequired.length > 0) {
      console.warn(
        `[Daemon] 配置项 ${restartRequired.map(name => `--${String(name)}`).join(', ')} 的变更需要重启 daemon 后生效`,
      );
    }
  });
  try {
    watcher.start();
    return watcher;
  } catch (err) {
    console.warn(`[Daemon] 启动配置文件监听失败 (${watchPath}):`, err);
    watcher.dispose();
    return undefined;
  }
}

async function isSocketResponsive(socketPath: string): Promise<boolean> {
  try {
    const testSocket = net.connect(socketPath);
    await new Promise<void>((resolve, reject) => {
      const t = setTimeout(() => {
        testSocket.destroy();
        reject(new Error('timeout'));
      }, 1500);
      testSocket.once('connect', () => {
        clearTimeout(t);
        testSocket.destroy();
        resolve();
      });
      testSocket.once('error', err => {
        clearTimeout(t);
        reject(err);
      });
    });
    return true;
  } catch {
    return false;
  }
}

export async function runDaemon(plan: DaemonPlan): Promise<DaemonRunResult> {
  const version = readPackageVersion('0.0.0');
  const info = computeClientInfo(process.cwd(), version);

  // 1. 同一会话排他性防重：已有响应中 daemon 则退出，僵尸进程则清理接管
  const existing = await loadSessionFile(info, plan.session);
  if (existing && existing.entry.pid !== process.pid) {
    if (isPidAlive(existing.entry.pid)) {
      if (await isSocketResponsive(existing.entry.socketPath)) {
        console.warn(
          `[Daemon] 会话 ${plan.session} 已有活跃 daemon 进程 (pid=${existing.entry.pid}) 在运行，当前重复实例 (pid=${process.pid}) 退出`,
        );
        process.exit(0);
      }
      console.warn(
        `[Daemon] 会话 ${plan.session} 的旧 daemon 进程 (pid=${existing.entry.pid}) 无响应，清理并接管`,
      );
      killPidForce(existing.entry.pid);
      for (let i = 0; i < 20 && isPidAlive(existing.entry.pid); i++) {
        await new Promise(resolve => setTimeout(resolve, 100));
      }
    }
    await deleteSessionFile(existing).catch(() => undefined);
  }

  const startedAt = Date.now();
  const sessionConfig = seedConfig(plan);
  const state: {
    sessionFile?: SessionFile;
    handle?: DaemonHandle;
    preserveFiles?: boolean;
    idleController?: IdleTimeoutController;
    socketWatchdog?: SocketWatchdog;
  } = {};
  const configWatcher = startDaemonConfigWatcher(sessionConfig, {
    onReload: cfg => {
      state.idleController?.updateTimeout(
        cfg.resolved.idleTimeoutMs ?? DEFAULT_IDLE_TIMEOUT_MS,
      );
    },
  });

  // 2. 直接构造两层聚合根 SessionContext（显式注入 SessionConfig 与自动连接策略）
  const session = new SessionContext({
    sessionConfig,
    autoConnectBrowser: true,
  });
  await session.init();

  const toolExecutor = new ToolExecutor({session});
  await ensureToolsMeta().catch(err =>
    console.warn('[Daemon] ensureToolsMeta 失败:', err),
  );

  const jobStore = new JobStore();
  const wsHub = new WsHub();

  const unsubscribeToolInvoke = subscribeToolInvokeEvents(
    session.eventBus,
    event => {
      wsHub.broadcast('tool.invoke', event);
    },
  );
  const hookStore = session.getHookManager().getHookStore();
  const onSampleListener = (hookId: string, sample: unknown) => {
    wsHub.broadcast(
      'hook.sample',
      {hookId, ...(sample as object)},
      sub => !sub.filter?.hookId || sub.filter.hookId === hookId,
    );
  };
  hookStore.events.on('sample', onSampleListener);

  const socketPath = makePipePath(
    info.socketDirHash ?? info.workspaceDirHash,
    plan.session,
  );
  async function closeServer(): Promise<void> {
    state.idleController?.dispose();
    state.socketWatchdog?.dispose();
    configWatcher?.dispose();
    unsubscribeToolInvoke();
    hookStore.events.off('sample', onSampleListener);
    if (!state.preserveFiles && state.sessionFile) {
      await deleteSessionFile(state.sessionFile).catch(() => undefined);
      state.sessionFile = undefined;
    }
    await state.handle
      ?.close({unlinkSocket: !state.preserveFiles})
      .catch(() => undefined);
  }
  let closing: Promise<void> | undefined;
  const stop = () => (closing ??= closeServer());
  const gracefulShutdown = createGracefulShutdown({
    contextProvider: session,
    beforeDispose: stop,
  });

  state.idleController = new IdleTimeoutController({
    timeoutMs: sessionConfig.resolved.idleTimeoutMs ?? DEFAULT_IDLE_TIMEOUT_MS,
    isBusy: () => {
      const activity = session.activityCoordinator.getState();
      return (
        activity.activeTools > 0 ||
        activity.browserOperation !== undefined ||
        jobStore.hasActiveJobs() ||
        wsHub.hasActiveSubscribers() ||
        session.hasPausedDebugger() ||
        session.hasActiveScreenRecording()
      );
    },
    onIdle: () => gracefulShutdown('idle-timeout'),
  });

  state.handle = await startDaemonServer(
    {
      sessionName: plan.session,
      version,
      startedAt,
      contextProvider: session,
      sessionConfig,
      toolExecutor,
      jobStore,
      wsHub,
      listToolsMeta: getAllToolsMeta,
      getToolMeta,
      onStop: () => gracefulShutdown('stop'),
      onActivity: () => state.idleController?.touch(),
    },
    socketPath,
  );

  // 监听成功之后写 session 文件，防止注册表指向未监听的管道
  state.sessionFile = await saveSessionFile(info, {
    name: plan.session,
    version,
    protocol: PROTOCOL_VERSION,
    timestamp: Date.now(),
    socketPath,
    pid: process.pid,
    workspaceDir: info.workspaceDir,
  });

  state.idleController.start();
  state.socketWatchdog = new SocketWatchdog({
    socketPath,
    onSocketGone: () => {
      state.preserveFiles = true;
      state.sessionFile = undefined;
      void gracefulShutdown('socket-gone');
    },
  });
  await state.socketWatchdog.start();

  // 就绪通知（兼容既有测试与外部脚本监听）
  console.log(`Daemon listening on ${socketPath}`);

  // ADR-0004：远程目标在 IPC 就绪后主动连接，授权等待期间仍可接收请求。
  const target = sessionConfig.toBrowserManagerConfig();
  if (
    !plan.browserConnectViaIpc &&
    getBrowserConnectionMode(target) !== 'launch'
  ) {
    void session.connectBrowser(target).catch(err => {
      console.warn('[Daemon] 自动连接浏览器失败:', err);
    });
  }

  process.on('SIGINT', () => void gracefulShutdown('SIGINT'));
  process.on('SIGTERM', () => void gracefulShutdown('SIGTERM'));
  process.on('exit', () => {
    if (state.sessionFile?.file && existsSync(state.sessionFile.file)) {
      try {
        rmSync(state.sessionFile.file, {force: true});
      } catch {
        // 忽略退出清理错误
      }
    }
  });

  return {handle: state.handle!, stop};
}
