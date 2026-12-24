/**
 * @license
 * Copyright 2026 Browser-CLI
 * SPDX-License-Identifier: Apache-2.0
 */

import assert from 'node:assert/strict';
import {describe, it} from 'node:test';

import {
  MAX_RETAINED_REVISIONS,
  PageSnapshotManager,
} from '../../../../src/modules/snapshot/PageSnapshotManager.js';
import {
  createFakeCdpPage,
  createFakeCdpSession,
  type FakeCdpAxNode,
} from '../../helpers/fakeCdpSession.js';

function axTree(buttons: Array<{id: number; name: string; value?: string}>): {
  nodes: FakeCdpAxNode[];
} {
  const nodes: FakeCdpAxNode[] = [
    {
      nodeId: '1',
      role: 'RootWebArea',
      name: 'Page',
      backendDOMNodeId: 10,
      childIds: buttons.map((_, i) => String(i + 2)),
    },
  ];
  buttons.forEach((b, i) => {
    nodes.push({
      nodeId: String(i + 2),
      parentId: '1',
      role: 'button',
      name: b.name,
      value: b.value,
      backendDOMNodeId: b.id,
    });
  });
  return {nodes};
}

function setup(buttons: Array<{id: number; name: string; value?: string}>) {
  const session = createFakeCdpSession({axNodes: axTree(buttons).nodes});
  const page = createFakeCdpPage(session);
  const manager = new PageSnapshotManager();
  return {session, page, manager};
}

