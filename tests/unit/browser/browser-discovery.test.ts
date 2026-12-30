/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import assert from 'node:assert';
import fs from 'node:fs';
import http from 'node:http';
import type net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import {afterEach, describe, it} from 'node:test';

import {
  getDevToolsActivePortPaths,
  resolveBrowserEndpoint,
} from '../../../src/modules/browser/browser-discovery.js';

describe('resolveBrowserEndpoint', () => {
  const servers: Array<http.Server | net.Server> = [];
  afterEach(async () => {
    await Promise.all(
      servers
        .splice(0)
        .map(
          server => new Promise<void>(resolve => server.close(() => resolve())),
        ),
    );
  });
  it('normalizes explicit WebSocket endpoints and rejects malformed URLs', async () => {
    const normalized = await resolveBrowserEndpoint({
      wsEndpoint: '  ws://127.0.0.1:9222/devtools/browser/abc/  ',
    });
    assert.strictEqual(
      normalized?.endpoint,
      'ws://127.0.0.1:9222/devtools/browser/abc',
    );
    assert.strictEqual(
      await resolveBrowserEndpoint({browserURL: 'http://[bad'}),
      undefined,
    );
  });

  it('preserves the HTTP webSocketDebuggerUrl', async () => {
    const server = http.createServer((_req, res) => {
      res.statusCode = 200;
      res.setHeader('content-type', 'application/json');
      res.end(
        JSON.stringify({
          webSocketDebuggerUrl: 'ws://127.0.0.1:1/devtools/browser/from-http',
        }),
      );
    });
    servers.push(server);
    await new Promise<void>(resolve =>
      server.listen(0, '127.0.0.1', () => resolve()),
    );
    const port = (server.address() as net.AddressInfo).port;
    const result = await resolveBrowserEndpoint({
      candidates: ['http://127.0.0.1:' + port],
    });
    assert.strictEqual(result?.source, 'http-version');
    assert.strictEqual(
      result?.endpoint,
      'ws://127.0.0.1:1/devtools/browser/from-http',
    );
  });
  it('rejects an unreachable DevToolsActivePort record', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'browsercli-'));
    fs.writeFileSync(
      path.join(dir, 'DevToolsActivePort'),
      '9\\n/devtools/browser/stale\\n',
    );
    const result = await resolveBrowserEndpoint({
      browserURL: 'http://127.0.0.1:19222',
      userDataDir: dir,
    });
    assert.strictEqual(result?.source, 'browser-url-fallback');
    fs.rmSync(dir, {recursive: true, force: true});
  });
  it('reuses a live DevToolsActivePort wsPath after HTTP 404', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'browsercli-'));
    const server = http.createServer((_req, res) => {
      res.statusCode = 404;
      res.end();
    });
    servers.push(server);
    await new Promise<void>(resolve =>
      server.listen(0, '127.0.0.1', () => resolve()),
    );
    const port = (server.address() as net.AddressInfo).port;
    fs.writeFileSync(
      path.join(dir, 'DevToolsActivePort'),
      String(port) + '\n/devtools/browser/from-file\n',
    );
    const result = await resolveBrowserEndpoint({
      browserURL: 'http://127.0.0.1:' + port,
      userDataDir: dir,
    });
    assert.strictEqual(result?.source, 'devtools-active-port');
    assert.strictEqual(
      result?.wsEndpoint,
      'ws://127.0.0.1:' + port + '/devtools/browser/from-file',
    );
  });

  it('maps Windows LOCALAPPDATA to WSL paths', () => {
    const original = process.env.LOCALAPPDATA;
    process.env.LOCALAPPDATA = 'D:\\\\Users\\\\test-user\\\\AppData\\\\Local';
    try {
      assert.ok(
        getDevToolsActivePortPaths().includes(
          '/mnt/d/Users/test-user/AppData/Local/Google/Chrome/User Data/DevToolsActivePort',
        ),
      );
    } finally {
      if (original === undefined) delete process.env.LOCALAPPDATA;
      else process.env.LOCALAPPDATA = original;
    }
  });
});
