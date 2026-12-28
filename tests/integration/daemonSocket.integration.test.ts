/**
 * @license
 * Copyright 2026 Browser-CLI
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * 端到端集成测试：真实 detached daemon（build/src/index.js --daemon）
 * + 真实 browsercli CLI（browsercli/build/bin/browsercli.js），
 * 走本地命名管道 / unix socket 的完整生命周期：
 * start → 工具调用（未知工具 / list_pages） → stop。
 */

import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {once} from 'node:events';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import {after, before, describe, it} from 'node:test';
import {fileURLToPath} from 'node:url';

import {DaemonConnection} from '../../src/cli/daemonClient.js';

const here = path.dirname(fileURLToPath(import.meta.url));
// 运行时位置：<repo>/build/tests/integration —— 上溯三级即仓库根。
const repoRoot = path.resolve(here, '../../..');
const cliBin = path.join(
  repoRoot,
  'build',
  'src',
  'cli',
  'bin',
  'browsercli.js',
);
const daemonEntry = path.join(repoRoot, 'build', 'src', 'index.js');

interface SessionConfig {
  name: string;
  version: string;
  protocol: number;
  timestamp: number;
  socketPath: string;
  pid: number;
  workspaceDir?: string;
  consolePort?: number;
}

const SESSION_NAME = 'itest';

async function waitFor<T>(
  probe: () => T | undefined,
  timeoutMs: number,
): Promise<T> {
  const start = Date.now();
  for (;;) {
    const value = probe();
    if (value !== undefined) return value;
    if (Date.now() - start > timeoutMs)
      throw new Error('timed out waiting for daemon session');
    await new Promise(resolve => setTimeout(resolve, 100));
  }
}

function findSessionFiles(daemonDir: string): SessionConfig[] {
  if (!fs.existsSync(daemonDir)) return [];
  const result: SessionConfig[] = [];
  for (const dirEntry of fs.readdirSync(daemonDir, {withFileTypes: true})) {
    if (!dirEntry.isDirectory()) continue;
    const file = path.join(daemonDir, dirEntry.name, `${SESSION_NAME}.session`);
    if (!fs.existsSync(file)) continue;
    result.push(JSON.parse(fs.readFileSync(file, 'utf-8')) as SessionConfig);
  }
  return result;
}

function findSession(daemonDir: string): SessionConfig | undefined {
  return findSessionFiles(daemonDir)[0];
}

function isProcessAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    // Windows 下对已退出但句柄未释放的 pid 可能报 EPERM/EINVAL，视为不存活不稳，
    // 这里只把明确「不存在」当死；EPERM 极少见（本进程自己 spawn 的 child）。
    return code === 'EPERM';
  }
}

