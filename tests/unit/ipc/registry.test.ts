/**
 * @license
 * Copyright 2026 Browser-CLI
 * SPDX-License-Identifier: Apache-2.0
 */

import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {describe, it} from 'node:test';

import {
  assertValidSessionName,
  computeClientInfo,
  computeWorkspaceDir,
  deleteSession,
  listSessions,
  loadSession,
  makePipePath,
  resolveSessionName,
  saveSession,
  sessionFilePath,
  type SessionRegistryEntry,
} from '../../../src/ipc/registry.js';

function tempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bcli-registry-'));
  return fs.realpathSync(dir);
}

/**
 * 造 root/x1/.../xn 深链并返回最深目录。深链保证 computeWorkspaceDir 的
 * 10 级上溯不会逃出 temp 区碰到主机上真实的 package.json / .browsercli。
 */
function deepChain(root: string, depth: number): string {
  let dir = root;
  for (let i = 0; i < depth; i++) {
    dir = path.join(dir, `x${i}`);
  }
  fs.mkdirSync(dir, {recursive: true});
  return dir;
}

function testConfig(name: string): SessionRegistryEntry {
  return {
    name,
    version: '1.0.0',
    protocol: 1,
    timestamp: Date.now(),
    socketPath: makePipePath('deadbeefdeadbeef', name),
    pid: process.pid,
  };
}

describe('computeWorkspaceDir', () => {
  it('finds the ancestor containing .browsercli', () => {
    const root = tempDir();
    const marker = path.join(root, 'a');
    const deep = path.join(marker, 'b', 'c');
    fs.mkdirSync(path.join(marker, '.browsercli'), {recursive: true});
    fs.mkdirSync(deep, {recursive: true});
    assert.equal(computeWorkspaceDir(deep), marker);
  });

  it('falls back to the package.json ancestor', () => {
    const root = tempDir();
    const pkg = path.join(root, 'pkg');
    fs.mkdirSync(pkg, {recursive: true});
    fs.writeFileSync(path.join(pkg, 'package.json'), '{}');
    // 深链 6 级：距 pkg 在 10 级上溯窗口内，同时 root 距系统盘根 >10 级，
    // 不会向上逃逸碰到主机目录
    const deep = deepChain(pkg, 6);
    assert.equal(computeWorkspaceDir(deep), pkg);
  });

  it('returns the start dir when nothing is found', () => {
    const root = tempDir();
    const deep = deepChain(root, 12);
    assert.equal(computeWorkspaceDir(deep), deep);
  });

  it('honors the PROXYCLI_WORKSPACE override', () => {
    const root = tempDir();
    const override = tempDir();
    const prev = process.env.PROXYCLI_WORKSPACE;
    process.env.PROXYCLI_WORKSPACE = override;
    try {
      const deep = deepChain(root, 3);
      assert.equal(computeWorkspaceDir(deep), path.resolve(override));
      assert.equal(
        computeClientInfo(deep).workspaceDir,
        path.resolve(override),
      );
    } finally {
      if (prev === undefined) delete process.env.PROXYCLI_WORKSPACE;
      else process.env.PROXYCLI_WORKSPACE = prev;
    }
  });
});

