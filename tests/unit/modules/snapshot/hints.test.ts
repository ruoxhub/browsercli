/**
 * @license
 * Copyright 2026 Browser-CLI
 * SPDX-License-Identifier: Apache-2.0
 */

import assert from 'node:assert/strict';
import {describe, it} from 'node:test';

import {
  deriveHint,
  deriveHints,
  findHintCandidates,
  MAX_HINT_LENGTH,
  type HintDomGraph,
  type HintDomNode,
} from '../../../../src/modules/snapshot/hints.js';
import {
  COMPUTE_UNIQUE_SELECTOR_FUNCTION,
  TESTID_ATTRS,
} from '../../../../src/modules/snapshot/uidResolver.js';

function node(
  backendNodeId: number,
  tagName: string,
  options: {
    attributes?: Record<string, string>;
    text?: string;
  } = {},
): HintDomNode {
  return {
    backendNodeId,
    tagName,
    attributes: options.attributes ?? {},
    text: options.text ?? '',
  };
}

function graph(
  nodes: HintDomNode[],
  parents: Record<number, number>,
): HintDomGraph {
  const parentByBackendNodeId = new Map<number, number>();
  const childrenByBackendNodeId = new Map<number, number[]>();
  for (const [child, parent] of Object.entries(parents)) {
    const c = Number(child);
    parentByBackendNodeId.set(c, parent);
    const siblings = childrenByBackendNodeId.get(parent);
    if (siblings) siblings.push(c);
    else childrenByBackendNodeId.set(parent, [c]);
  }
  return {nodes, parentByBackendNodeId, childrenByBackendNodeId};
}

describe('findHintCandidates', () => {
  it('selects interactive controls with an empty name', () => {
    const candidates = findHintCandidates({
      role: 'RootWebArea',
      name: 'Page',
      children: [
        {role: 'button', backendDOMNodeId: 40},
        {role: 'button', name: 'Submit', backendDOMNodeId: 41},
      ],
    });
    assert.deepEqual(candidates, [{backendDOMNodeId: 40, role: 'button'}]);
  });

  it('selects controls whose role+name is duplicated within the snapshot', () => {
    const candidates = findHintCandidates({
      role: 'RootWebArea',
      name: 'Page',
      children: [
        {role: 'button', name: 'Delete', backendDOMNodeId: 40},
        {role: 'button', name: 'Delete', backendDOMNodeId: 41},
        {role: 'link', name: 'Delete', backendDOMNodeId: 42},
      ],
    });
    assert.deepEqual(
      candidates.map(c => c.backendDOMNodeId),
      [40, 41],
    );
  });

  it('ignores non-interactive nodes and nodes without a backend node id', () => {
    const candidates = findHintCandidates({
      role: 'RootWebArea',
      children: [
        {role: 'paragraph', backendDOMNodeId: 10},
        {role: 'paragraph', backendDOMNodeId: 11},
        {role: 'button', name: 'Unique', backendDOMNodeId: 12},
        {role: 'button'},
      ],
    });
    assert.deepEqual(candidates, []);
  });

  it('returns nothing for an empty tree', () => {
    assert.deepEqual(findHintCandidates(null), []);
  });
});

describe('deriveHint', () => {
  it('prefers own testid/name/id over descendant and ancestor clues', () => {
    const g = graph(
      [
        node(40, 'button', {
          attributes: {'data-testid': 'del-123', name: 'delete', id: 'del-1'},
        }),
        node(50, 'svg'),
        node(51, 'use', {attributes: {href: '#icon-trash'}}),
        node(60, 'li', {attributes: {class: 'row'}, text: 'Order #123'}),
      ],
      {40: 60, 50: 40, 51: 50},
    );
    const hint = deriveHint(40, g);
    // spec 顺序：testid → name → id
    assert.equal(
      hint,
      'testid:del-123; name:delete; id:del-1; icon:icon-trash; in:Order #123',
    );
  });

  it('orders own clues as testid then name then id', () => {
    const g = graph(
      [node(40, 'button', {attributes: {id: 'del-1', name: 'delete'}})],
      {},
    );
    assert.equal(deriveHint(40, g), 'name:delete; id:del-1');
  });

  it('falls back to icon class names and image file names', () => {
    const g = graph(
      [
        node(40, 'button'),
        node(50, 'i', {attributes: {class: 'btn fa fa-trash'}}),
        node(51, 'img', {attributes: {src: '/assets/icons/trash.svg?v=2'}}),
      ],
      {50: 40, 51: 40},
    );
    const hint = deriveHint(40, g);
    assert.equal(hint, 'class:fa-trash; img:trash.svg');
  });

  it('uses the nearest named row/listitem/article ancestor as in:', () => {
    const g = graph(
      [
        node(40, 'button'),
        node(60, 'li', {text: '  Order   #123  '}),
        node(61, 'article', {text: 'Order #123'}),
      ],
      {40: 60, 60: 61},
    );
    assert.equal(deriveHint(40, g), 'in:Order #123');
  });

  it('skips ancestors that are not row/listitem/article', () => {
    const g = graph(
      [
        node(40, 'button'),
        node(60, 'div', {attributes: {class: 'row'}, text: 'Order #123'}),
      ],
      {40: 60},
    );
    assert.equal(deriveHint(40, g), undefined);
  });

  it('returns undefined when there is no clue at all', () => {
    const g = graph([node(40, 'button')], {});
    assert.equal(deriveHint(40, g), undefined);
    assert.equal(deriveHint(999, g), undefined);
  });

  it('caps the total hint length', () => {
    const long = 'x'.repeat(200);
    const g = graph(
      [
        node(40, 'button', {attributes: {'data-testid': long}}),
        node(51, 'use', {attributes: {href: '#icon-trash'}}),
        node(60, 'li', {text: long}),
      ],
      {40: 60, 51: 40},
    );
    const hint = deriveHint(40, g);
    assert.ok(hint);
    assert.ok(hint!.length <= MAX_HINT_LENGTH);
    assert.ok(hint!.startsWith('testid:'));
  });

  it('sanitizes quotes and semicolons in clue values', () => {
    const g = graph(
      [node(40, 'button', {attributes: {'data-testid': 'a"b;c'}})],
      {},
    );
    assert.equal(deriveHint(40, g), "testid:a'b,c");
  });
});

describe('TESTID_ATTRS single source', () => {
  it('hints and the isolated-world selector share one attribute list', () => {
    assert.deepEqual(
      [...TESTID_ATTRS],
      ['data-testid', 'data-test-id', 'data-test', 'data-cy', 'data-qa'],
    );
    assert.ok(
      COMPUTE_UNIQUE_SELECTOR_FUNCTION.includes(JSON.stringify(TESTID_ATTRS)),
      'COMPUTE_UNIQUE_SELECTOR_FUNCTION must interpolate TESTID_ATTRS',
    );
  });
});

describe('deriveHints', () => {
  it('maps only candidates that produced a hint', () => {
    const g = graph(
      [
        node(40, 'button', {attributes: {'data-testid': 'del-1'}}),
        node(41, 'button'),
      ],
      {},
    );
    const hints = deriveHints(
      [{backendDOMNodeId: 40}, {backendDOMNodeId: 41}],
      g,
    );
    assert.deepEqual([...hints.entries()], [[40, 'testid:del-1']]);
  });
});
