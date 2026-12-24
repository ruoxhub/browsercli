/**
 * @license
 * Copyright 2026 Browser-CLI
 * SPDX-License-Identifier: Apache-2.0
 */

import assert from 'node:assert/strict';
import {describe, it} from 'node:test';

import {
  computeDelta,
  DELTA_FULL_THRESHOLD,
  flattenRevisionNodeSet,
  type RevisionNode,
  type RevisionTreeSource,
} from '../../../../src/modules/snapshot/delta.js';

function node(
  uid: string,
  role: string,
  extra: Partial<RevisionNode> = {},
): RevisionNode {
  return {uid, role, path: 'WebArea "Page"', ...extra};
}

function nodeSet(nodes: RevisionNode[]): Map<string, RevisionNode> {
  return new Map(nodes.map(n => [n.uid, n]));
}

describe('computeDelta (pure)', () => {
  it('returns unchanged when both revisions are identical', () => {
    const a = nodeSet([node('1_0', 'button', {name: 'Save'})]);
    const b = nodeSet([node('1_0', 'button', {name: 'Save'})]);
    const result = computeDelta(a, b);
    assert.equal(result.status, 'unchanged');
    assert.deepEqual(result.entries, []);
    assert.deepEqual(
      {added: result.added, removed: result.removed, changed: result.changed},
      {added: 0, removed: 0, changed: 0},
    );
  });

  it('returns unchanged for empty baseline and empty current', () => {
    const result = computeDelta(new Map(), new Map());
    assert.equal(result.status, 'unchanged');
    assert.deepEqual(result.entries, []);
  });

  it('reports all nodes as added against an empty baseline', () => {
    const current = nodeSet([
      node('2_0', 'button', {name: 'A'}),
      node('2_1', 'button', {name: 'B'}),
    ]);
    const result = computeDelta(new Map(), current, {fullLineCount: 10});
    assert.equal(result.status, 'delta');
    assert.equal(result.added, 2);
    assert.equal(result.removed, 0);
    assert.equal(result.changed, 0);
    assert.deepEqual(
      result.entries.map(e => [e.op, e.change, e.uid]),
      [
        ['+', 'added', '2_0'],
        ['+', 'added', '2_1'],
      ],
    );
  });

  it('reports removed nodes with `-` op', () => {
    const baseline = nodeSet([node('1_0', 'button', {name: 'Gone'})]);
    const current = nodeSet([]);
    const result = computeDelta(baseline, current, {fullLineCount: 10});
    assert.equal(result.status, 'delta');
    assert.equal(result.removed, 1);
    assert.deepEqual(
      result.entries.map(e => [e.op, e.change, e.uid, e.name]),
      [['-', 'removed', '1_0', 'Gone']],
    );
  });

  it('reports a changed node with field before/after values', () => {
    const baseline = nodeSet([
      node('1_0', 'textbox', {name: 'User', value: 'a'}),
    ]);
    const current = nodeSet([
      node('1_0', 'textbox', {name: 'User', value: 'ab'}),
    ]);
    const result = computeDelta(baseline, current, {fullLineCount: 10});
    assert.equal(result.status, 'delta');
    assert.equal(result.changed, 1);
    const entry = result.entries[0]!;
    assert.equal(entry.op, '~');
    assert.equal(entry.change, 'changed');
    assert.deepEqual(entry.fields, [
      {field: 'value', before: 'a', after: 'ab'},
    ]);
  });

  it('detects every observable attribute change independently', () => {
    const cases: Array<[string, Partial<RevisionNode>, Partial<RevisionNode>]> =
      [
        ['name', {name: 'A'}, {name: 'B'}],
        ['value', {value: '1'}, {value: '2'}],
        ['checked', {checked: false}, {checked: true}],
        ['checked mixed', {checked: 'mixed'}, {checked: false}],
        ['pressed', {pressed: true}, {pressed: false}],
        ['selected', {selected: false}, {selected: true}],
        ['expanded', {expanded: false}, {expanded: true}],
        ['focused', {focused: false}, {focused: true}],
        ['disabled', {disabled: false}, {disabled: true}],
        ['level', {level: 1}, {level: 2}],
        ['modal', {modal: false}, {modal: true}],
        ['required', {required: false}, {required: true}],
        ['readonly', {readonly: false}, {readonly: true}],
        ['valuetext', {valuetext: 'low'}, {valuetext: 'high'}],
      ];
    for (const [label, before, after] of cases) {
      const baseline = nodeSet([node('1_0', 'checkbox', before)]);
      const current = nodeSet([node('1_0', 'checkbox', after)]);
      const result = computeDelta(baseline, current, {fullLineCount: 10});
      assert.equal(result.status, 'delta', label);
      assert.equal(result.changed, 1, label);
      const field = result.entries[0]!.fields?.[0]?.field;
      assert.equal(field, label.split(' ')[0], `field for ${label}`);
    }
  });

  it('reports a full replacement (all nodes removed and re-added)', () => {
    const baseline = nodeSet([
      node('1_0', 'button', {name: 'A'}),
      node('1_1', 'button', {name: 'B'}),
    ]);
    const current = nodeSet([
      node('2_0', 'button', {name: 'C'}),
      node('2_1', 'button', {name: 'D'}),
    ]);
    const result = computeDelta(baseline, current, {fullLineCount: 2});
    assert.equal(result.removed, 2);
    assert.equal(result.added, 2);
    assert.equal(result.entries.length, 4);
    // 4 > 2 * 0.6 → 退回 full
    assert.equal(result.status, 'too_large');
  });

  it('falls back to too_large when delta lines exceed 60% of the full outline', () => {
    assert.equal(DELTA_FULL_THRESHOLD, 0.6);
    // 6 个节点里 4 个变化：4 > 6*0.6=3.6 → too_large
    const baseline = nodeSet(
      ['a', 'b', 'c', 'd', 'e', 'f'].map(id => node(id, 'button', {name: id})),
    );
    const current = nodeSet([
      node('a', 'button', {name: 'A!'}),
      node('b', 'button', {name: 'B!'}),
      node('c', 'button', {name: 'C!'}),
      node('d', 'button', {name: 'D!'}),
      node('e', 'button', {name: 'e'}),
      node('f', 'button', {name: 'f'}),
    ]);
    const result = computeDelta(baseline, current, {fullLineCount: 6});
    assert.equal(result.entries.length, 4);
    assert.equal(result.status, 'too_large');
  });

  it('stays delta when delta lines are at or below 60% of the full outline', () => {
    // 5 个节点里 3 个变化：3 <= 5*0.6=3.0 → 仍为 delta
    const baseline = nodeSet(
      ['a', 'b', 'c', 'd', 'e'].map(id => node(id, 'button', {name: id})),
    );
    const current = nodeSet([
      node('a', 'button', {name: 'A!'}),
      node('b', 'button', {name: 'B!'}),
      node('c', 'button', {name: 'C!'}),
      node('d', 'button', {name: 'd'}),
      node('e', 'button', {name: 'e'}),
    ]);
    const result = computeDelta(baseline, current, {fullLineCount: 5});
    assert.equal(result.entries.length, 3);
    assert.equal(result.status, 'delta');
  });

  it('attaches a one-line ancestor path to every entry', () => {
    const tree: RevisionTreeSource = {
      id: '1_0',
      role: 'RootWebArea',
      name: 'Page',
      children: [
        {
          id: '1_1',
          role: 'form',
          name: 'Login',
          children: [
            {id: '1_2', role: 'textbox', name: 'User', value: 'a'},
            {id: '1_3', role: 'button', name: 'Submit'},
          ],
        },
      ],
    };
    const baseline = flattenRevisionNodeSet(tree);
    const current = flattenRevisionNodeSet({
      ...tree,
      children: [
        {
          id: '1_1',
          role: 'form',
          name: 'Login',
          children: [
            {id: '1_2', role: 'textbox', name: 'User', value: 'ab'},
            {id: '2_0', role: 'button', name: 'Cancel'},
          ],
        },
      ],
    });
    const result = computeDelta(baseline, current, {fullLineCount: 5});
    assert.equal(result.status, 'delta');
    const byUid = new Map(result.entries.map(e => [e.uid, e]));
    assert.equal(byUid.get('1_2')?.path, 'RootWebArea "Page" > form "Login"');
    assert.equal(byUid.get('2_0')?.path, 'RootWebArea "Page" > form "Login"');
    assert.equal(byUid.get('1_3')?.path, 'RootWebArea "Page" > form "Login"');
    for (const entry of result.entries) {
      assert.ok(!entry.path.includes('\n'), 'path must be a single line');
    }
    // 根节点自身 path 为空串
    assert.equal(baseline.get('1_0')?.path, '');
  });
});
