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
import {
  createFakeResponse,
  createFakeToolContext,
} from '../../helpers/fakeBrowserFixtures.js';
import {createFakeCdpSession} from '../../helpers/fakeCdpSession.js';

const globalPageSnapshotManager = new PageSnapshotManager();

function createMockContext(mockPage: any) {
  return createFakeToolContext({
    page: mockPage,
    frame: {page: () => mockPage},
    captureSnapshot: (options?: {
      mode?: 'ax' | 'vom';
      verbose?: boolean;
      interestingOnly?: boolean;
    }) => globalPageSnapshotManager.capture(mockPage, options),
  });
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

    const context = createMockContext(mockPage);
    const output = captureResponse();

    await takeSnapshot.handler(
      {params: {}} as any,
      output.response as any,
      context as any,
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
    const mockPage = {
      evaluate: async () => ({
        viewport: {width: 1000, height: 800},
        nodes: [
          {
            id: 1,
            parentId: null,
            tag: 'div',
            role: 'main',
            name: 'Background Page',
            paintOrder: 1,
            position: 'static',
            pointerEvents: 'auto',
            clickable: false,
            rect: {x: 0, y: 0, w: 1000, h: 800},
          },
          {
            id: 2,
            parentId: 1,
            tag: 'button',
            role: 'button',
            name: 'Background Button',
            paintOrder: 2,
            position: 'static',
            pointerEvents: 'auto',
            clickable: true,
            referenceable: true,
            rect: {x: 50, y: 50, w: 100, h: 40},
          },
          {
            id: 3,
            parentId: null,
            tag: 'div',
            role: 'dialog',
            modal: true,
            name: 'Modal Dialog',
            paintOrder: 10,
            position: 'fixed',
            pointerEvents: 'auto',
            clickable: false,
            rect: {x: 0, y: 0, w: 1000, h: 800},
          },
          {
            id: 4,
            parentId: 3,
            tag: 'button',
            role: 'button',
            name: 'Modal Submit',
            paintOrder: 11,
            position: 'static',
            pointerEvents: 'auto',
            clickable: true,
            referenceable: true,
            rect: {x: 200, y: 200, w: 120, h: 40},
          },
        ],
      }),
    };

    const context = createMockContext(mockPage);
    const output = captureResponse();

    await takeSnapshot.handler(
      {params: {mode: 'vom'}} as any,
      output.response as any,
      context as any,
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

  it('fails with PAGE_REQUIRED when no active page is selected', async () => {
    const context = {
      getSelectedPage: () => null,
      getSelectedFrame: () => null,
    };
    const output = captureResponse();

    await assert.rejects(
      () =>
        takeSnapshot.handler(
          {params: {}} as any,
          output.response as any,
          context as any,
        ),
      {
        message: /当前没有活动的页面/,
      },
    );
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
    const context = createMockContext(mockPage);
    const output = captureResponse();

    await takeSnapshot.handler(
      {params: {}} as any,
      output.response as any,
      context as any,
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
