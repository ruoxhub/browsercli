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

import net from 'node:net';

import {type ConfigLocator} from '../config/ConfigLocator.js';
import {ConfigWatcher} from '../config/ConfigWatcher.js';
import {DEFAULT_IDLE_TIMEOUT_MS} from '../config/options.js';
import {parseConfigFile, SessionConfig} from '../config/SessionConfig.js';
import type {DaemonPlan} from '../ipc/daemonArgs.js';
import {
  createDaemonSessionHost,
  type DaemonSessionHost,
} from '../ipc/daemonSessionHost.js';
import {
  computeClientInfo,
  deleteSession,
  isPidAlive,
  killPidForce,
  loadSession,
  makePipePath,
  readPackageVersion,
  saveSession,
} from '../ipc/registry.js';
import {
  PROTOCOL_VERSION,
  createNetSocketTransport,
} from '../ipc/socketConnection.js';
import {SocketWatchdog} from '../ipc/socketWatchdog.js';
import {ToolManifest} from '../tools/ToolManifest.js';

import {getBrowserConnectionMode, SessionContext} from './SessionContext.js';
import {ToolExecutor} from './ToolExecutor.js';
export interface DaemonRunResult {
  handle: DaemonSessionHost;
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
  const existing = await loadSession(info.daemonDir, plan.session);
  if (existing && existing.pid !== process.pid) {
    if (isPidAlive(existing.pid)) {
      if (await isSocketResponsive(existing.socketPath)) {
        console.warn(
          `[Daemon] 会话 ${plan.session} 已有活跃 daemon 进程 (pid=${existing.pid}) 在运行，当前重复实例 (pid=${process.pid}) 退出`,
        );
        process.exit(0);
      }
      console.warn(
        `[Daemon] 会话 ${plan.session} 的旧 daemon 进程 (pid=${existing.pid}) 无响应，清理并接管`,
      );
      killPidForce(existing.pid);
      for (let i = 0; i < 20 && isPidAlive(existing.pid); i++) {
        await new Promise(resolve => setTimeout(resolve, 100));
      }
    }
    await deleteSession(info.daemonDir, plan.session, existing.pid).catch(
      () => undefined,
    );
  }

  const startedAt = Date.now();
  const sessionConfig = seedConfig(plan);
  // 2. 直接构造两层聚合根 SessionContext（显式注入 SessionConfig 与自动连接策略）
  const session = new SessionContext({
    sessionConfig,
    autoConnectBrowser: true,
  });
  await session.init();

  const toolExecutor = new ToolExecutor({session});
  const toolManifest = ToolManifest.default();

  const socketPath = makePipePath(
    info.socketDirHash ?? info.workspaceDirHash,
    plan.session,
  );
  const watchdog = new SocketWatchdog({
    socketPath,
    onSocketGone: () => {
      void handle.shutdown('socket-gone', {preserveFiles: true});
    },
  });
  const handle: DaemonSessionHost = createDaemonSessionHost(
    {
      sessionName: plan.session,
      version,
      startedAt,
      contextProvider: session,
      toolExecutor,
      listToolsMeta: () => [...toolManifest.list()],
      getToolMeta: name => toolManifest.get(name),
      beforeDispose: async preserve => {
        watchdog.dispose();
        configWatcher?.dispose();
        if (!preserve)
          await deleteSession(info.daemonDir, plan.session, process.pid);
      },
      onExit: code => process.exit(code),
    },
    createNetSocketTransport(socketPath),
  );
  const configWatcher = startDaemonConfigWatcher(sessionConfig, {
    onReload: cfg =>
      handle.updateIdleTimeout(
        cfg.resolved.idleTimeoutMs ?? DEFAULT_IDLE_TIMEOUT_MS,
      ),
  });
  await handle.start();
  // 监听成功之后写 session 文件，防止注册表指向未监听的管道
  await saveSession(info.daemonDir, {
    name: plan.session,
    version,
    protocol: PROTOCOL_VERSION,
    timestamp: Date.now(),
    socketPath,
    pid: process.pid,
    workspaceDir: info.workspaceDir,
  });

  await watchdog.start();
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

  process.on('SIGINT', () => void handle.shutdown('SIGINT'));
  process.on('SIGTERM', () => void handle.shutdown('SIGTERM'));
  return {handle, stop: () => handle.shutdown('stop')};
}
