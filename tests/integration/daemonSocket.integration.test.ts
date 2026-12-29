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
import {execFile, execFileSync, spawn} from 'node:child_process';
import {once} from 'node:events';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import {after, before, describe, it} from 'node:test';
import {fileURLToPath} from 'node:url';
import {promisify} from 'node:util';

import {runCli as invokeCli} from '../../src/cli/cli.js';
import {DaemonConnection} from '../../src/cli/daemonClient.js';
import {makePipePath} from '../../src/ipc/registry.js';
import {SocketConnection} from '../../src/ipc/socketConnection.js';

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

function findSessionRecord(
  daemonDir: string,
): {file: string; config: SessionConfig} | undefined {
  if (!fs.existsSync(daemonDir)) return undefined;
  for (const dirEntry of fs.readdirSync(daemonDir, {withFileTypes: true})) {
    if (!dirEntry.isDirectory()) continue;
    const file = path.join(daemonDir, dirEntry.name, `${SESSION_NAME}.session`);
    if (!fs.existsSync(file)) continue;
    return {
      file,
      config: JSON.parse(fs.readFileSync(file, 'utf-8')) as SessionConfig,
    };
  }
  return undefined;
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

  function runCli(
    args: string[],
    env = cliEnv,
  ): {stdout: string; stderr: string} {
    const stdout = execFileSync(process.execPath, [cliBin, ...args], {
      cwd: workspace,
      env,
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

  it('rejects conflicting browser targets before starting or replacing a daemon', t => {
    const rejectStart = () => {
      const {status, output} = runCliFailure([
        `-s=${SESSION_NAME}`,
        'start',
        '--browser-url=http://127.0.0.1:1',
        '--channel=chrome',
      ]);
      assert.equal(status, 1);
      assert.match(output, /mutually exclusive/);
    };
    rejectStart();
    assert.equal(findSession(daemonDir), undefined);
    runCli([`-s=${SESSION_NAME}`, 'start']);
    t.after(() => {
      runCli([`-s=${SESSION_NAME}`, 'stop']);
    });
    const session = findSession(daemonDir);
    assert.ok(session);
    rejectStart();
    assert.equal(findSession(daemonDir)?.pid, session.pid);
    assert.ok(isProcessAlive(session.pid));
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
    runCli([`-s=${SESSION_NAME}`, 'start', '--config', config], {
      ...cliEnv,
      BROWSER_AUTO_CONNECT: undefined,
      BROWSER_CHANNEL: undefined,
      BROWSER_EXECUTABLE_PATH: undefined,
      BROWSER_URL: undefined,
      BROWSER_WS_ENDPOINT: undefined,
      REMOTE_DEBUGGING_URL: undefined,
    });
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
      for (const method of ['hello', 'status']) {
        const status = await client.request<{pid: number; args: string[]}>(
          method,
          undefined,
          2000,
        );
        assert.equal(status.pid, session.pid);
        assert.ok(
          !status.args.join(' ').includes(config),
          'startup configuration path leaked',
        );
      }
    } finally {
      client.close();
      response.end('{}');
    }
  });

  for (const force of [false, true]) {
    it(`attempts one remote connection on fast failure (force=${force})`, async t => {
      let attempts = 0;
      const server = http.createServer((_request, response) => {
        attempts++;
        response.writeHead(403).end();
      });
      server.listen(0, '127.0.0.1');
      await once(server, 'listening');
      t.after(() => {
        server.close();
        runCli([`-s=${SESSION_NAME}`, 'stop']);
      });
      const address = server.address();
      assert.ok(address && typeof address !== 'string');
      const endpoint = `ws://127.0.0.1:${address.port}/browser`;
      const flag = force ? '--force' : `--ws-endpoint=${endpoint}`;
      await assert.rejects(
        promisify(execFile)(
          process.execPath,
          [cliBin, `-s=${SESSION_NAME}`, 'start', flag],
          {
            cwd: workspace,
            env: {...cliEnv, BROWSER_WS_ENDPOINT: force ? endpoint : undefined},
            timeout: 15000,
          },
        ),
        /BROWSER_CONNECT_FAILED/,
      );
      assert.equal(attempts, 1);
    });
  }

  it(
    'stop --all kills the listed daemon without an RPC',
    {skip: process.platform === 'win32'},
    async t => {
      const child = spawn(process.execPath, ['-e', 'process.stdin.resume()']);
      t.after(() => {
        child.kill('SIGKILL');
      });
      const exit = once(child, 'exit');
      // 隔离进程列表，CLI 只能发现本测试启动的子进程。
      fs.writeFileSync(
        path.join(tmpRoot, 'ps'),
        `#!/bin/sh\necho "${child.pid} node --browsercli-daemon"\n`,
        {mode: 0o700},
      );
      const result = execFileSync(
        process.execPath,
        [cliBin, 'stop', '--all', '--json'],
        {
          cwd: workspace,
          env: {...cliEnv, PATH: tmpRoot},
          encoding: 'utf8',
        },
      );
      assert.deepEqual(JSON.parse(result).killed, [child.pid]);
      assert.deepEqual(await exit, [null, 'SIGKILL']);
    },
  );

  for (const hangs of [false, true]) {
    it(
      hangs
        ? 'stop forces exit at 10s'
        : 'stop allows 9s of cleanup after IPC closes',
      async t => {
        const socketPath = makePipePath('shutdown', String(process.pid));
        const server = net.createServer(raw => {
          const conn = new SocketConnection(raw);
          conn.onmessage = message => {
            assert.equal(message['method'], 'stop');
            void conn.send({id: message['id'], result: 'ok'});
          };
        });
        server.listen(socketPath);
        await once(server, 'listening');
        const child = spawn(process.execPath, ['-e', 'process.stdin.resume()']);
        t.after(() => {
          server.close();
          child.kill('SIGKILL');
        });
        const exit = once(child, 'exit');
        const file = path.join(tmpRoot, 'slow.session');
        fs.writeFileSync(
          file,
          JSON.stringify({name: 'slow', socketPath, pid: child.pid}),
        );
        t.mock.timers.enable({apis: ['Date', 'setTimeout']});
        const connected = once(server, 'connection');
        const stopping = invokeCli(['-s=slow', 'stop'], {daemonDir: tmpRoot});
        const [socket] = await connected;
        await once(socket, 'close');
        for (
          let elapsed = 100;
          elapsed <= (hangs ? 10_000 : 9000);
          elapsed += 100
        ) {
          t.mock.timers.tick(100);
          await Promise.resolve();
        }
        if (!hangs) child.stdin.end();
        const [code, signal] = await exit;
        if (hangs) {
          assert.ok(signal === 'SIGKILL' || code === 1);
        } else {
          assert.equal(code, 0);
          t.mock.timers.tick(100);
        }
        assert.equal(await stopping, 0);
        assert.ok(!fs.existsSync(file));
      },
    );
  }

  it(
    'POSIX socket deletion triggers daemon self-exit',
    {skip: process.platform === 'win32'},
    async t => {
      runCli([`-s=${SESSION_NAME}`, 'start']);
      const record = await waitFor(() => findSessionRecord(daemonDir), 15_000);
      t.after(() => {
        try {
          process.kill(record.config.pid, 'SIGKILL');
        } catch {
          // already exited
        }
        fs.rmSync(record.file, {force: true});
      });

      assert.ok(isProcessAlive(record.config.pid));
      fs.unlinkSync(record.config.socketPath);

      await waitFor(
        () => (!isProcessAlive(record.config.pid) ? true : undefined),
        10_000,
      );
    },
  );

  it(
    'POSIX socket and session replacement causes old daemon to exit without deleting new socket or session file',
    {skip: process.platform === 'win32'},
    async t => {
      runCli([`-s=${SESSION_NAME}`, 'start']);
      const record = await waitFor(() => findSessionRecord(daemonDir), 15_000);
      const {socketPath, pid: oldPid} = record.config;
      const replacementPid = 999_999;

      const replacementServer = net.createServer(raw => {
        const conn = new SocketConnection(raw);
        conn.onmessage = message => {
          if (message['method'] === 'hello') {
            void conn.send({
              id: message['id'],
              result: {pid: replacementPid},
            });
          }
        };
      });
      t.after(async () => {
        try {
          process.kill(oldPid, 'SIGKILL');
        } catch {
          // already exited
        }
        if (replacementServer.listening) {
          await new Promise<void>(resolve =>
            replacementServer.close(() => resolve()),
          );
        }
        fs.rmSync(socketPath, {force: true});
        fs.rmSync(record.file, {force: true});
      });

      // Replace the Unix socket and overwrite the session file with a new daemon
      fs.unlinkSync(socketPath);
      replacementServer.listen(socketPath);
      await once(replacementServer, 'listening');

      fs.writeFileSync(
        record.file,
        JSON.stringify({...record.config, pid: replacementPid}),
        'utf-8',
      );

      // Old daemon must detect inode change and self-exit
      await waitFor(() => (!isProcessAlive(oldPid) ? true : undefined), 10_000);
      // Give sync process.on('exit') hook a beat to settle if anything raced
      await new Promise(resolve => setTimeout(resolve, 150));

      // Replacement session file must remain intact with replacementPid
      assert.ok(
        fs.existsSync(record.file),
        'replacement session file must not be deleted by old daemon',
      );
      const persisted = JSON.parse(
        fs.readFileSync(record.file, 'utf-8'),
      ) as SessionConfig;
      assert.equal(persisted.pid, replacementPid);

      // Replacement Unix socket must remain intact and connectable
      assert.ok(
        fs.existsSync(socketPath),
        'replacement Unix socket must not be unlinked by old daemon',
      );
      const client = await DaemonConnection.connect(socketPath);
      try {
        const hello = await client.request<{pid: number}>(
          'hello',
          undefined,
          2000,
        );
        assert.equal(hello.pid, replacementPid);
      } finally {
        client.close();
      }
    },
  );

  it('browser disconnect keeps DaemonSession alive and responsive', async t => {
    runCli([`-s=${SESSION_NAME}`, 'start']);
    const record = await waitFor(() => findSessionRecord(daemonDir), 15_000);
    t.after(() => {
      try {
        runCli([`-s=${SESSION_NAME}`, 'stop']);
      } catch {
        try {
          process.kill(record.config.pid, 'SIGKILL');
        } catch {
          // already exited
        }
      }
      fs.rmSync(record.file, {force: true});
    });

    const client = await DaemonConnection.connect(record.config.socketPath);
    try {
      await client.request('browser.disconnect', {body: {force: true}}, 5000);
      await new Promise(resolve => setTimeout(resolve, 200));
      assert.ok(isProcessAlive(record.config.pid));
      const hello = await client.request<{pid: number}>(
        'hello',
        undefined,
        2000,
      );
      assert.equal(hello.pid, record.config.pid);
    } finally {
      client.close();
    }
  });

  it('idle timeout causes DaemonSession to self-exit and clean up session file', async t => {
    runCli([`-s=${SESSION_NAME}`, 'start', '--idle-timeout-ms=500']);
    const record = await waitFor(() => findSessionRecord(daemonDir), 15_000);
    t.after(() => {
      try {
        process.kill(record.config.pid, 'SIGKILL');
      } catch {
        // already exited
      }
      fs.rmSync(record.file, {force: true});
    });

    await waitFor(
      () =>
        !isProcessAlive(record.config.pid) && !fs.existsSync(record.file)
          ? true
          : undefined,
      10_000,
    );
  });
});
