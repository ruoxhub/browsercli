/**
 * @license
 * Copyright 2026 Browser-CLI
 * SPDX-License-Identifier: Apache-2.0
 */

import assert from 'node:assert/strict';
import {describe, it} from 'node:test';

import {PageSnapshotManager} from '../../../../src/modules/snapshot/PageSnapshotManager.js';
import {ErrorCodes, ToolError} from '../../../../src/utils/errors.js';
import {
  createFakeCdpPage,
  createFakeCdpSession,
} from '../../helpers/fakeCdpSession.js';

function axTreeWithButtons() {
  return [
    {
      nodeId: '1',
      role: 'RootWebArea',
      name: 'Test Page',
      backendDOMNodeId: 10,
      childIds: ['2', '3', '4'],
    },
    {
      nodeId: '2',
      parentId: '1',
      role: 'heading',
      name: 'Welcome',
      backendDOMNodeId: 20,
    },
    {
      nodeId: '3',
      parentId: '1',
      role: 'textbox',
      name: 'Username',
      value: 'admin',
      backendDOMNodeId: 30,
    },
    {
      nodeId: '4',
      parentId: '1',
      role: 'button',
      name: 'Submit',
      backendDOMNodeId: 40,
    },
  ];
}

function fakePageFor(tree = axTreeWithButtons()) {
  const session = createFakeCdpSession({
    axNodes: tree,
    selectors: {10: '#root', 20: 'h1', 30: '#user', 40: '#submit'},
  });
  return {session, page: createFakeCdpPage(session)};
}

