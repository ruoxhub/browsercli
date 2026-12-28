/**
 * @license
 * Copyright 2026 Browser-CLI
 * SPDX-License-Identifier: Apache-2.0
 */

import assert from 'node:assert/strict';
import {describe, it} from 'node:test';

import {PageSnapshotManager} from '../../../../src/modules/snapshot/PageSnapshotManager.js';
import {takeSnapshot} from '../../../../src/tools/dom.js';
import {createFakeResponse} from '../../helpers/fakeBrowserFixtures.js';
import {createFakeCdpSession} from '../../helpers/fakeCdpSession.js';

function makeTree(buttons: Array<{id: number; name: string; value?: string}>) {
  return [
    {
      nodeId: '1',
      role: 'RootWebArea',
      name: 'Page',
      backendDOMNodeId: 10,
      childIds: buttons.map((_, i) => String(i + 2)),
    },
    ...buttons.map((b, i) => ({
      nodeId: String(i + 2),
      parentId: '1',
      role: 'button',
      name: b.name,
      value: b.value,
      backendDOMNodeId: b.id,
    })),
  ];
}

function setup() {
  const stable = Array.from({length: 8}, (_, i) => ({
    id: 100 + i,
    name: `Stable${i}`,
  }));
  const session = createFakeCdpSession({
    axNodes: makeTree([
      {id: 20, name: 'Save'},
      {id: 30, name: 'Cancel'},
      ...stable,
    ]),
  });
  const page = {
    context: () => ({newCDPSession: async () => session}),
  };
  const manager = new PageSnapshotManager();
  const targetPage = {
    rawPage: page,
    captureSnapshot: (options?: Record<string, unknown>) =>
      manager.capture(page as any, options as any),
  };
  return {session, page, targetPage, stable};
}

async function invoke(
  targetPage: any,
  params: Record<string, unknown>,
): Promise<any> {
  const output = createFakeResponse();
  await takeSnapshot.handler(
    {page: targetPage, params} as any,
    output.response as any,
    {} as never,
  );
  return output;
}

describe('takeSnapshot delta/since', () => {
  it('keeps the existing shape without delta and adds revision', async () => {
    const {targetPage} = setup();
    const out = await invoke(targetPage, {});
    assert.equal(out.structuredContent.success, true);
    assert.equal(out.structuredContent.revision, 1);
    assert.equal(out.structuredContent.snapshotId, '1');
    assert.equal(out.structuredContent.nodeCount, 11);
    assert.ok(out.structuredContent.textOutline.includes('button "Save"'));
    assert.equal(out.structuredContent.delta, undefined);
  });

  it('returns full with no_baseline on first delta snapshot', async () => {
    const {targetPage} = setup();
    const out = await invoke(targetPage, {delta: true});
    assert.equal(out.structuredContent.revision, 1);
    assert.equal(out.structuredContent.delta.status, 'full');
    assert.equal(out.structuredContent.delta.reason, 'no_baseline');
    // full 时文本大纲保留完整快照
    assert.ok(out.structuredContent.textOutline.includes('button "Save"'));
  });

  it('returns unchanged with no outline when nothing changed', async () => {
    const {targetPage} = setup();
    await invoke(targetPage, {});
    const out = await invoke(targetPage, {delta: true});
    assert.equal(out.structuredContent.delta.status, 'unchanged');
    assert.equal(out.structuredContent.revision, 2);
    assert.equal(out.structuredContent.textOutline, undefined);
    assert.ok(
      out.structuredContent.delta.lines[0].includes('status=unchanged'),
    );
  });

  it('returns +/-/~ text lines and structured entries for local DOM updates', async () => {
    const {session, targetPage, stable} = setup();
    await invoke(targetPage, {});
    session.setAxNodes(
      makeTree([
        {id: 20, name: 'Save Now'},
        {id: 40, name: 'Delete'},
        ...stable,
      ]),
    );
    const out = await invoke(targetPage, {delta: true});
    const delta = out.structuredContent.delta;
    assert.equal(delta.status, 'delta');
    assert.equal(delta.added, 1);
    assert.equal(delta.removed, 1);
    assert.equal(delta.changed, 1);
    assert.equal(delta.entries.length, 3);
    const outline = out.structuredContent.textOutline as string;
    assert.ok(outline.includes('+ uid='), outline);
    assert.ok(outline.includes('- uid='), outline);
    assert.ok(outline.includes('~ uid='), outline);
    assert.ok(outline.includes('button "Delete"'));
    assert.ok(outline.includes('button "Cancel"'));
    assert.ok(outline.includes('name: "Save" -> "Save Now"'));
    assert.ok(outline.includes('(path: RootWebArea "Page")'));
    // delta.lines 与 textOutline 一致
    assert.equal(delta.lines.join('\n'), outline);
  });

  it('compares against an explicit since revision', async () => {
    const {session, targetPage, stable} = setup();
    const first = await invoke(targetPage, {});
    const firstRevision = first.structuredContent.revision;
    session.setAxNodes(
      makeTree([
        {id: 20, name: 'Save'},
        {id: 30, name: 'Cancel'},
        {id: 40, name: 'Delete'},
        ...stable,
      ]),
    );
    await invoke(targetPage, {});
    const out = await invoke(targetPage, {
      delta: true,
      since: firstRevision,
    });
    assert.equal(out.structuredContent.delta.baseRevision, firstRevision);
    assert.equal(out.structuredContent.delta.added, 1);
    assert.equal(out.structuredContent.delta.entries[0].name, 'Delete');
  });

  it('rejects delta in vom mode with VALIDATION', async () => {
    const {targetPage} = setup();
    await assert.rejects(
      () => invoke(targetPage, {mode: 'vom', delta: true}),
      (err: any) => err.code === 'VALIDATION',
    );
  });

  it('rejects since without delta with VALIDATION', async () => {
    const {targetPage} = setup();
    await assert.rejects(
      () => invoke(targetPage, {since: 1}),
      (err: any) => err.code === 'VALIDATION',
    );
  });
});
