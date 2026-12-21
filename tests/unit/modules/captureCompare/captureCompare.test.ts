/**
 * @license
 * Copyright 2026 Browser-CLI
 * SPDX-License-Identifier: Apache-2.0
 */

import assert from 'node:assert';
import {describe, it} from 'node:test';

import {
  canonicalize,
  compareCaptures,
  detectCaptureKind,
  flattenCapture,
} from '../../../../src/modules/captureCompare/diff.js';

const pageCapture = (extra: Record<string, unknown> = {}) => ({
  capturedAt: '2026-01-01T00:00:00.000Z',
  observationMs: 500,
  url: 'https://app.test/',
  title: 'Demo',
  completeness: 'complete',
  truncation: [],
  excluded: {},
  unavailable: [],
  snapshot: {snapshotId: 'snap-1', formattedText: '- button', nodeCount: 1},
  console: {total: 2, included: 2, messages: [{type: 'log', text: 'hi'}]},
  network: {
    total: 1,
    included: 1,
    requests: [{url: 'https://app.test/api', method: 'GET'}],
  },
  summary: {
    console: 2,
    network: 1,
    websockets: 0,
    scripts: 0,
    resources: 0,
    workers: 0,
    storageKeys: 0,
    snapshotNodes: 1,
  },
  ...extra,
});

const scenarioResult = (extra: Record<string, unknown> = {}) => ({
  name: 'login',
  status: 'ok',
  startUrl: 'https://app.test/',
  finalUrl: 'https://app.test/home',
  title: 'Home',
  startedAt: '2026-01-01T00:00:00.000Z',
  finishedAt: '2026-01-01T00:00:02.000Z',
  durationMs: 2000,
  steps: [
    {index: 0, stepId: 's1', action: 'click', status: 'ok', durationMs: 120},
  ],
  savedValues: {token: 'abc'},
  ...extra,
});

const apiSurface = (extra: Record<string, unknown> = {}) => ({
  totalGroups: 2,
  offset: 0,
  limit: 50,
  includeQueryParameterNames: false,
  groups: [
    {
      method: 'GET',
      origin: 'https://app.test',
      template: '/api/users/{id}',
      count: 1,
      statuses: [200],
      mimeTypes: ['application/json'],
    },
    {
      method: 'POST',
      origin: 'https://app.test',
      template: '/api/orders',
      count: 1,
      statuses: [201],
      mimeTypes: ['application/json'],
    },
  ],
  warnings: [],
  ...extra,
});

describe('capture kind detection', () => {
  it('detects page-capture, scenario, api-surface and unknown', () => {
    assert.equal(detectCaptureKind(pageCapture()), 'page-capture');
    assert.equal(detectCaptureKind(scenarioResult()), 'scenario');
    assert.equal(detectCaptureKind(apiSurface()), 'api-surface');
    assert.equal(detectCaptureKind({a: 1}), 'unknown');
    assert.equal(detectCaptureKind([]), 'unknown');
    assert.equal(detectCaptureKind(null), 'unknown');
  });
});