describe('PageSnapshotManager revisions and delta', () => {
  it('exposes an incrementing revision on every snapshot', async () => {
    const {page, manager} = setup([{id: 20, name: 'Save'}]);
    const first = await manager.capture(page);
    const second = await manager.capture(page);
    assert.equal(first.revision, 1);
    assert.equal(second.revision, 2);
    assert.equal(first.delta, undefined);
  });

  it('keeps at most 3 revisions per page', async () => {
    assert.equal(MAX_RETAINED_REVISIONS, 3);
    const {page, manager} = setup([{id: 20, name: 'Save'}]);
    for (let i = 0; i < 5; i++) await manager.capture(page);

    // revision 2 已被淘汰 → baseline_evicted
    const evicted = await manager.capture(page, {delta: true, since: 2});
    assert.equal(evicted.delta?.status, 'full');
    assert.equal(evicted.delta?.reason, 'baseline_evicted');

    // 最近 3 个（3、4、5、6）仍可作为基线
    const retained = await manager.capture(page, {delta: true, since: 4});
    assert.equal(retained.delta?.status, 'unchanged');
    assert.equal(retained.delta?.baseRevision, 4);
  });

  it('returns full with no_baseline on the first snapshot when delta is requested', async () => {
    const {page, manager} = setup([{id: 20, name: 'Save'}]);
    const first = await manager.capture(page, {delta: true});
    assert.equal(first.delta?.status, 'full');
    assert.equal(first.delta?.reason, 'no_baseline');
    assert.equal(first.delta?.revision, 1);
    assert.deepEqual(first.delta?.entries, []);
  });

  it('reports unchanged when nothing changed since the previous revision', async () => {
    const {page, manager} = setup([{id: 20, name: 'Save'}]);
    await manager.capture(page);
    const second = await manager.capture(page, {delta: true});
    assert.equal(second.delta?.status, 'unchanged');
    assert.equal(second.delta?.revision, 2);
    assert.equal(second.delta?.baseRevision, 1);
    assert.deepEqual(second.delta?.entries, []);
  });

  it('reports added, removed, and changed entries against the latest revision', async () => {
    const stable = Array.from({length: 8}, (_, i) => ({
      id: 100 + i,
      name: `Stable${i}`,
    }));
    const {session, page, manager} = setup([
      {id: 20, name: 'Save'},
      {id: 30, name: 'Cancel'},
      ...stable,
    ]);
    await manager.capture(page);
    // 修改 name（id 20 变化），删除 id 30，新增 id 40（其余 8 个稳定 → 3 条 < 11*0.6）
    session.setAxNodes(
      axTree([{id: 20, name: 'Save Now'}, {id: 40, name: 'Delete'}, ...stable])
        .nodes,
    );
    const second = await manager.capture(page, {delta: true});
    const delta = second.delta!;
    assert.equal(delta.status, 'delta');
    assert.equal(delta.added, 1);
    assert.equal(delta.removed, 1);
    assert.equal(delta.changed, 1);
    const byOp = new Map(delta.entries.map(e => [e.op, e]));
    assert.equal(byOp.get('+')?.name, 'Delete');
    assert.equal(byOp.get('-')?.name, 'Cancel');
    assert.equal(byOp.get('~')?.name, 'Save Now');
    assert.equal(byOp.get('~')?.fields?.[0]?.field, 'name');
    assert.equal(byOp.get('~')?.path, 'RootWebArea "Page"');
  });

  it('compares against an explicit since revision', async () => {
    const {session, page, manager} = setup([{id: 20, name: 'Save'}]);
    const first = await manager.capture(page);
    session.setAxNodes(
      axTree([
        {id: 20, name: 'Save'},
        {id: 30, name: 'Cancel'},
      ]).nodes,
    );
    await manager.capture(page);
    const third = await manager.capture(page, {
      delta: true,
      since: first.revision,
    });
    const delta = third.delta!;
    assert.equal(delta.status, 'delta');
    assert.equal(delta.baseRevision, 1);
    assert.equal(delta.added, 1);
    assert.equal(delta.removed, 0);
    assert.equal(delta.entries[0]?.name, 'Cancel');
  });

  it('falls back to full with delta_too_large when delta exceeds 60% of the outline', async () => {
    const buttons = Array.from({length: 6}, (_, i) => ({
      id: 20 + i,
      name: `Btn${i}`,
    }));
    const {session, page, manager} = setup(buttons);
    await manager.capture(page);
    // 全量 7 行（含根）；改 5 个：5 > 7*0.6=4.2
    session.setAxNodes(
      axTree(
        buttons.map((b, i) => ({
          id: b.id,
          name: i < 5 ? `${b.name}!` : b.name,
        })),
      ).nodes,
    );
    const second = await manager.capture(page, {delta: true});
    assert.equal(second.delta?.status, 'full');
    assert.equal(second.delta?.reason, 'delta_too_large');
    assert.deepEqual(second.delta?.entries, []);
  });

  it('reports navigated when the document is replaced before the baseline', async () => {
    const {session, page, manager} = setup([{id: 20, name: 'Save'}]);
    const first = await manager.capture(page);
    session.setLoaderId('loader-2');
    const second = await manager.capture(page, {
      delta: true,
      since: first.revision,
    });
    assert.equal(second.delta?.status, 'full');
    assert.equal(second.delta?.reason, 'navigated');

    // 导航后的首帧（不带 since）同样退回 full + navigated
    session.setLoaderId('loader-3');
    const third = await manager.capture(page, {delta: true});
    assert.equal(third.delta?.status, 'full');
    assert.equal(third.delta?.reason, 'navigated');
  });

  it('reports navigated for a since revision captured before navigation', async () => {
    const {session, page, manager} = setup([{id: 20, name: 'Save'}]);
    const first = await manager.capture(page);
    session.setLoaderId('loader-2');
    // 导航后拍两次快照，revision 1 已不在保留列表里
    await manager.capture(page);
    await manager.capture(page);
    const after = await manager.capture(page, {
      delta: true,
      since: first.revision,
    });
    assert.equal(after.delta?.status, 'full');
    assert.equal(after.delta?.reason, 'navigated');
  });

  it('does not compute delta in VOM mode', async () => {
    const {page, manager} = setup([]);
    (page as Record<string, unknown>).evaluate = async () => ({
      viewport: {width: 800, height: 600},
      nodes: [],
    });
    const first = await manager.capture(page, {mode: 'vom'});
    assert.equal(first.revision, 1);
    assert.equal(first.delta, undefined);
  });

  it('does not advance revision state without recording a VOM revision', async () => {
    const manager = new PageSnapshotManager();
    const page = {
      evaluate: async () => ({
        viewport: {width: 800, height: 600},
        nodes: [
          {
            id: 1,
            parentId: null,
            tag: 'button',
            role: 'button',
            name: 'Save',
            selector: '#save',
            paintOrder: 1,
            position: 'static',
            pointerEvents: 'auto',
            clickable: true,
            referenceable: true,
            rect: {x: 0, y: 0, w: 100, h: 40},
          },
        ],
      }),
    };

    const vom = await manager.capture(page as never, {mode: 'vom'});
    assert.equal(vom.revision, 1);

    // VOM 快照也记录 revision：AX 快照紧随其后得到 revision 2，
    // 且相对 VOM 的基线退回 full（VOM 不参与 delta）
    const ax = await manager.capture(page as never, {delta: true});
    assert.equal(ax.revision, 2);
    assert.equal(ax.delta?.status, 'full');
    assert.equal(ax.delta?.reason, 'no_baseline');
  });
});
