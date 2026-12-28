/**
 * @license
 * Copyright 2026 Browser-CLI
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Daemon 模式 argv 解析（纯函数）：
 * 仅消费 daemon 进程级启动令牌，
 * 其余参数原样放入 `plan.spawnFlags` 交由 `SessionConfig` 统一解析。
 */

export const BROWSER_CONNECT_VIA_IPC = '--browser-connect-via-ipc';

export interface DaemonPlan {
  daemon: boolean;
  /** CLI spawn 时必带；手动起的 daemon 没有该标记（stop --all 靠它识别）。 */
  browsercliDaemon: boolean;
  /** start 将通过 browser.connect 传入完整补丁，禁止同时发起后台自动连接。 */
  browserConnectViaIpc: boolean;
  session: string;
  noConsole: boolean;
  consolePort?: number;
  /** 去掉 daemon 专属 token 后的剩余参数，供 SessionConfig 消费 */
  spawnFlags: string[];
}

function flagName(arg: string): string {
  return arg.split('=')[0];
}

export function buildDaemonArgPlan(argv: readonly string[]): DaemonPlan {
  let daemon = false;
  let browsercliDaemon = false;
  let browserConnectViaIpc = false;
  let noConsole = false;
  let session: string | undefined;
  let consolePort: number | undefined;
  const spawnFlags: string[] = [];

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--daemon') {
      daemon = true;
      continue;
    }
    if (arg === '--browsercli-daemon' || arg === '--proxycli-daemon') {
      browsercliDaemon = true;
      continue;
    }
    if (arg === BROWSER_CONNECT_VIA_IPC) {
      browserConnectViaIpc = true;
      continue;
    }
    const name = flagName(arg);
    if (name === '--session') {
      session = arg.includes('=') ? arg.slice('--session='.length) : argv[++i];
      continue;
    }
    if (name === '--console-port') {
      const raw = arg.includes('=')
        ? arg.slice('--console-port='.length)
        : argv[++i];
      const port = Number.parseInt(raw ?? '', 10);
      if (Number.isInteger(port) && port > 0 && port <= 65_535) {
        consolePort = port;
      }
      continue;
    }
    if (arg === '--no-console') {
      noConsole = true;
      continue;
    }
    spawnFlags.push(arg);
  }

  return {
    daemon,
    browsercliDaemon,
    browserConnectViaIpc,
    session:
      session ||
      process.env.BROWSERCLI_SESSION ||
      process.env.PROXYCLI_SESSION ||
      'default',
    noConsole,
    consolePort,
    spawnFlags,
  };
}