describe('capture projection and comparison', () => {
  it('ignores volatile fields by default', () => {
    const before = scenarioResult();
    const after = scenarioResult({
      startedAt: '2026-03-03T00:00:00.000Z',
      finishedAt: '2026-03-03T00:00:05.000Z',
      durationMs: 5000,
      steps: [
        {
          index: 0,
          stepId: 's1',
          action: 'click',
          status: 'ok',
          durationMs: 999,
        },
      ],
    });
    const result = compareCaptures(before, after);
    assert.equal(result.summary.added, 0);
    assert.equal(result.summary.removed, 0);
    assert.equal(result.summary.changed, 0);
    assert.deepEqual(result.kinds, {before: 'scenario', after: 'scenario'});
    assert.ok(result.ignoreKeys.includes('durationMs'));
  });

  it('reports changed, added and removed with structured paths', () => {
    const before = scenarioResult();
    const after = scenarioResult({
      status: 'failed',
      finalUrl: 'https://app.test/login',
      savedValues: {token: 'abc', csrf: 'xyz'},
      capture: {network: [{url: 'https://app.test/api/login', method: 'POST'}]},
    });
    const result = compareCaptures(before, after);
    const changedPaths = result.changed.map(c => c.path).sort();
    assert.deepEqual(changedPaths, ['finalUrl', 'status']);
    assert.equal(result.summary.added >= 2, true);
    const addedPaths = result.added.map(a => a.path);
    assert.ok(addedPaths.includes('savedValues.csrf'));
    assert.ok(addedPaths.includes('capture.network[]'));
    assert.equal(addedPaths.includes('savedValues.token'), false);

    const changedStatus = result.changed.find(c => c.path === 'status');
    assert.ok(changedStatus);
    assert.equal(changedStatus.before, 'ok');
    assert.equal(changedStatus.after, 'failed');

    const removedResult = compareCaptures(after, before);
    assert.ok(removedResult.removed.some(r => r.path === 'savedValues.csrf'));
  });

  it('compares page captures while ignoring observation timestamps', () => {
    const before = pageCapture();
    const after = pageCapture({
      capturedAt: '2026-02-02T00:00:00.000Z',
      observationMs: 9000,
      summary: {
        console: 3,
        network: 1,
        websockets: 0,
        scripts: 0,
        resources: 0,
        workers: 0,
        storageKeys: 0,
        snapshotNodes: 1,
      },
      console: {
        total: 3,
        included: 3,
        messages: [
          {type: 'log', text: 'hi'},
          {type: 'warn', text: 'careful'},
        ],
      },
    });
    const result = compareCaptures(before, after);
    assert.equal(result.summary.changed, 3);
    assert.ok(result.added.some(a => a.path === 'console.messages[]'));
    assert.equal(
      result.removed.some(r => r.path.startsWith('snapshot')),
      false,
    );
    assert.equal(
      result.added.some(a => a.path.startsWith('snapshot')),
      false,
    );
    assert.equal(
      result.removed.some(a => a.path.startsWith('snapshot')),
      false,
    );
  });

  it('treats array order as insignificant', () => {
    const before = {tags: ['a', 'b', 'c']};
    const after = {tags: ['c', 'a', 'b']};
    const result = compareCaptures(before, after);
    assert.equal(
      result.summary.added + result.summary.removed + result.summary.changed,
      0,
    );
  });

  it('ignores api-surface pagination fields but compares groups', () => {
    const before = apiSurface();
    const after = apiSurface({
      offset: 50,
      limit: 100,
      totalGroups: 3,
      groups: [
        {
          method: 'GET',
          origin: 'https://app.test',
          template: '/api/users/{id}',
          count: 2,
          statuses: [200],
          mimeTypes: ['application/json'],
        },
        {
          method: 'POST',
          origin: 'https://app.test',
          template: '/api/orders',
          count: 1,
          statuses: [201],
          mimeTypes: ['application/json'],
        },
        {
          method: 'DELETE',
          origin: 'https://app.test',
          template: '/api/orders/{id}',
          count: 1,
          statuses: [204],
          mimeTypes: [],
        },
      ],
    });
    const result = compareCaptures(before, after);
    assert.equal(
      result.changed.some(c => c.path === 'offset'),
      false,
    );
    assert.equal(
      result.changed.some(c => c.path === 'limit'),
      false,
    );
    assert.ok(result.changed.some(c => c.path === 'totalGroups'));
    assert.equal(
      result.changed.some(c => c.path.startsWith('groups')),
      false,
    );
    assert.equal(result.removed.filter(r => r.path === 'groups[]').length, 1);
    assert.equal(result.added.filter(a => a.path === 'groups[]').length, 2);
  });

  it('supports custom ignoreKeys/ignorePaths and entry limits', () => {
    const before = {a: 1, nested: {keep: 1, skip: 1}};
    const after = {a: 2, nested: {keep: 1, skip: 2}};
    const ignored = compareCaptures(before, after, {
      ignoreKeys: ['a'],
      ignorePaths: ['nested.skip'],
    });
    assert.equal(ignored.summary.changed, 0);
    assert.ok(ignored.ignoreKeys.includes('a'));

    const many = compareCaptures({}, {x: [1, 2, 3, 4, 5]}, {maxEntries: 2});
    assert.equal(many.added.length, 2);
    assert.equal(many.summary.added, 5);
    assert.equal(many.truncated, true);
  });

  it('notes unknown or mismatched input kinds', () => {
    const result = compareCaptures({a: 1}, [{x: 1}], {});
    assert.equal(result.kinds.before, 'unknown');
    assert.equal(result.notes.length >= 1, true);
    assert.equal(result.summary.added, 1);
    assert.equal(result.summary.removed, 1);
  });

  it('canonicalize drops ignored keys and sorts objects/arrays', () => {
    const a = canonicalize({b: 2, a: 1, skip: 'x'}, new Set(['skip']));
    const b = canonicalize({a: 1, b: 2}, new Set());
    assert.equal(a, b);
    const arr1 = canonicalize([{y: 2, x: 1}, {z: 3}], new Set());
    const arr2 = canonicalize([{z: 3}, {x: 1, y: 2}], new Set());
    assert.equal(arr1, arr2);
    assert.equal(flattenCapture({a: [1, 1, 2]}).size, 2);
  });
});
