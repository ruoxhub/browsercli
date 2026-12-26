/**
 * @license
 * Copyright 2026 Browser-CLI
 * SPDX-License-Identifier: Apache-2.0
 */

import assert from 'node:assert/strict';
import {after, before, describe, it} from 'node:test';

import {
  startIsolatedBrowserSession,
  type BrowserSessionHandle,
} from '../helpers/browserFixture.js';
import {runCliJson} from '../helpers/cliRunner.js';
import {
  startFixtureServer,
  type FixtureServerHandle,
} from '../helpers/fixtureServer.js';

interface ToolResponseJson {
  structuredContent?: Record<string, unknown>;
}

function getStructured(res: {json: unknown}): Record<string, unknown> {
  const body = res.json as ToolResponseJson;
  assert.ok(
    body.structuredContent,
    'Expected structuredContent in JSON output',
  );
  return body.structuredContent;
}

interface ObservationShape {
  waitedMs: number;
  settled: boolean;
  requests: Array<{
    method: string;
    url: string;
    resourceType: string;
    status?: number;
  }>;
  pending: Array<{url: string}>;
  failed: Array<{url: string; error?: string}>;
  pageErrors: string[];
  snapshot?: {status: string; reason?: string; lines: string[]};
}

describe('Tier 1: post-action observation and fill read-back warnings', () => {
  let server: FixtureServerHandle;
  let session: BrowserSessionHandle;

  before(async () => {
    server = await startFixtureServer();
    session = await startIsolatedBrowserSession('t1-observe', {
      profile: 'full',
      initialUrl: `${server.baseUrl}/observe`,
    });
  });

  after(async () => {
    await session.stop();
    await server.close();
  });

  it('reports requests, pending, failures, page errors and a snapshot delta', async () => {
    const envCtx = session.envCtx;
    await runCliJson(['navigate_page', `${server.baseUrl}/observe`], envCtx);
    // 先拍一次快照建立 revision 基线
    await runCliJson(['take_snapshot', '--mode', 'ax'], envCtx);

    const res = await runCliJson(['click', '#fire', '--observe'], envCtx);
    const structured = getStructured(res);
    const observation = structured.observation as ObservationShape;
    assert.ok(observation, 'observation payload is missing');
    assert.equal(observation.settled, false);
    assert.ok(
      observation.requests.some(req => req.url.includes('/api/sign')),
      JSON.stringify(observation.requests),
    );
    assert.ok(
      observation.pending.some(req => req.url.includes('/api/slow')),
      JSON.stringify(observation.pending),
    );
    assert.ok(
      observation.pageErrors.some(err => err.includes('observe fixture')),
      JSON.stringify(observation.pageErrors),
    );
    assert.equal(observation.snapshot?.status, 'delta');
  });

  it('falls back to a full snapshot with no_baseline when nothing was captured before', async () => {
    const envCtx = session.envCtx;
    // 全新页面从未拍过快照：没有 revision 基线
    const newPage = await runCliJson(
      ['new_page', '--url', `${server.baseUrl}/form`],
      envCtx,
    );
    const pageId = (getStructured(newPage).data as {pageId: string}).pageId;
    try {
      const res = await runCliJson(
        ['click', '#submit-btn', '--observe'],
        envCtx,
      );
      const observation = getStructured(res).observation as ObservationShape;
      assert.equal(observation.snapshot?.status, 'full');
      assert.equal(observation.snapshot?.reason, 'no_baseline');
    } finally {
      await runCliJson(['close_page', pageId], envCtx);
    }
  });

  it('warns value_truncated for maxlength inputs without changing success', async () => {
    const envCtx = session.envCtx;
    await runCliJson(['navigate_page', `${server.baseUrl}/observe`], envCtx);
    const res = await runCliJson(['fill', '#short', 'abcdefgh'], envCtx);
    const structured = getStructured(res);
    assert.equal(structured.success, true);
    const warnings = structured.warnings as Array<Record<string, unknown>>;
    assert.deepEqual(warnings, [
      {
        code: 'value_truncated',
        uid: null,
        target: '#short',
        expected: 'abcdefgh',
        actual: 'abcd',
      },
    ]);
  });

  it('warns value_rewritten for a mask-rewritten value', async () => {
    const envCtx = session.envCtx;
    await runCliJson(['navigate_page', `${server.baseUrl}/observe`], envCtx);
    const res = await runCliJson(['fill', '#masked', '13800138000'], envCtx);
    const structured = getStructured(res);
    assert.equal(structured.success, true);
    const warnings = structured.warnings as Array<Record<string, unknown>>;
    assert.equal(warnings?.[0]?.code, 'value_rewritten');
    assert.equal(warnings?.[0]?.target, '#masked');
  });

  it('redacts password read-back warnings to lengths only', async () => {
    const envCtx = session.envCtx;
    await runCliJson(['navigate_page', `${server.baseUrl}/observe`], envCtx);
    const res = await runCliJson(['fill', '#pwd', 'hunter2'], envCtx);
    const structured = getStructured(res);
    assert.equal(structured.success, true);
    const warnings = structured.warnings as Array<Record<string, unknown>>;
    // password 框一致时无 warning；值被改写时只暴露长度
    if (warnings?.length) {
      assert.equal(typeof warnings[0]?.expected, 'number');
      assert.equal(JSON.stringify(warnings).includes('hunter2'), false);
    }
  });
});