describe('daemon socket end-to-end', () => {
  let tmpRoot: string;
  let workspace: string;
  let daemonDir: string;
  let cliEnv: NodeJS.ProcessEnv;
  let daemonPid: number | undefined;

  function runCli(args: string[]): {stdout: string; stderr: string} {
    const stdout = execFileSync(process.execPath, [cliBin, ...args], {
      cwd: workspace,
      env: cliEnv,
      encoding: 'utf-8',
      timeout: 120_000,
    });
    return {stdout, stderr: ''};
  }

  function runCliFailure(args: string[]): {
    status: number | null;
    output: string;
  } {
    try {
      execFileSync(process.execPath, [cliBin, ...args], {
        cwd: workspace,
        env: cliEnv,
        encoding: 'utf-8',
        timeout: 120_000,
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      return {status: 0, output: ''};
    } catch (error) {
      const err = error as {
        status?: number;
        stdout?: string | Buffer;
        stderr?: string | Buffer;
      };
      const text = (stream?: string | Buffer): string =>
        typeof stream === 'string' ? stream : (stream?.toString() ?? '');
      // axi-sdk-js 的 renderError 与正常输出同走 stdout，这里合并两个流断言。
      return {
        status: err.status ?? null,
        output: text(err.stdout) + text(err.stderr),
      };
    }
  }

  before(() => {
    tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'bcli-daemon-e2e-'));
    workspace = path.join(tmpRoot, 'ws');
    fs.mkdirSync(path.join(workspace, '.browsercli'), {recursive: true});
    daemonDir = path.join(tmpRoot, 'daemon');
    cliEnv = {
      ...process.env,
      USERPROFILE: tmpRoot,
      HOME: tmpRoot,
      BROWSERCLI_DAEMON_DIR: daemonDir,
      BROWSERCLI_ENTRY: daemonEntry,
    };
    assert.ok(
      fs.existsSync(cliBin),
      `browsercli bin missing: ${cliBin} (run npm run build first)`,
    );
    assert.ok(
      fs.existsSync(daemonEntry),
      `daemon entry missing: ${daemonEntry}`,
    );
  });

  after(() => {
    // 兜底：强杀残留 daemon，清理临时目录。
    for (const dirEntry of fs.existsSync(daemonDir)
      ? fs.readdirSync(daemonDir)
      : []) {
      const dir = path.join(daemonDir, dirEntry);
      if (!fs.statSync(dir).isDirectory()) continue;
      const sessionFile = path.join(dir, `${SESSION_NAME}.session`);
      if (!fs.existsSync(sessionFile)) continue;
      try {
        const cfg = JSON.parse(
          fs.readFileSync(sessionFile, 'utf-8'),
        ) as SessionConfig;
        process.kill(cfg.pid, 'SIGKILL');
      } catch {
        // 进程已退出 —— 兜底路径本就允许失败。
      }
    }
    fs.rmSync(tmpRoot, {recursive: true, force: true, maxRetries: 5});
  });

  it('start spawns a detached daemon and writes its session file', async () => {
    runCli([`-s=${SESSION_NAME}`, 'start']);
    const cfg = await waitFor(() => findSession(daemonDir), 15_000);
    daemonPid = cfg.pid;
    assert.equal(cfg.name, SESSION_NAME);
    assert.equal(cfg.protocol, 1);
    assert.ok(cfg.socketPath.length > 0);
  });

  it('invoking an unknown tool exits 1 with UNKNOWN_TOOL in output', () => {
    const {status, output} = runCliFailure([
      `-s=${SESSION_NAME}`,
      'no_such_tool_for_e2e',
    ]);
    assert.equal(status, 1);
    assert.match(output, /UNKNOWN_TOOL/);
  });

  it('list_pages over socket returns valid structured data', () => {
    const {stdout} = runCli([`-s=${SESSION_NAME}`, 'list_pages']);
    assert.match(stdout, /list_pages/);
  });

  it('stop removes the session file and stops the daemon process', async () => {
    assert.ok(daemonPid, 'daemon pid recorded by the start test');
    runCli([`-s=${SESSION_NAME}`, 'stop']);
    const start = Date.now();
    for (;;) {
      const still = findSession(daemonDir);
      if (!still && !isProcessAlive(daemonPid as number)) break;
      if (Date.now() - start > 5_000) {
        throw new Error(
          `daemon (pid=${daemonPid}) still alive or session file lingering after stop`,
        );
      }
      await new Promise(resolve => setTimeout(resolve, 100));
    }
  });

  it('auto-connects a configured remote target while IPC is ready, before any tool invocation', async t => {
    const server = http.createServer();
    t.after(() => {
      server.closeAllConnections();
      server.close();
    });
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const address = server.address();
    assert.ok(address && typeof address !== 'string');
    const config = path.join(workspace, 'remote.json');
    fs.writeFileSync(
      config,
      JSON.stringify({browserUrl: `http://127.0.0.1:${address.port}`}),
    );
    runCli([`-s=${SESSION_NAME}`, 'start', '--config', config]);
    t.after(() => {
      runCli([`-s=${SESSION_NAME}`, 'stop']);
    });
    const [request, response] = await once(server, 'request', {
      signal: AbortSignal.timeout(5000),
    });
    assert.equal(request.url, '/json/version');
    const session = findSession(daemonDir);
    assert.ok(session);
    const client = await DaemonConnection.connect(session.socketPath);
    try {
      const hello = await client.request<{pid: number}>(
        'hello',
        undefined,
        2000,
      );
      assert.equal(hello.pid, session.pid);
    } finally {
      client.close();
      response.end('{}');
    }
  });
});
