/**
 * @license
 * Copyright 2026 Browser-CLI
 * SPDX-License-Identifier: Apache-2.0
 */

import assert from 'node:assert/strict';
import {describe, it} from 'node:test';

import {uploadFile} from '../../../../src/tools/input.js';
import {ErrorCodes, ToolError} from '../../../../src/utils/errors.js';
import {
  fakeCdpDomClient,
  fakeDomNode,
  swappingLocator,
} from '../../helpers/fakeDomNode.js';

interface HarnessOptions {
  nativeError?: Error;
  fileChooserError?: Error;
  cdpQueryNodeId?: number;
  cdpError?: Error;
  evaluateError?: Error;
}

function makeHarness(options: HarnessOptions = {}) {
  const cdpCalls: Array<{method: string; params?: unknown}> = [];
  const probeAttrs: Record<string, string> = {};
  let nativeCalled = false;
  let fileChooserCalled = false;
  let fileChooserFiles: string | string[] | undefined;
  let clickCalled = false;

  const mockCdpClient = {
    send: async (method: string, params?: unknown) => {
      cdpCalls.push({method, params});
      if (options.cdpError) throw options.cdpError;
      switch (method) {
        case 'DOM.enable':
          return {};
        case 'DOM.getDocument':
          return {root: {nodeId: 1}};
        case 'DOM.querySelector':
          return {nodeId: options.cdpQueryNodeId ?? 42};
        case 'DOM.setFileInputFiles':
          return {};
        default:
          throw new Error(`Unexpected CDP method: ${method}`);
      }
    },
    detach: async () => undefined,
  };

  const mockFileChooser = {
    setFiles: async (files: string | string[]) => {
      fileChooserFiles = files;
    },
  };

  const probeNode = {
    setAttribute: (attr: string, value: string) => {
      probeAttrs[attr] = value;
    },
    removeAttribute: (attr: string) => {
      delete probeAttrs[attr];
    },
  };
  let disposed = 0;
  const mockElement = {
    elementHandle: async () => ({
      evaluate: async (
        fn: (node: unknown, arg: unknown) => unknown,
        arg: unknown,
      ) => {
        if (options.evaluateError) throw options.evaluateError;
        return fn(probeNode, arg);
      },
      dispose: async () => {
        disposed += 1;
      },
    }),
  };

  const mockLocator = {
    setInputFiles: async (_filePath: string) => {
      nativeCalled = true;
      if (options.nativeError) throw options.nativeError;
    },
    click: async () => {
      clickCalled = true;
    },
    first: () => mockElement,
  };

  const mockPage = {
    context: () => ({
      newCDPSession: async () => mockCdpClient,
    }),
    locator: () => mockLocator,
    waitForEvent: async (event: string) => {
      if (event === 'filechooser') {
        fileChooserCalled = true;
        if (options.fileChooserError) throw options.fileChooserError;
        return mockFileChooser;
      }
      throw new Error(`Unexpected event: ${event}`);
    },
  };

  const mockFrame = {
    locator: () => mockLocator,
    page: () => mockPage,
  };

  let content: Record<string, unknown> | undefined;
  const response = {
    setStructuredContent: (val: Record<string, unknown>) => {
      content = val;
    },
  };

  return {
    page: {rawPage: mockPage, getSelectedFrameOrNull: () => mockFrame},
    response,
    getContent: () => content,
    cdpCalls,
    probeAttrs,
    get disposed() {
      return disposed;
    },
    get nativeCalled() {
      return nativeCalled;
    },
    get fileChooserCalled() {
      return fileChooserCalled;
    },
    get fileChooserFiles() {
      return fileChooserFiles;
    },
    get clickCalled() {
      return clickCalled;
    },
  };
}

