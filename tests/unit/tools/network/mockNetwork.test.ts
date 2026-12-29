/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import {createFakeBrowserPage} from '../../helpers/fakeBrowserFixtures.js';
import assert from 'node:assert/strict';
import {
  link,
  mkdtemp,
  readFile,
  rm,
  symlink,
  writeFile,
} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {after, before, describe, it} from 'node:test';

import {NetworkMockManager} from '../../../../src/modules/network/NetworkMockManager.js';
import {NetworkModule} from '../../../../src/modules/network/NetworkModule.js';
import type {NetworkPageServices} from '../../../../src/modules/network/NetworkTypes.js';
import {mockNetwork} from '../../../../src/tools/network.js';
import {removeNetworkMock} from '../../../../src/tools/network.js';
import {ErrorCodes, ToolError} from '../../../../src/utils/errors.js';
import {ToolResponseAccumulator} from '../../../../src/worker/ToolResponse.js';

describe('mock_network, remove_network_mock & request/response file paths', () => {
  let tmpDir: string;

  before(async () => {
    tmpDir = await mkdtemp(path.join(tmpdir(), 'mockNetwork-test-'));
  });

  after(async () => {
    await rm(tmpDir, {recursive: true, force: true});
  });

  it('rejects conflicting body + upstream on mock_network', async () => {
    const response = new ToolResponseAccumulator();
    await assert.rejects(
      mockNetwork.handler(
        {
          page: {} as never,
          params: {
            route: 'https://example.com/*',
            body: './a.json',
            upstream: 'https://localhost:3000/mock',
          },
        },
        response,
        {} as never,
      ),
      (err: unknown) =>
        err instanceof ToolError && err.code === ErrorCodes.VALIDATION,
    );
  });

  it('lists existing mocks when no action params are provided', async () => {
    const response = new ToolResponseAccumulator();
    await mockNetwork.handler(
      {
        page: {
          mockNetwork: async () => {
            throw new Error('should not be called when listing');
          },
          listNetworkMocks: () => [
            {
              id: 1,
              urlPattern: 'https://example.com/api/*',
              kind: 'upstream',
              upstreamUrl: 'https://httpbin.org/get',
              diagnostics: {hits: 0, errors: 0, navigations: 0},
            },
          ],
        } as never,
        params: {route: 'https://example.com/api/*'},
      },
      response,
      {} as never,
    );
    const data = (
      response.toJSON().structuredContent as Record<string, unknown>
    ).data as Record<string, unknown>;
    assert.equal((data.mocks as unknown[]).length, 1);
  });

  it('manages add/update/list/remove lifecycle in NetworkMockManager', async () => {
    const routes: Array<{url: unknown; handler: unknown}> = [];
    const unroutes: unknown[] = [];
    const fakePage = createFakeBrowserPage({
      route: async (url: unknown, handler: unknown) => {
        routes.push({url, handler});
      },
      unroute: async (url: unknown) => {
        unroutes.push(url);
      },
    });
    const manager = new NetworkMockManager(fakePage as never);

    const created = await manager.mock({
      urlPattern: 'https://api.example.com/*',
      resourceType: 'fetch',
      kind: 'upstream',
      upstreamUrl: 'https://localhost:9000/proxy',
    });
    assert.equal(created.id, 1);
    assert.equal(routes.length, 1);

    const localBodyFile = path.join(tmpDir, 'payload.json');
    await writeFile(localBodyFile, '{"ok":true}', 'utf-8');

    const updated = await manager.mock({
      urlPattern: 'https://api.example.com/*',
      resourceType: 'fetch',
      kind: 'file',
      responseFilePath: localBodyFile,
      loadResponseFile: async () =>
        new Uint8Array(await readFile(localBodyFile)),
    });
    assert.equal(updated.id, 1);
    assert.equal(updated.kind, 'file');
    assert.equal(manager.list().length, 1);

    const removed = await manager.remove({
      urlPattern: 'https://api.example.com/*',
      resourceType: 'fetch',
    });
    assert.equal(removed, 1);
    assert.equal(manager.list().length, 0);
    assert.equal(unroutes.length, 1);
  });

  it('remove_network_mock returns removed count', async () => {
    const response = new ToolResponseAccumulator();
    await removeNetworkMock.handler(
      {
        page: {removeNetworkMocks: async () => 2} as never,
        params: {route: 'https://api.example.com/*'},
      },
      response,
      {} as never,
    );
    const data = (
      response.toJSON().structuredContent as Record<string, unknown>
    ).data as Record<string, unknown>;
    assert.equal(data.removedCount, 2);
  });

  function createNetworkModule() {
    const request = {
      url: () => 'https://api.example.com/submit',
      method: () => 'POST',
      resourceType: () => 'xhr',
      postData: () => '{"hello":"world"}',
      postDataBuffer: () => Buffer.from('{"hello":"world"}'),
      headers: () => ({'content-type': 'application/json'}),
      response: async () => ({
        status: () => 200,
        statusText: () => 'OK',
        headers: () => ({'content-type': 'application/json'}),
        text: async () => '{"result":42}',
        body: async () => Buffer.from('{"result":42}'),
      }),
    };
    const services = {
      id: 'page-1',
      getNetworkRequestById: () => request as never,
      getNetworkRequestStableId: () => 5,
      getRequestInitiator: () => undefined,
      clearNetworkRequests: () => undefined,
      getWebSocketConnections: () => [],
      getWebSocketConnectionById: () => ({connection: {}, frames: []}) as never,
      getWebSocketStableId: () => 0,
    } as unknown as NetworkPageServices;
    return new NetworkModule(services);
  }

  it('rejects conflicting request and response destinations before writing either body', async () => {
    const networkModule = createNetworkModule();
    const target = path.join(tmpDir, 'same.bin');
    const alias = path.join(tmpDir, 'alias.bin');
    await writeFile(target, 'keep');
    await link(target, alias);
    for (const destination of [
      {responseFilePath: target},
      {saveTo: target},
      {responseFilePath: tmpDir + '/./same.bin'},
      {responseFilePath: tmpDir + '/missing/../same.bin'},
      {saveTo: path.relative(process.cwd(), target)},
      {responseFilePath: alias},
    ]) {
      const result = await networkModule.getRequest({
        reqid: 5,
        requestFilePath: target,
        ...destination,
      });
      assert.equal(await readFile(target, 'utf-8'), 'keep');
      assert.equal(result.success, false);
      assert.match(result.message, /同一文件/);
    }
  });

  it('rejects a shared destination via a directory link before creating a new file', async () => {
    const directory = await mkdtemp(path.join(tmpDir, 'real-'));
    const alias = path.join(tmpDir, 'alias-dir');
    await symlink(directory, alias, 'junction');
    const target = path.join(directory, 'new.bin');
    const result = await createNetworkModule().getRequest({
      reqid: 5,
      requestFilePath: target,
      saveTo: path.join(alias, 'new.bin'),
    });
    assert.equal(result.success, false);
    assert.match(result.message, /同一文件/);
    await assert.rejects(readFile(target), {code: 'ENOENT'});
  });

  it('rejects dangling file links to the other export before creating either file', async t => {
    const dir = await mkdtemp(path.join(tmpDir, 'dangling-'));
    const target = path.join(dir, 'request.bin');
    const relativeLink = path.join(dir, 'relative.bin');
    const absoluteLink = path.join(dir, 'absolute.bin');
    const alias = path.join(tmpDir, 'dangling-dir');
    await symlink(dir, alias, 'junction');
    try {
      await symlink('request.bin', relativeLink, 'file');
      await symlink(relativeLink, absoluteLink, 'file');
    } catch (error) {
      if (process.platform === 'win32' && error.code === 'EPERM')
        return t.skip(
          'File symlinks require Windows Developer Mode or privilege',
        );
      throw error;
    }
    const cases = [
      {requestFilePath: target, responseFilePath: relativeLink},
      {requestFilePath: absoluteLink, saveTo: target},
      {requestFilePath: path.join(alias, 'request.bin'), saveTo: absoluteLink},
    ];
    if (process.platform !== 'win32') {
      const child = await mkdtemp(path.join(dir, 'child-'));
      const viaParent = path.join(tmpDir, 'via-parent.bin');
      await symlink(child, path.join(tmpDir, 'child-alias'), 'dir');
      await symlink('child-alias/../request.bin', viaParent, 'file');
      cases.push({requestFilePath: target, responseFilePath: viaParent});
    }
    for (const paths of cases) {
      const result = await createNetworkModule().getRequest({
        reqid: 5,
        ...paths,
      });
      assert.equal(result.success, false);
      assert.match(result.message, /同一文件/);
      await assert.rejects(readFile(target), {code: 'ENOENT'});
    }
  });

  it('NetworkModule.getRequest saves requestFilePath and responseFilePath independently', async () => {
    const networkModule = createNetworkModule();

    const reqFile = path.join(tmpDir, 'nested', 'req.json');
    const respFile = path.join(tmpDir, 'nested', 'resp.json');
    const result = await networkModule.getRequest({
      reqid: 5,
      requestFilePath: reqFile,
      responseFilePath: respFile,
    });
    assert.equal(result.success, true);
    assert.equal(result.data.requestSavedPath, reqFile);
    assert.equal(result.data.responseSavedPath, respFile);
    assert.equal(await readFile(reqFile, 'utf-8'), '{"hello":"world"}');
    assert.equal(await readFile(respFile, 'utf-8'), '{"result":42}');
  });

  it('preserves the existing file when raw request bytes are unavailable or incomplete', async () => {
    const target = path.join(tmpDir, 'preserve.bin');
    await writeFile(target, 'existing');
    for (const raw of [null, Buffer.from([0xff])]) {
      const request = {
        url: () => 'http://localhost/upload',
        method: () => 'POST',
        resourceType: () => 'fetch',
        postData: () => '�',
        postDataBuffer: () => raw,
        headers: () => ({'content-length': '2'}),
        response: async () => null,
      };
      const network = new NetworkModule({
        getNetworkRequestById: () => request,
        getRequestInitiator: () => undefined,
      } as unknown as NetworkPageServices);
      const result = await network.getRequest({
        reqid: 1,
        requestFilePath: target,
      });
      assert.equal(await readFile(target, 'utf-8'), 'existing');
      assert.equal(result.success, false);
      assert.match(result.message, /请求体/);
      const preview = await network.getRequest({reqid: 1});
      assert.equal(preview.data.postData, '�');
    }
  });
});
