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

describe('Tier 1: control hints for ambiguous controls', () => {
  let server: FixtureServerHandle;
  let session: BrowserSessionHandle;

  before(async () => {
    server = await startFixtureServer();
    session = await startIsolatedBrowserSession('t1-hints', {
      profile: 'full',
      initialUrl: `${server.baseUrl}/hints`,
    });
  });

  after(async () => {
    await session.stop();
    await server.close();
  });

  it('gives duplicated icon buttons distinct hints and clicks the exact uid', async () => {
    const envCtx = session.envCtx;
    await runCliJson(['navigate_page', `${server.baseUrl}/hints`], envCtx);

    const snapRes = await runCliJson(['take_snapshot', '--mode', 'ax'], envCtx);
    const structured = getStructured(snapRes);
    const outline = String(structured.textOutline ?? '');
    assert.ok(
      outline.includes('hint="testid:del-123; icon:icon-trash; in:Order #123"'),
      outline,
    );
    assert.ok(
      outline.includes('hint="class:fa-trash; in:Order #456"'),
      outline,
    );

    const hints = structured.hints as Record<string, string>;
    assert.ok(hints && Object.keys(hints).length === 2);
    const secondUid = Object.entries(hints).find(([, hint]) =>
      hint.includes('fa-trash'),
    )?.[0];
    assert.ok(
      secondUid,
      `expected a hint uid for the fa-trash button: ${JSON.stringify(hints)}`,
    );

    await runCliJson(['click', secondUid!], envCtx);
    const evalRes = await runCliJson(
      ['evaluate_script', '() => window.__hinted'],
      envCtx,
    );
    const data = getStructured(evalRes).data as {value?: unknown};
    assert.equal(data?.value, 'del-456');
  });

  it('emits no hints when the page has no ambiguous controls', async () => {
    const envCtx = session.envCtx;
    await runCliJson(['navigate_page', `${server.baseUrl}/console`], envCtx);

    const snapRes = await runCliJson(['take_snapshot', '--mode', 'ax'], envCtx);
    const structured = getStructured(snapRes);
    const outline = String(structured.textOutline ?? '');
    assert.equal(outline.includes('hint='), false, outline);
    assert.equal(structured.hints, undefined);
  });
});