describe('upload_file', () => {
  it('throws FRAME_REQUIRED when no frame is selected', async () => {
    const harness = makeHarness();
    const pageWithoutFrame = {
      getSelectedFrameOrNull: () => null,
    };

    await assert.rejects(
      () =>
        uploadFile.handler(
          {
            page: pageWithoutFrame,
            params: {selector: '#file-input', filePath: '/path/to/test.txt'},
          } as never,
          harness.response as never,
          {} as never,
        ),
      (error: unknown) => {
        assert.ok(error instanceof ToolError);
        assert.equal(error.code, ErrorCodes.FRAME_REQUIRED);
        assert.equal(error.message, '当前没有活动的页面');
        return true;
      },
    );
  });

  it('succeeds via native Playwright setInputFiles (strategy: native)', async () => {
    const harness = makeHarness();

    await uploadFile.handler(
      {
        page: harness.page,
        params: {selector: '#file-input', filePath: '/path/to/test.txt'},
      } as never,
      harness.response as never,
      {} as never,
    );

    const content = harness.getContent();
    assert.equal(harness.nativeCalled, true);
    assert.equal(harness.fileChooserCalled, false);
    assert.equal(harness.cdpCalls.length, 0);
    assert.equal(content?.success, true);
    assert.equal(content?.strategy, undefined);
    assert.equal(
      (content?.data as Record<string, unknown>)?.strategy,
      'native',
    );
  });

  it('falls back to filechooser event when native fails (strategy: filechooser)', async () => {
    const harness = makeHarness({
      nativeError: new Error('Node is not an HTMLInputElement'),
    });

    await uploadFile.handler(
      {
        page: harness.page,
        params: {selector: '#file-input', filePath: '/path/to/test.txt'},
      } as never,
      harness.response as never,
      {} as never,
    );

    const content = harness.getContent();
    assert.equal(harness.nativeCalled, true);
    assert.equal(harness.fileChooserCalled, true);
    assert.equal(harness.clickCalled, true);
    assert.equal(harness.fileChooserFiles, '/path/to/test.txt');
    assert.equal(harness.cdpCalls.length, 0);
    assert.equal(content?.success, true);
    assert.equal(content?.strategy, undefined);
    assert.equal(
      (content?.data as Record<string, unknown>)?.strategy,
      'filechooser',
    );
  });

  it('falls back to CDP DOM.setFileInputFiles when native and filechooser fail (strategy: cdp)', async () => {
    const harness = makeHarness({
      nativeError: new Error('Node is not an HTMLInputElement'),
      fileChooserError: new Error(
        'Timeout 3000ms exceeded waiting for event filechooser',
      ),
    });

    await uploadFile.handler(
      {
        page: harness.page,
        params: {selector: '#file-input', filePath: '/path/to/test.txt'},
      } as never,
      harness.response as never,
      {} as never,
    );

    const content = harness.getContent();
    assert.equal(harness.nativeCalled, true);
    assert.equal(harness.fileChooserCalled, true);
    assert.equal(content?.success, true);
    assert.equal(content?.strategy, undefined);
    assert.equal((content?.data as Record<string, unknown>)?.strategy, 'cdp');

    const setFilesCall = harness.cdpCalls.find(
      c => c.method === 'DOM.setFileInputFiles',
    );
    assert.deepEqual(setFilesCall?.params, {
      nodeId: 42,
      files: ['/path/to/test.txt'],
    });
    assert.deepEqual(harness.probeAttrs, {});
    assert.equal(harness.disposed, 1);
  });

  it('throws immediately without fallback when locator is ambiguous', async () => {
    const harness = makeHarness({
      nativeError: new Error(
        'strict mode violation: locator("#file-input") resolved to 2 elements:',
      ),
    });

    await assert.rejects(
      () =>
        uploadFile.handler(
          {
            page: harness.page,
            params: {selector: '#file-input', filePath: '/path/to/test.txt'},
          } as never,
          harness.response as never,
          {} as never,
        ),
      (error: unknown) => {
        assert.ok(error instanceof ToolError);
        assert.equal(error.code, ErrorCodes.ELEMENT_LOCATOR_AMBIGUOUS);
        return true;
      },
    );

    assert.equal(harness.nativeCalled, true);
    assert.equal(harness.fileChooserCalled, false);
    assert.equal(harness.cdpCalls.length, 0);
  });

  it('throws structured ToolError when all three levels fail', async () => {
    const harness = makeHarness({
      nativeError: new Error('native failed'),
      fileChooserError: new Error('filechooser timed out'),
      cdpError: new Error('CDP DOM.setFileInputFiles failed'),
    });

    await assert.rejects(
      () =>
        uploadFile.handler(
          {
            page: harness.page,
            params: {selector: '#file-input', filePath: '/path/to/test.txt'},
          } as never,
          harness.response as never,
          {} as never,
        ),
      (error: unknown) => {
        assert.ok(error instanceof ToolError);
        assert.equal(error.code, ErrorCodes.RUNTIME);
        assert.deepEqual(error.details, {
          native: 'native failed',
          filechooser: 'filechooser timed out',
          cdp: 'CDP DOM.setFileInputFiles failed',
        });
        return true;
      },
    );

    // Ensure it never returns success: false
    assert.equal(harness.getContent(), undefined);
  });

  it('cleans the probe from the original node when the locator re-resolves mid-probe', async () => {
    const original = fakeDomNode('A');
    const replacement = fakeDomNode('B');
    const swapping = swappingLocator(original, replacement);
    const {calls, client} = fakeCdpDomClient({nodeId: 42});
    const locator = {
      ...swapping,
      setInputFiles: async () => {
        throw new Error('Node is not an HTMLInputElement');
      },
      click: async () => undefined,
    };
    const page = {
      context: () => ({newCDPSession: async () => client}),
      waitForEvent: async () => {
        throw new Error(
          'Timeout 3000ms exceeded waiting for event filechooser',
        );
      },
    };
    let content: Record<string, unknown> | undefined;

    await uploadFile.handler(
      {
        page: {
          rawPage: page,
          getSelectedFrameOrNull: () => ({
            locator: () => locator,
            page: () => page,
          }),
        },
        params: {selector: '#file-input', filePath: '/tmp/a.txt'},
      } as never,
      {
        setStructuredContent: (v: Record<string, unknown>) => (content = v),
      } as never,
      {} as never,
    );

    assert.equal((content?.data as {strategy?: string})?.strategy, 'cdp');
    assert.deepEqual([...original.attrs.keys()], [], 'probe left on node A');
    assert.deepEqual([...replacement.attrs.keys()], [], 'node B touched');
    assert.equal(original.disposed, 1);
    const query = calls.find(c => c.method === 'DOM.querySelector');
    assert.match(
      String(query?.params?.selector),
      /^\[data-pcli-[a-z-]+-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\]$/,
    );
  });
});
