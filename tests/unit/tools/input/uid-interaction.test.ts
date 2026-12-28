/**
 * @license
 * Copyright 2026 Browser-CLI
 * SPDX-License-Identifier: Apache-2.0
 */

import assert from 'node:assert/strict';
import {describe, it} from 'node:test';

import {PageSnapshotManager} from '../../../../src/modules/snapshot/PageSnapshotManager.js';
import {click} from '../../../../src/tools/input.js';
import {fill} from '../../../../src/tools/input.js';
import {hover} from '../../../../src/tools/input.js';
import {
  createFakeBrowserPage,
  createFakeFrame,
  createFakeResponse,
} from '../../helpers/fakeBrowserFixtures.js';
import {createFakeCdpSession} from '../../helpers/fakeCdpSession.js';

const globalPageSnapshotManager = new PageSnapshotManager();

function createMockPageAndFrame() {
  const actions: Array<{action: string; target: string; value?: unknown}> = [];

  const mockLocator = (targetName: string) => ({
    count: async () => 1,
    click: async (opts?: unknown) => {
      actions.push({action: 'click', target: targetName, value: opts});
    },
    fill: async (val: string) => {
      actions.push({action: 'fill', target: targetName, value: val});
    },
    hover: async () => {
      actions.push({action: 'hover', target: targetName});
    },
    elementHandle: async () => ({
      evaluate: async (_fn: any) => {
        // Mock isSelect check
        return false;
      },
    }),
  });

  const cdpSession = createFakeCdpSession({
    axNodes: [
      {
        nodeId: '1',
        role: 'RootWebArea',
        name: 'App',
        backendDOMNodeId: 10,
        childIds: ['2', '3'],
      },
      {
        nodeId: '2',
        parentId: '1',
        role: 'button',
        name: 'Submit',
        backendDOMNodeId: 20,
      },
      {
        nodeId: '3',
        parentId: '1',
        role: 'textbox',
        name: 'Email',
        backendDOMNodeId: 30,
      },
    ],
    selectors: {10: '#app', 20: '#submit', 30: '#email'},
  });
  const mockPage = createFakeBrowserPage({
    context: () => ({newCDPSession: async () => cdpSession}),
    getByRole: (role: string, opts?: {name?: string}) =>
      mockLocator(`role=${role},name=${opts?.name}`),
    getByText: (text: string) => mockLocator(`text=${text}`),
    locator: (selector: string) => mockLocator(`selector=${selector}`),
  });

  const mockFrame = createFakeFrame({
    locator: (selector: string) => mockLocator(`selector=${selector}`),
    page: () => mockPage,
  });

  const targetPage = {
    rawPage: mockPage,
    getSelectedFrameOrNull: () => mockFrame,
    getLocatorByUid: async (uid: string) =>
      await globalPageSnapshotManager.getLocatorByUid(mockPage as any, uid),
  };
  return {mockPage, mockFrame, targetPage, actions};
}

function captureResponse() {
  const fixture = createFakeResponse();
  return {
    response: fixture.response,
    get content() {
      return fixture.content;
    },
    get lines() {
      return fixture.lines;
    },
  };
}

describe('UID interaction dual-mode (click, fill, hover)', () => {
  it('click works with uid after take_snapshot', async () => {
    const {mockPage, targetPage, actions} = createMockPageAndFrame();
    const snapshot = await globalPageSnapshotManager.capture(mockPage as any);
    const buttonUid = Array.from(snapshot.idToNode.entries()).find(
      ([_, n]) => n.role === 'button',
    )?.[0];
    assert.ok(buttonUid);

    const output = captureResponse();
    await click.handler(
      {page: targetPage, params: {uid: buttonUid}} as any,
      output.response as any,
      {} as never,
    );

    assert.strictEqual(output.content?.success, true);
    assert.ok(actions.some(a => a.action === 'click'));
  });

  it('click works with traditional selector without uid', async () => {
    const {targetPage, actions} = createMockPageAndFrame();
    const output = captureResponse();

    await click.handler(
      {page: targetPage, params: {selector: '#submit-btn'}} as any,
      output.response as any,
      {} as never,
    );

    assert.strictEqual(output.content?.success, true);
    assert.ok(
      actions.some(
        a => a.action === 'click' && a.target === 'selector=#submit-btn',
      ),
    );
  });

  it('click throws validation error when neither uid nor selector is provided', async () => {
    const {targetPage} = createMockPageAndFrame();
    const output = captureResponse();

    await assert.rejects(
      () =>
        click.handler(
          {page: targetPage, params: {}} as any,
          output.response as any,
          {} as never,
        ),
      {
        message: /uid 与 selector 至少需要提供一项/,
      },
    );
  });

  it('fill works with uid', async () => {
    const {mockPage, targetPage, actions} = createMockPageAndFrame();
    const snapshot = await globalPageSnapshotManager.capture(mockPage as any);
    const inputUid = Array.from(snapshot.idToNode.entries()).find(
      ([_, n]) => n.role === 'textbox',
    )?.[0];
    assert.ok(inputUid);

    const output = captureResponse();
    await fill.handler(
      {
        page: targetPage,
        params: {uid: inputUid, value: 'test@example.com'},
      } as any,
      output.response as any,
      {} as never,
    );

    assert.strictEqual(output.content?.success, true);
    assert.ok(
      actions.some(a => a.action === 'fill' && a.value === 'test@example.com'),
    );
  });

  it('hover works with uid', async () => {
    const {mockPage, targetPage, actions} = createMockPageAndFrame();
    const snapshot = await globalPageSnapshotManager.capture(mockPage as any);
    const buttonUid = Array.from(snapshot.idToNode.entries()).find(
      ([_, n]) => n.role === 'button',
    )?.[0];
    assert.ok(buttonUid);

    const output = captureResponse();
    await hover.handler(
      {page: targetPage, params: {uid: buttonUid}} as any,
      output.response as any,
      {} as never,
    );

    assert.strictEqual(output.content?.success, true);
    assert.ok(actions.some(a => a.action === 'hover'));
  });
});