describe('computeClientInfo', () => {
  it('defaults to global workspaceDirHash across directories', () => {
    const d1 = tempDir();
    const d2 = tempDir();
    const info1 = computeClientInfo(d1);
    const info2 = computeClientInfo(d2);
    assert.equal(info1.workspaceDirHash, 'global');
    assert.equal(info2.workspaceDirHash, 'global');
    assert.equal(info1.daemonDir, info2.daemonDir);
  });

  it('hashes the workspace dir with sha1 when isolation is enabled', () => {
    const prev = process.env.BROWSERCLI_ISOLATE_WORKSPACE;
    process.env.BROWSERCLI_ISOLATE_WORKSPACE = 'true';
    try {
      const root = tempDir();
      fs.writeFileSync(path.join(root, 'package.json'), '{}');
      // 深链 6 级：root 在上溯 10 级窗口内
      const deep = deepChain(root, 6);
      const info = computeClientInfo(deep);
      const expected = crypto
        .createHash('sha1')
        .update(root)
        .digest('hex')
        .slice(0, 16);
      assert.equal(info.workspaceDir, root);
      assert.equal(info.workspaceDirHash, expected);
      assert.ok(info.daemonDir.endsWith(expected));
    } finally {
      if (prev === undefined) delete process.env.BROWSERCLI_ISOLATE_WORKSPACE;
      else process.env.BROWSERCLI_ISOLATE_WORKSPACE = prev;
    }
  });

  it('honors BROWSERCLI_DAEMON_DIR', () => {
    const root = tempDir();
    const override = tempDir();
    const prev = process.env.BROWSERCLI_DAEMON_DIR;
    process.env.BROWSERCLI_DAEMON_DIR = override;
    try {
      const info = computeClientInfo(root);
      assert.ok(info.daemonDir.startsWith(override));
    } finally {
      if (prev === undefined) delete process.env.BROWSERCLI_DAEMON_DIR;
      else process.env.BROWSERCLI_DAEMON_DIR = prev;
    }
  });

  it('derives an isolated socket hash for a custom daemon directory', () => {
    const root = tempDir();
    const first = tempDir();
    const second = tempDir();
    const prev = process.env.BROWSERCLI_DAEMON_DIR;
    try {
      process.env.BROWSERCLI_DAEMON_DIR = first;
      const firstInfo = computeClientInfo(root);
      process.env.BROWSERCLI_DAEMON_DIR = second;
      const secondInfo = computeClientInfo(root);
      assert.notEqual(firstInfo.socketDirHash, 'global');
      assert.notEqual(firstInfo.socketDirHash, secondInfo.socketDirHash);
    } finally {
      if (prev === undefined) delete process.env.BROWSERCLI_DAEMON_DIR;
      else process.env.BROWSERCLI_DAEMON_DIR = prev;
      fs.rmSync(root, {recursive: true, force: true});
      fs.rmSync(first, {recursive: true, force: true});
      fs.rmSync(second, {recursive: true, force: true});
    }
  });
});

describe('makePipePath', () => {
  it('uses the windows pipe form on win32, a .sock file elsewhere', () => {
    const p = makePipePath('abc123', 'default');
    if (process.platform === 'win32') {
      assert.equal(p, '\\\\.\\pipe\\browsercli-abc123-default');
    } else {
      assert.ok(p.endsWith('browsercli-abc123-default.sock'));
      assert.ok(p.startsWith(os.tmpdir()));
    }
  });
});

describe('assertValidSessionName', () => {
  it('validates session name format strictly', () => {
    assert.doesNotThrow(() => assertValidSessionName('default'));
    assert.doesNotThrow(() => assertValidSessionName('sess-01'));
    assert.throws(
      () => assertValidSessionName('../../evil'),
      /Invalid session name/,
    );
    assert.throws(
      () => assertValidSessionName('bad name'),
      /Invalid session name/,
    );
  });
});

describe('resolveSessionName', () => {
  it('prefers explicit name, then BROWSERCLI_SESSION, then default', () => {
    const prev = process.env.BROWSERCLI_SESSION;
    try {
      process.env.BROWSERCLI_SESSION = 'envx';
      assert.equal(resolveSessionName(undefined), 'envx');
      assert.equal(resolveSessionName('given'), 'given');
      delete process.env.BROWSERCLI_SESSION;
      assert.equal(resolveSessionName(undefined), 'default');
    } finally {
      if (prev !== undefined) process.env.BROWSERCLI_SESSION = prev;
    }
  });
});

describe('session file round-trip', () => {
  it('save/load/delete with list filtering non-.session files', async () => {
    const root = tempDir();
    const daemonDir = tempDir();
    const prev = process.env.BROWSERCLI_DAEMON_DIR;
    process.env.BROWSERCLI_DAEMON_DIR = daemonDir;
    try {
      const info = computeClientInfo(root);
      const config = testConfig('s1');
      await saveSession(info.daemonDir, config);
      assert.ok(sessionFilePath(info.daemonDir, 's1').endsWith('s1.session'));

      const loaded = await loadSession(info.daemonDir, 's1');
      assert.deepEqual(loaded, config);

      assert.equal(await loadSession(info.daemonDir, 'missing'), undefined);

      fs.writeFileSync(path.join(info.daemonDir, '1.err'), 'noise');
      const list = await listSessions(info.daemonDir);
      assert.equal(list.length, 1);
      assert.equal(list[0].name, 's1');

      await deleteSession(info.daemonDir, 's1', config.pid + 1);
      assert.deepEqual(await loadSession(info.daemonDir, 's1'), config);
      await deleteSession(info.daemonDir, 's1', config.pid);
      assert.equal(await loadSession(info.daemonDir, 's1'), undefined);
    } finally {
      if (prev === undefined) delete process.env.BROWSERCLI_DAEMON_DIR;
      else process.env.BROWSERCLI_DAEMON_DIR = prev;
    }
  });
});
