/**
 * @license
 * Copyright 2026 Browser-CLI
 * SPDX-License-Identifier: Apache-2.0
 */

import assert from 'node:assert/strict';
import {describe, it} from 'node:test';

import {
  collectSnapshotHints,
  formatDeltaEntryLine,
  formatSnapshotInline,
  formatSnapshotSavedFile,
} from '../../../src/formatters/snapshotFormatter.js';
import type {
  SnapshotNode,
  TextSnapshotResult,
} from '../../../src/modules/snapshot/PageSnapshotManager.js';

function snapshotWith(
  nodes: Array<Partial<SnapshotNode> & {id: string}>,
): TextSnapshotResult {
  const idToNode = new Map<string, SnapshotNode>();
  for (const n of nodes) {
    idToNode.set(n.id, {
      id: n.id,
      role: n.role ?? 'button',
      ...(n.name !== undefined ? {name: n.name} : {}),
      ...(n.hint !== undefined ? {hint: n.hint} : {}),
      children: [],
    });
  }
  const root = idToNode.values().next().value as SnapshotNode;
  return {
    snapshotId: '1',
    revision: 1,
    root,
    idToNode,
    formattedText: 'uid=1_0 button hint="testid:del-1"',
    nodeCount: idToNode.size,
  };
}

describe('snapshot formatter hints', () => {
  it('omits hints when the snapshot has none', () => {
    const snapshot = snapshotWith([{id: '1_0', role: 'button', name: 'Ok'}]);
    assert.equal(collectSnapshotHints(snapshot), undefined);
    const {payload} = formatSnapshotInline(snapshot);
    assert.equal(payload.hints, undefined);
    assert.equal('hints' in payload, false);
    const saved = formatSnapshotSavedFile(snapshot, '/tmp/snap.txt');
    assert.equal('hints' in saved.payload, false);
  });

  it('exposes uid → hint in both inline and saved-file payloads', () => {
    const snapshot = snapshotWith([
      {id: '1_0', role: 'button', hint: 'testid:del-1'},
      {id: '1_1', role: 'button', hint: 'testid:del-2'},
    ]);
    assert.deepEqual(collectSnapshotHints(snapshot), {
      '1_0': 'testid:del-1',
      '1_1': 'testid:del-2',
    });
    assert.deepEqual(formatSnapshotInline(snapshot).payload.hints, {
      '1_0': 'testid:del-1',
      '1_1': 'testid:del-2',
    });
    assert.deepEqual(
      formatSnapshotSavedFile(snapshot, '/tmp/snap.txt').payload.hints,
      {'1_0': 'testid:del-1', '1_1': 'testid:del-2'},
    );
  });

  it('renders hint in delta entry lines only when present', () => {
    const withHint = formatDeltaEntryLine({
      op: '+',
      change: 'added',
      uid: '2_1',
      role: 'button',
      hint: 'icon:icon-trash; in:Order #123',
      path: 'WebArea "Page"',
    });
    assert.ok(
      withHint.includes('hint="icon:icon-trash; in:Order #123"'),
      withHint,
    );
    const withoutHint = formatDeltaEntryLine({
      op: '+',
      change: 'added',
      uid: '2_1',
      role: 'button',
      path: 'WebArea "Page"',
    });
    assert.equal(withoutHint.includes('hint='), false);
  });
});
