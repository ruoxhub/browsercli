/**
 * @license
 * Copyright 2026 Browser-CLI
 * SPDX-License-Identifier: Apache-2.0
 */

import assert from 'node:assert/strict';
import {describe, it} from 'node:test';

import {PageSnapshotManager} from '../../../../src/modules/snapshot/PageSnapshotManager.js';
import {takeSnapshot} from '../../../../src/tools/dom.js';
import {
  buildDomSnapshot,
  duplicatedIconButtonDomSpecs,
} from '../../helpers/domSnapshotFixture.js';
import {createFakeResponse} from '../../helpers/fakeBrowserFixtures.js';
import {createFakeCdpSession} from '../../helpers/fakeCdpSession.js';

const globalPageSnapshotManager = new PageSnapshotManager();

function createTargetPage(mockPage: any) {
  return {
    rawPage: mockPage,
    captureSnapshot: (options?: {
      mode?: 'ax' | 'vom';
      verbose?: boolean;
      interestingOnly?: boolean;
    }) => globalPageSnapshotManager.capture(mockPage, options),
  };
}

function captureResponse() {
  return createFakeResponse();
}

describe('takeSnapshot tool', () => {
  it('captures accessibility tree, returns formatted tree and stores in snapshot manager', async () => {
    const cdpSession = createFakeCdpSession({
      axNodes: [
        {
          nodeId: '1',
          role: 'RootWebArea',
          name: 'Home',
          backendDOMNodeId: 10,
          childIds: ['2', '3'],
        },
        {
          nodeId: '2',
          parentId: '1',
          role: 'button',
          name: 'Login',
          backendDOMNodeId: 20,
        },
        {
          nodeId: '3',
          parentId: '1',
          role: 'textbox',
          name: 'Search',
          backendDOMNodeId: 30,
        },
      ],
      selectors: {10: '#root', 20: '#login', 30: '#search'},
    });
    const mockPage = {
      context: () => ({newCDPSession: async () => cdpSession}),
    };

    const targetPage = createTargetPage(mockPage);
    const output = captureResponse();

    await takeSnapshot.handler(
      {page: targetPage, params: {}} as any,
      output.response as any,
      {} as never,
    );

    assert.ok(output.structuredContent);
    assert.strictEqual(output.structuredContent.success, true);
    assert.strictEqual(output.structuredContent.nodeCount, 3);
    assert.ok(output.structuredContent.snapshotId);
    assert.ok(output.structuredContent.textOutline.includes('uid='));
    assert.ok(output.structuredContent.textOutline.includes('button "Login"'));

    // Verify stored in snapshot manager
    const snapshot = globalPageSnapshotManager.getSnapshot(mockPage as any);
    assert.ok(snapshot);
    assert.strictEqual(snapshot.nodeCount, 3);
  });

  it('captures vom mode and correctly prunes occluded layers', async () => {
    const domSnapshot = buildDomSnapshot([
      {
        backendNodeId: 1,
        tagName: 'main',
        bounds: [0, 0, 1000, 800],
        paintOrder: 1,
      },
      {
        backendNodeId: 2,
        parentIndex: 0,
        tagName: 'button',
        bounds: [50, 50, 100, 40],
        paintOrder: 2,
        text: 'Background Button',
        styles: {display: 'none'},
      },
      {
        backendNodeId: 3,
        tagName: 'dialog',
        attributes: {'aria-modal': 'true'},
        bounds: [0, 0, 1000, 800],
        paintOrder: 10,
        styles: {position: 'fixed'},
      },
      {
        backendNodeId: 4,
        parentIndex: 2,
        tagName: 'button',
        bounds: [200, 200, 120, 40],
        paintOrder: 11,
        text: 'Modal Submit',
      },
    ]);
    const session = createFakeCdpSession({domSnapshot});
    const mockPage = {context: () => ({newCDPSession: async () => session})};

    const targetPage = createTargetPage(mockPage);
    const output = captureResponse();

    await takeSnapshot.handler(
      {page: targetPage, params: {mode: 'vom'}} as any,
      output.response as any,
      {} as never,
    );

    assert.ok(output.structuredContent);
    assert.strictEqual(output.structuredContent.success, true);
    assert.ok(output.structuredContent.textOutline.includes('Modal Submit'));
    assert.equal(
      output.structuredContent.textOutline.includes('Background Button'),
      false,
    );

    const snapshot = globalPageSnapshotManager.getSnapshot(mockPage as any);
    assert.ok(snapshot);
  });
});

describe('takeSnapshot tool control hints', () => {
  it('surfaces hint in textOutline and structuredContent for duplicated icon buttons', async () => {
    const cdpSession = createFakeCdpSession({
      axNodes: [
        {
          nodeId: '1',
          role: 'RootWebArea',
          name: 'Hint Page',
          backendDOMNodeId: 10,
          childIds: ['2', '3'],
        },
        {
          nodeId: '2',
          parentId: '1',
          role: 'button',
          backendDOMNodeId: 40,
        },
        {
          nodeId: '3',
          parentId: '1',
          role: 'button',
          backendDOMNodeId: 41,
        },
      ],
      selectors: {10: '#root', 40: '#del-1', 41: '#del-2'},
      domSnapshot: buildDomSnapshot(duplicatedIconButtonDomSpecs()),
    });
    const mockPage = {
      context: () => ({newCDPSession: async () => cdpSession}),
    };
    const targetPage = createTargetPage(mockPage);
    const output = captureResponse();

    await takeSnapshot.handler(
      {page: targetPage, params: {}} as any,
      output.response as any,
      {} as never,
    );

    const outline = output.structuredContent.textOutline as string;
    assert.ok(
      outline.includes('hint="testid:del-123; icon:icon-trash; in:Order #123"'),
      outline,
    );
    assert.ok(
      outline.includes('hint="class:fa-trash; in:Order #456"'),
      outline,
    );
    const hints = output.structuredContent.hints as Record<string, string>;
    assert.equal(Object.keys(hints).length, 2);
    assert.ok(
      Object.values(hints).includes(
        'testid:del-123; icon:icon-trash; in:Order #123',
      ),
    );
    assert.ok(Object.values(hints).includes('class:fa-trash; in:Order #456'));
  });
});
