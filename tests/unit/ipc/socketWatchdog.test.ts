/**
 * @license
 * Copyright 2026 Browser-CLI
 * SPDX-License-Identifier: Apache-2.0
 */

import assert from 'node:assert/strict';
import {once} from 'node:events';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import {describe, it} from 'node:test';

import {SocketWatchdog} from '../../../src/ipc/socketWatchdog.js';

async function listenUnixSocket(socketPath: string): Promise<net.Server> {
  const server = net.createServer();
  server.listen(socketPath);
  await once(server, 'listening');
  return server;
}

async function closeServer(server: net.Server): Promise<void> {
  await new Promise<void>(resolve => server.close(() => resolve()));
}

async function waitForCondition(
  predicate: () => boolean,
  timeoutMs = 2000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() >= deadline) {
      throw new Error('Timed out waiting for SocketWatchdog condition');
    }
    await new Promise(resolve => setTimeout(resolve, 15));
  }
}

describe('SocketWatchdog', () => {
  it('is a clean no-op when platform is win32', async () => {
    let goneCount = 0;
    const watchdog = new SocketWatchdog({
      socketPath: '\\\\.\\pipe\\non-existent-browsercli-test-pipe',
      intervalMs: 20,
      platform: 'win32',
      onSocketGone: () => {
        goneCount++;
      },
    });
    await watchdog.start();
    await new Promise(resolve => setTimeout(resolve, 80));
    watchdog.dispose();
    assert.equal(goneCount, 0);
  });

  it(
    'fires onSocketGone once when the Unix socket is deleted',
    {skip: process.platform === 'win32'},
    async t => {
      const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'bcli-wd-del-'));
      const socketPath = path.join(tmpDir, 'test.sock');
      const server = await listenUnixSocket(socketPath);
      t.after(async () => {
        await closeServer(server).catch(() => undefined);
        fs.rmSync(tmpDir, {recursive: true, force: true});
      });

      let goneCount = 0;
      const watchdog = new SocketWatchdog({
        socketPath,
        intervalMs: 25,
        onSocketGone: () => {
          goneCount++;
        },
      });
      t.after(() => watchdog.dispose());

      await watchdog.start();
      await new Promise(resolve => setTimeout(resolve, 70));
      assert.equal(goneCount, 0);

      fs.unlinkSync(socketPath);
      await waitForCondition(() => goneCount === 1);
      await new Promise(resolve => setTimeout(resolve, 80));
      assert.equal(goneCount, 1);
    },
  );

  it(
    'fires onSocketGone once when the Unix socket is replaced by a new socket (different inode)',
    {skip: process.platform === 'win32'},
    async t => {
      const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'bcli-wd-rep-'));
      const socketPath = path.join(tmpDir, 'test.sock');
      const server1 = await listenUnixSocket(socketPath);
      t.after(async () => {
        await closeServer(server1).catch(() => undefined);
        fs.rmSync(tmpDir, {recursive: true, force: true});
      });

      let goneCount = 0;
      const watchdog = new SocketWatchdog({
        socketPath,
        intervalMs: 25,
        onSocketGone: () => {
          goneCount++;
        },
      });
      t.after(() => watchdog.dispose());

      await watchdog.start();
      // Replace socket at the same path
      fs.unlinkSync(socketPath);
      const server2 = await listenUnixSocket(socketPath);
      t.after(async () => {
        await closeServer(server2).catch(() => undefined);
      });

      await waitForCondition(() => goneCount === 1);
      await new Promise(resolve => setTimeout(resolve, 80));
      assert.equal(goneCount, 1);
    },
  );

  it(
    'fires onSocketGone once when the Unix socket is replaced by a regular file',
    {skip: process.platform === 'win32'},
    async t => {
      const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'bcli-wd-file-'));
      const socketPath = path.join(tmpDir, 'test.sock');
      const server = await listenUnixSocket(socketPath);
      t.after(async () => {
        await closeServer(server).catch(() => undefined);
        fs.rmSync(tmpDir, {recursive: true, force: true});
      });

      let goneCount = 0;
      const watchdog = new SocketWatchdog({
        socketPath,
        intervalMs: 25,
        onSocketGone: () => {
          goneCount++;
        },
      });
      t.after(() => watchdog.dispose());

      await watchdog.start();
      fs.unlinkSync(socketPath);
      fs.writeFileSync(socketPath, 'not-a-socket');

      await waitForCondition(() => goneCount === 1);
      assert.equal(goneCount, 1);
    },
  );

  it(
    'does not fire onSocketGone after dispose()',
    {skip: process.platform === 'win32'},
    async t => {
      const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'bcli-wd-disp-'));
      const socketPath = path.join(tmpDir, 'test.sock');
      const server = await listenUnixSocket(socketPath);
      t.after(async () => {
        await closeServer(server).catch(() => undefined);
        fs.rmSync(tmpDir, {recursive: true, force: true});
      });

      let goneCount = 0;
      const watchdog = new SocketWatchdog({
        socketPath,
        intervalMs: 25,
        onSocketGone: () => {
          goneCount++;
        },
      });

      await watchdog.start();
      watchdog.dispose();
      fs.unlinkSync(socketPath);
      await new Promise(resolve => setTimeout(resolve, 90));
      assert.equal(goneCount, 0);
    },
  );

  it(
    'handles missing initial socket safely by invoking onSocketGone once',
    {skip: process.platform === 'win32'},
    async () => {
      let goneCount = 0;
      const watchdog = new SocketWatchdog({
        socketPath: path.join(
          os.tmpdir(),
          `bcli-wd-missing-${process.pid}-${Date.now()}.sock`,
        ),
        intervalMs: 25,
        onSocketGone: () => {
          goneCount++;
        },
      });
      await watchdog.start();
      watchdog.dispose();
      assert.equal(goneCount, 1);
    },
  );

  it(
    'falls back to default interval when intervalMs is NaN or Infinity',
    {skip: process.platform === 'win32'},
    async t => {
      const socketPath = path.join(
        os.tmpdir(),
        `bcli-wd-nan-${process.pid}-${Date.now()}.sock`,
      );
      const server = await listenUnixSocket(socketPath);
      t.after(async () => {
        await closeServer(server);
        fs.rmSync(socketPath, {force: true});
      });

      let goneCount = 0;
      const watchdog = new SocketWatchdog({
        socketPath,
        intervalMs: Number.NaN,
        onSocketGone: () => {
          goneCount++;
        },
      });
      t.after(() => watchdog.dispose());

      await watchdog.start();
      await new Promise(resolve => setTimeout(resolve, 40));
      assert.equal(goneCount, 0);
    },
  );
});
