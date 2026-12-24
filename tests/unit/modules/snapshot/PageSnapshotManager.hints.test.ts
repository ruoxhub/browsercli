/**
 * @license
 * Copyright 2026 Browser-CLI
 * SPDX-License-Identifier: Apache-2.0
 */

import assert from 'node:assert/strict';
import {describe, it} from 'node:test';

import {PageSnapshotManager} from '../../../../src/modules/snapshot/PageSnapshotManager.js';
import {
  buildDomSnapshot,
  duplicatedIconButtonDomSpecs,
} from '../../helpers/domSnapshotFixture.js';
import {
  createFakeCdpPage,
  createFakeCdpSession,
} from '../../helpers/fakeCdpSession.js';

function duplicateIconButtonsAx() {
  return [
    {
      nodeId: '1',
      role: 'RootWebArea',
      name: 'Hint Page',
      backendDOMNodeId: 10,
      childIds: ['2', '3', '4', '5'],
    },
    {nodeId: '2', parentId: '1', role: 'listitem', backendDOMNodeId: 60},
    {nodeId: '3', parentId: '1', role: 'listitem', backendDOMNodeId: 61},
    {
      nodeId: '4',
      parentId: '2',
      role: 'button',
      backendDOMNodeId: 40,
    },
    {
      nodeId: '5',
      parentId: '3',
      role: 'button',
      backendDOMNodeId: 41,
    },
  ];
}

describe('PageSnapshotManager control hints', () => {
  it('does not call DOMSnapshot.captureSnapshot when there are no candidates', async () => {
    const session = createFakeCdpSession({
      axNodes: [
        {
          nodeId: '1',
          role: 'RootWebArea',
          name: 'Page',
          backendDOMNodeId: 10,
          childIds: ['2'],
        },
        {
          nodeId: '2',
          parentId: '1',
          role: 'button',
          name: 'Submit',
          backendDOMNodeId: 40,
        },
      ],
      selectors: {10: '#root', 40: '#submit'},
    });
    const page = createFakeCdpPage(session);
    const manager = new PageSnapshotManager();

    const result = await manager.capture(page);

    assert.ok(session.methods().includes('Accessibility.getFullAXTree'));
    assert.equal(
      session.methods().includes('DOMSnapshot.captureSnapshot'),
      false,
      'no candidates → zero extra DOMSnapshot calls',
    );
    assert.equal(
      result.formattedText.includes('hint='),
      false,
      'no hint lines without candidates',
    );
  });

  it('reads DOMSnapshot once for candidates and attaches distinguishing hints', async () => {
    const session = createFakeCdpSession({
      axNodes: duplicateIconButtonsAx(),
      selectors: {10: '#root', 40: '#del-1', 41: '#del-2'},
      domSnapshot: buildDomSnapshot(duplicatedIconButtonDomSpecs()),
    });
    const page = createFakeCdpPage(session);
    const manager = new PageSnapshotManager();

    const result = await manager.capture(page);

    const domCalls = session
      .methods()
      .filter(m => m === 'DOMSnapshot.captureSnapshot');
    assert.equal(domCalls.length, 1, 'exactly one extra DOMSnapshot read');

    const buttons = [...result.idToNode.values()].filter(
      n => n.role === 'button',
    );
    assert.equal(buttons.length, 2);
    const first = buttons.find(b => b.backendDOMNodeId === 40)!;
    const second = buttons.find(b => b.backendDOMNodeId === 41)!;
    assert.equal(first.hint, 'testid:del-123; icon:icon-trash; in:Order #123');
    assert.equal(second.hint, 'class:fa-trash; in:Order #456');

    // 文本大纲里带上 hint，且两个按钮可区分
    assert.ok(
      result.formattedText.includes(
        `uid=${first.id} button hint="testid:del-123; icon:icon-trash; in:Order #123"`,
      ),
    );
    assert.ok(
      result.formattedText.includes(
        `uid=${second.id} button hint="class:fa-trash; in:Order #456"`,
      ),
    );
    // structuredContent 侧的节点对象同样带 hint
    assert.equal(first.hint, 'testid:del-123; icon:icon-trash; in:Order #123');
  });

  it('omits hint when the DOM snapshot offers no clue', async () => {
    const session = createFakeCdpSession({
      axNodes: [
        {
          nodeId: '1',
          role: 'RootWebArea',
          name: 'Page',
          backendDOMNodeId: 10,
          childIds: ['2'],
        },
        {nodeId: '2', parentId: '1', role: 'button', backendDOMNodeId: 40},
      ],
      selectors: {10: '#root', 40: '#anon'},
      domSnapshot: buildDomSnapshot([
        {backendNodeId: 10, tagName: 'body'},
        {backendNodeId: 40, parentIndex: 0, tagName: 'button'},
      ]),
    });
    const page = createFakeCdpPage(session);
    const manager = new PageSnapshotManager();

    const result = await manager.capture(page);

    assert.ok(session.methods().includes('DOMSnapshot.captureSnapshot'));
    const button = [...result.idToNode.values()].find(
      n => n.role === 'button',
    )!;
    assert.equal(button.hint, undefined);
    assert.equal(result.formattedText.includes('hint='), false);
  });

  it('keeps the snapshot intact when the DOM snapshot read fails', async () => {
    const session = createFakeCdpSession({
      axNodes: duplicateIconButtonsAx(),
      selectors: {10: '#root', 40: '#del-1', 41: '#del-2'},
    });
    const originalSend = session.send.bind(session);
    session.send = async (method, params) => {
      if (method === 'DOMSnapshot.captureSnapshot') {
        throw new Error('DOMSnapshot unavailable');
      }
      return originalSend(method, params);
    };
    const page = createFakeCdpPage(session);
    const manager = new PageSnapshotManager();

    const result = await manager.capture(page);

    assert.equal(result.nodeCount, 5);
    assert.ok(result.formattedText.includes('button'));
  });
});