describe('PageSnapshotManager', () => {
  it('captures AX tree from CDP getFullAXTree and formats with stable uids and roles', async () => {
    const {session, page} = fakePageFor();
    const manager = new PageSnapshotManager();

    const result = await manager.capture(page);

    assert.ok(session.methods().includes('Accessibility.getFullAXTree'));
    assert.equal(result.snapshotId, '1');
    assert.equal(result.nodeCount, 4);
    assert.ok(result.formattedText.includes('uid='));
    assert.ok(result.formattedText.includes('RootWebArea "Test Page"'));
    assert.ok(result.formattedText.includes('button "Submit"'));
    assert.ok(result.formattedText.includes('textbox "Username"'));

    const buttonUid = Array.from(result.idToNode.entries()).find(
      ([_, node]) => node.role === 'button',
    )?.[0];
    assert.equal(buttonUid, '1_3');
    // 保留 backendDOMNodeId 绑定
    assert.equal(result.idToNode.get(buttonUid!)?.backendDOMNodeId, 40);

    const locator = await manager.getLocatorByUid(page, buttonUid!);
    assert.equal(
      (locator as unknown as {selector: string}).selector,
      '#submit',
    );
  });

  it('keeps the same uid for the same node across snapshots and prefixes new nodes with the new revision', async () => {
    const firstTree = [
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
        name: 'Save',
        backendDOMNodeId: 40,
      },
    ];
    const session = createFakeCdpSession({
      axNodes: firstTree,
      selectors: {10: '#root', 40: '#save', 50: '#cancel'},
    });
    const page = createFakeCdpPage(session);
    const manager = new PageSnapshotManager();

    const first = await manager.capture(page);
    const saveUid = Array.from(first.idToNode.entries()).find(
      ([_, n]) => n.name === 'Save',
    )?.[0];
    assert.equal(saveUid, '1_1');

    // 第二份快照：同一节点（backendDOMNodeId 40）出现，且新增一个节点 50
    session.setAxNodes([
      {
        nodeId: '1',
        role: 'RootWebArea',
        name: 'Page',
        backendDOMNodeId: 10,
        childIds: ['2', '3'],
      },
      {
        nodeId: '2',
        parentId: '1',
        role: 'button',
        name: 'Save',
        backendDOMNodeId: 40,
      },
      {
        nodeId: '3',
        parentId: '1',
        role: 'button',
        name: 'Cancel',
        backendDOMNodeId: 50,
      },
    ]);
    const second = await manager.capture(page);

    assert.equal(second.snapshotId, '2');
    const saveUidAfter = Array.from(second.idToNode.entries()).find(
      ([_, n]) => n.name === 'Save',
    )?.[0];
    assert.equal(saveUidAfter, saveUid, 'existing node keeps its uid');
    const cancelUid = Array.from(second.idToNode.entries()).find(
      ([_, n]) => n.name === 'Cancel',
    )?.[0];
    assert.ok(
      cancelUid?.startsWith('2_'),
      'new node uses the current revision',
    );
  });

  it('throws helpful self-healing error when snapshot not taken or UID does not exist', async () => {
    const manager = new PageSnapshotManager();
    const {page} = fakePageFor();

    await assert.rejects(() => manager.getLocatorByUid(page, 'invalid_uid'), {
      message: /No snapshot found for the page/,
    });

    await manager.capture(page);
    await assert.rejects(() => manager.getLocatorByUid(page, 'invalid_uid'), {
      message: /Element uid "invalid_uid" not found/,
    });
  });

  it('clears snapshots on demand', async () => {
    const manager = new PageSnapshotManager();
    const {page} = fakePageFor();

    const result = await manager.capture(page);
    const uid = Array.from(result.idToNode.keys())[0]!;
    assert.ok(await manager.getLocatorByUid(page, uid));

    manager.clear(page);

    await assert.rejects(() => manager.getLocatorByUid(page, uid));
  });

  it('invalidates old uids after main-frame navigation', async () => {
    const manager = new PageSnapshotManager();
    const {session, page} = fakePageFor();
    const result = await manager.capture(page);
    const uid = Array.from(result.idToNode.entries()).find(
      ([_, n]) => n.role === 'button',
    )?.[0];

    // 真实导航会替换文档（loaderId 变化）
    session.setLoaderId('loader-2');
    await manager.notifyMainFrameNavigated(page);

    await assert.rejects(
      () => manager.getLocatorByUid(page, uid),
      (err: unknown) =>
        err instanceof ToolError &&
        err.code === ErrorCodes.UID_STALE &&
        /因导航失效/.test(err.message),
    );
  });

  it('keeps uids valid for same-document navigation (hash / pushState)', async () => {
    const manager = new PageSnapshotManager();
    const {page} = fakePageFor();
    const first = await manager.capture(page);
    const uid = Array.from(first.idToNode.entries()).find(
      ([_, n]) => n.role === 'button',
    )?.[0];

    // 同文档导航不替换文档：loaderId 不变
    await manager.notifyMainFrameNavigated(page);

    const locator = await manager.getLocatorByUid(page, uid);
    assert.equal(
      (locator as unknown as {selector: string}).selector,
      '#submit',
    );
  });

  it('detects document replacement via loaderId change as a navigation', async () => {
    const manager = new PageSnapshotManager();
    const {session, page} = fakePageFor();
    const first = await manager.capture(page);
    const uid = Array.from(first.idToNode.entries()).find(
      ([_, n]) => n.role === 'button',
    )?.[0];

    session.setLoaderId('loader-2');
    const second = await manager.capture(page);

    // 新文档重新分配 uid（revision 2）
    assert.equal(second.snapshotId, '2');
    await assert.rejects(
      () => manager.getLocatorByUid(page, uid),
      (err: unknown) =>
        err instanceof ToolError && err.code === ErrorCodes.UID_STALE,
    );
  });

  it('falls back to role+name when the bound node is gone and exactly one candidate exists', async () => {
    const manager = new PageSnapshotManager();
    const {session, page} = fakePageFor();
    const first = await manager.capture(page);
    const buttonUid = Array.from(first.idToNode.entries()).find(
      ([_, n]) => n.role === 'button',
    )?.[0];

    // 节点 40 已脱离 DOM（无选择器），但 role+name 唯一匹配到新节点 60
    session.setSelectors({60: '#submit-new'});
    session.setAxCandidates([
      {role: 'button', name: 'Submit', backendDOMNodeId: 60},
    ]);

    const locator = await manager.getLocatorByUid(page, buttonUid);
    assert.equal(
      (locator as unknown as {selector: string}).selector,
      '#submit-new',
    );
  });

  it('verifies the role+name fallback locator matches exactly one element', async () => {
    const manager = new PageSnapshotManager();
    const {session, page} = fakePageFor();
    const first = await manager.capture(page);
    const buttonUid = Array.from(first.idToNode.entries()).find(
      ([_, n]) => n.role === 'button',
    )?.[0];

    // 节点 40 已脱离 DOM，role+name 唯一候选 60，但隔离 world 算不出唯一选择器
    session.setSelectors({});
    session.setAxCandidates([
      {role: 'button', name: 'Submit', backendDOMNodeId: 60},
    ]);
    const baseLocator = page.locator.bind(page);
    const counts: number[] = [];
    page.locator = (selector: string) => {
      const base = baseLocator(selector) as {count: () => Promise<number>};
      return {
        ...base,
        count: async () => {
          // 第一次调用（locateBackendNode）失败，第二次是回退定位器校验
          counts.push(1);
          return 2;
        },
      };
    };
    page.getByRole = (role: string, opts?: {name?: string}) => ({
      role,
      opts,
      count: async () => 2,
    });

    await assert.rejects(
      () => manager.getLocatorByUid(page, buttonUid),
      (err: unknown) =>
        err instanceof ToolError &&
        err.code === ErrorCodes.UID_AMBIGUOUS &&
        err.context?.candidatesCount === 2,
    );
  });

  it('reports UID_STALE with reason=detached when the fallback locator matches nothing', async () => {
    const manager = new PageSnapshotManager();
    const {session, page} = fakePageFor();
    const first = await manager.capture(page);
    const buttonUid = Array.from(first.idToNode.entries()).find(
      ([_, n]) => n.role === 'button',
    )?.[0];

    session.setSelectors({});
    session.setAxCandidates([
      {role: 'button', name: 'Submit', backendDOMNodeId: 60},
    ]);
    page.getByRole = (role: string, opts?: {name?: string}) => ({
      role,
      opts,
      count: async () => 0,
    });

    await assert.rejects(
      () => manager.getLocatorByUid(page, buttonUid),
      (err: unknown) =>
        err instanceof ToolError &&
        err.code === ErrorCodes.UID_STALE &&
        err.context?.reason === 'detached',
    );
  });

  it('reports UID_STALE when the bound node is gone and no role+name candidate exists', async () => {
    const manager = new PageSnapshotManager();
    const {session, page} = fakePageFor();
    const first = await manager.capture(page);
    const buttonUid = Array.from(first.idToNode.entries()).find(
      ([_, n]) => n.role === 'button',
    )?.[0];

    session.setSelectors({});
    session.setAxCandidates([]);

    await assert.rejects(
      () => manager.getLocatorByUid(page, buttonUid),
      (err: unknown) =>
        err instanceof ToolError &&
        err.code === ErrorCodes.UID_STALE &&
        err.context?.reason === 'detached',
    );
  });

  it('reports UID_AMBIGUOUS with candidatesCount when role+name matches several elements', async () => {
    const manager = new PageSnapshotManager();
    const {session, page} = fakePageFor();
    const first = await manager.capture(page);
    const buttonUid = Array.from(first.idToNode.entries()).find(
      ([_, n]) => n.role === 'button',
    )?.[0];

    session.setSelectors({});
    session.setAxCandidates([
      {role: 'button', name: 'Submit', backendDOMNodeId: 60},
      {role: 'button', name: 'Submit', backendDOMNodeId: 61},
      {role: 'button', name: 'Submit', backendDOMNodeId: 62},
    ]);

    await assert.rejects(
      () => manager.getLocatorByUid(page, buttonUid),
      (err: unknown) =>
        err instanceof ToolError &&
        err.code === ErrorCodes.UID_AMBIGUOUS &&
        err.context?.candidatesCount === 3,
    );
  });

  it('renders cross-origin OOPIF as a placeholder node without expanding it', async () => {
    const manager = new PageSnapshotManager();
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
          role: 'Iframe',
          name: 'login-frame',
          backendDOMNodeId: 70,
        },
      ],
      // iframe 节点 70 属于主 frame 之外的 frame，且该 frame 不在主会话 frame 树中
      nodeFrames: {10: 'main-frame', 70: 'oopif-frame'},
      selectors: {10: '#root'},
    });
    const page = createFakeCdpPage(session);

    const result = await manager.capture(page);
    const iframeUid = Array.from(result.idToNode.entries()).find(
      ([_, n]) => n.role === 'iframe',
    )?.[0];
    assert.ok(iframeUid, 'placeholder node exists');
    const placeholder = result.idToNode.get(iframeUid!)!;
    assert.equal(placeholder.oopifUrl, 'about:blank');
    assert.ok(placeholder.oopifReason);
    assert.ok(
      result.formattedText.includes('iframe (oopif, not expanded) url='),
    );
    assert.equal(result.formattedText.includes('f0:'), false);
  });

  it('keeps VOM uids stable across snapshots for the same element', async () => {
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

    const first = await manager.capture(page as any, {mode: 'vom'});
    const firstUid = Array.from(first.idToNode.entries()).find(
      ([_, n]) => n.name === 'Save',
    )?.[0];
    assert.ok(firstUid);

    const second = await manager.capture(page as any, {mode: 'vom'});
    const secondUid = Array.from(second.idToNode.entries()).find(
      ([_, n]) => n.name === 'Save',
    )?.[0];
    assert.equal(secondUid, firstUid, 'VOM uid stays stable across snapshots');
  });

  it('keeps same-process iframe content in the AX tree without OOPIF placeholder', async () => {
    const manager = new PageSnapshotManager();
    const session = createFakeCdpSession({
      axNodes: [
        {
          nodeId: '1',
          role: 'RootWebArea',
          name: 'Page',
          backendDOMNodeId: 10,
          frameId: 'main-frame',
          childIds: ['2', '3'],
        },
        {
          nodeId: '2',
          parentId: '1',
          role: 'Iframe',
          name: 'inline-frame',
          backendDOMNodeId: 70,
        },
        {
          nodeId: '3',
          parentId: '1',
          role: 'button',
          name: 'Inner Button',
          backendDOMNodeId: 80,
          frameId: 'child-frame',
        },
      ],
      childFrames: [{id: 'child-frame', url: 'https://example.test/inner'}],
      nodeFrames: {10: 'main-frame', 70: 'child-frame', 80: 'child-frame'},
      selectors: {10: '#root', 70: 'iframe', 80: '#inner'},
    });
    const page = createFakeCdpPage(session);

    const result = await manager.capture(page);
    assert.ok(result.formattedText.includes('button "Inner Button"'));
    assert.equal(result.formattedText.includes('oopif, not expanded'), false);
  });

  it('does not call Accessibility.queryAXTree when the bound node resolves uniquely', async () => {
    const manager = new PageSnapshotManager();
    const {session, page} = fakePageFor();
    const first = await manager.capture(page);
    const buttonUid = Array.from(first.idToNode.entries()).find(
      ([_, n]) => n.role === 'button',
    )?.[0];

    session.clearCalls();
    const locator = await manager.getLocatorByUid(page, buttonUid);
    assert.equal(
      (locator as unknown as {selector: string}).selector,
      '#submit',
    );
    assert.equal(
      session.methods().includes('Accessibility.queryAXTree'),
      false,
      'no fallback candidate query when the bound node resolves',
    );
    assert.equal(
      session.methods().includes('DOM.setAttributeValue'),
      false,
      'uid resolution never writes DOM attributes',
    );
    // 所有 Runtime 调用都必须限定在隔离 world 上下文内
    for (const call of session.calls) {
      if (call.method === 'Runtime.evaluate') {
        assert.equal(
          typeof call.params?.contextId,
          'number',
          'Runtime.evaluate must target the isolated world',
        );
      }
    }
  });

  it('binds VOM uids to real DOM nodes (backendNodeId) when CDP is available', async () => {
    const manager = new PageSnapshotManager();
    const session = createFakeCdpSession({
      domTree: [{backendNodeId: 40}, {backendNodeId: 41}],
      selectors: {40: '#save'},
    });
    const page = createFakeCdpPage(session, {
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
    });

    const first = await manager.capture(page, {mode: 'vom'});
    const firstUid = Array.from(first.idToNode.entries()).find(
      ([_, n]) => n.name === 'Save',
    )?.[0];
    assert.ok(firstUid);
    assert.ok(
      session.methods().includes('DOM.getDocument'),
      'VOM binding resolves backendNodeIds from the DOM tree',
    );

    const second = await manager.capture(page, {mode: 'vom'});
    const secondUid = Array.from(second.idToNode.entries()).find(
      ([_, n]) => n.name === 'Save',
    )?.[0];
    assert.equal(secondUid, firstUid);
  });
});
