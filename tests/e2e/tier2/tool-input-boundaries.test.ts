/**
 * @license
 * Copyright 2026 Browser-CLI
 * SPDX-License-Identifier: Apache-2.0
 */

import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {after, before, describe, it} from 'node:test';

import {
  startIsolatedBrowserSession,
  type BrowserSessionHandle,
} from '../helpers/browserFixture.js';
import {runCli, runCliJson} from '../helpers/cliRunner.js';
import {
  startFixtureServer,
  type FixtureServerHandle,
} from '../helpers/fixtureServer.js';
import {
  connectIpc,
  IpcRpcError,
  type IpcClient,
} from '../helpers/ipcClient.js';

interface ToolInvokeEnvelope {
  structuredContent?: {
    success?: boolean;
    message?: string;
    _referenceOverValue?: boolean;
    artifactPath?: string;
    totalBytes?: number;
    data?: Record<string, unknown> & {value?: unknown};
    extensions?: unknown[];
  };
}

async function invokeTool(
  ipc: IpcClient,
  tool: string,
  params: Record<string, unknown> = {},
): Promise<ToolInvokeEnvelope> {
  return await ipc.call<ToolInvokeEnvelope>('tool.invoke', {tool, params});
}

async function expectIpcError(
  ipc: IpcClient,
  tool: string,
  params: Record<string, unknown>,
  allowedCodes: string[],
  messagePattern?: RegExp,
): Promise<IpcRpcError> {
  let caught: IpcRpcError | undefined;
  await assert.rejects(
    async () => {
      await ipc.call('tool.invoke', {tool, params});
    },
    err => {
      assert.ok(
        err instanceof IpcRpcError,
        `Expected IpcRpcError for ${tool}, got ${String(err)}`,
      );
      assert.ok(
        allowedCodes.includes(err.code),
        `Expected ${tool} error code in [${allowedCodes.join(', ')}], got ${err.code}: ${err.message}`,
      );
      if (messagePattern) {
        assert.match(
          err.message,
          messagePattern,
          `Unexpected error message for ${tool}: ${err.message}`,
        );
      }
      caught = err;
      return true;
    },
  );
  assert.ok(caught);
  return caught;
}

async function expectCliNonZero(
  args: string[],
  session: BrowserSessionHandle,
  stderrPattern: RegExp,
): Promise<void> {
  const res = await runCli(args, session.envCtx);
  assert.notEqual(
    res.status,
    0,
    `Expected non-zero exit for "browsercli ${args.join(' ')}", got 0.\nSTDOUT:\n${res.stdout}`,
  );
  assert.match(
    res.stderr,
    stderrPattern,
    `Expected stderr matching ${stderrPattern} for "${args.join(' ')}", got:\n${res.stderr}`,
  );
}

describe('Tier 2: Tool Input Boundaries & Negative Contracts Across All 21 Domains (F2, F7, F9-F29)', () => {
  let server: FixtureServerHandle;
  let session: BrowserSessionHandle;
  let ipc: IpcClient;

  before(async () => {
    server = await startFixtureServer();
    session = await startIsolatedBrowserSession('t2-tools', {
      profile: 'full',
    });
    ipc = await connectIpc(session.socketPath);
  });

  after(async () => {
    ipc.close();
    await session.stop();
    await server.close();
  });

  it('F2 & F7: enforces PAGE_REQUIRED, PAGE_NOT_FOUND, unknown flags, and 16384 vs 16385 byte UTF-8 boundary', async () => {
    // 0 open pages -> PAGE_REQUIRED
    await expectIpcError(
      ipc,
      'evaluate_script',
      {function: '() => 1'},
      ['PAGE_REQUIRED'],
    );

    // Open initial page
    await invokeTool(ipc, 'new_page', {url: `${server.baseUrl}/`});

    // Explicit nonexistent pageId -> PAGE_NOT_FOUND (both IPC & CLI)
    await expectIpcError(
      ipc,
      'evaluate_script',
      {function: '() => 1', pageId: 'nonexistent-page-999'},
      ['PAGE_NOT_FOUND'],
    );
    await expectCliNonZero(
      ['evaluate_script', '() => 1', '--pageId', 'nonexistent-page-999'],
      session,
      /PAGE_NOT_FOUND/,
    );

    // Unknown argument key -> VALIDATION
    await expectIpcError(
      ipc,
      'evaluate_script',
      {function: '() => 1', bogusFlagKey: 'x'},
      ['VALIDATION'],
    );

    // Exact 16384 vs 16385 UTF-8 byte boundary via evaluate_script (ASCII & multi-byte UTF-8)
    const str16384 = 'a'.repeat(16384);
    const res16384 = await invokeTool(ipc, 'evaluate_script', {
      function: `(s) => s`,
      args: [str16384],
    });
    assert.equal(res16384.structuredContent?._referenceOverValue, undefined);
    assert.equal(res16384.structuredContent?.data?.value, str16384);
    assert.equal(
      Buffer.byteLength(
        String(res16384.structuredContent?.data?.value),
        'utf-8',
      ),
      16384,
    );

    // 5461 * 3 + 2 = 16385 UTF-8 bytes
    const str16385Utf8 = '中'.repeat(5461) + 'ab';
    assert.equal(Buffer.byteLength(str16385Utf8, 'utf-8'), 16385);
    const res16385 = await invokeTool(ipc, 'evaluate_script', {
      function: `(s) => s`,
      args: [str16385Utf8],
    });
    if (res16385.structuredContent?._referenceOverValue === true) {
      assert.ok((res16385.structuredContent.totalBytes ?? 0) > 16384);
      assert.ok(res16385.structuredContent.artifactPath);
      assert.equal(fs.existsSync(res16385.structuredContent.artifactPath), true);
    } else {
      assert.equal(res16385.structuredContent?.data?.value, str16385Utf8);
      assert.equal(
        Buffer.byteLength(
          String(res16385.structuredContent?.data?.value),
          'utf-8',
        ),
        16385,
      );
    }

    // >32KB /api/large network response detail via get_network_request --fullBody true
    await invokeTool(ipc, 'clear_network_requests');
    await invokeTool(ipc, 'evaluate_script', {
      function: 'async () => await (await fetch("/api/large")).json()',
    });
    const largeNetList = await invokeTool(ipc, 'list_network_requests', {
      urlFilter: '/api/large',
    });
    const largeReq = (
      largeNetList.structuredContent?.data as {requests: Array<{reqid: number}>}
    ).requests[0];
    assert.ok(largeReq);
    const largeDetail = await invokeTool(ipc, 'get_network_request', {
      reqid: largeReq.reqid,
      fullBody: true,
    });
    const detailBytes = Buffer.byteLength(
      JSON.stringify(largeDetail.structuredContent),
      'utf-8',
    );
    assert.ok(detailBytes > 16384);
  });

  it('F9, F10, F11, F14 & F28: covers anti-debug, collector, console, diagnostics, and script boundaries', async () => {
    await invokeTool(ipc, 'navigate_page', {url: `${server.baseUrl}/`});

    // F9: anti-debug (2 tools)
    await expectIpcError(
      ipc,
      'anti_anti_debug',
      {features: ['badFeature']},
      ['VALIDATION'],
    );
    await expectIpcError(
      ipc,
      'anti_anti_debug',
      {pageId: '999'},
      ['PAGE_NOT_FOUND'],
    );
    const emptyAnti = await invokeTool(ipc, 'anti_anti_debug', {features: []});
    assert.equal(emptyAnti.structuredContent?.success, true);

    await expectIpcError(
      ipc,
      'bypass_debugger',
      {targets: ['setTimeout']},
      ['VALIDATION'],
    );
    await expectIpcError(
      ipc,
      'bypass_debugger',
      {pageId: '999'},
      ['PAGE_NOT_FOUND'],
    );
    const emptyBypass = await invokeTool(ipc, 'bypass_debugger', {targets: []});
    assert.equal(emptyBypass.structuredContent?.success, true);

    // F10: collector (4 tools)
    await expectIpcError(ipc, 'collect_code', {}, ['VALIDATION']);
    await expectIpcError(ipc, 'collect_code', {url: ''}, ['VALIDATION']);
    await expectIpcError(
      ipc,
      'collect_code',
      {url: `${server.baseUrl}/`, maxTotalSize: 0},
      ['VALIDATION'],
    );
    await expectIpcError(
      ipc,
      'collect_code',
      {url: `${server.baseUrl}/`, maxTotalSize: 1.5},
      ['VALIDATION'],
    );
    await expectIpcError(
      ipc,
      'collect_code',
      {url: `${server.baseUrl}/`, limit: 0},
      ['VALIDATION'],
    );
    await expectIpcError(
      ipc,
      'collect_code',
      {url: `${server.baseUrl}/`, topN: 0},
      ['VALIDATION'],
    );
    await expectIpcError(
      ipc,
      'collect_code',
      {url: `${server.baseUrl}/`, smartMode: 'badMode'},
      ['VALIDATION'],
    );
    await expectCliNonZero(
      ['collect_code', `${server.baseUrl}/`, '--smartMode', 'badMode'],
      session,
      /Invalid values|badMode/i,
    );
    await expectIpcError(
      ipc,
      'collect_code',
      {url: 'not-a-url'},
      ['RUNTIME'],
    );
    await expectIpcError(
      ipc,
      'collect_code',
      {url: `${server.baseUrl}/`, pageId: '999'},
      ['PAGE_NOT_FOUND'],
    );

    await expectIpcError(
      ipc,
      'collection_diff',
      {previous: '{bad' as unknown as unknown[]},
      ['VALIDATION'],
    );
    await expectIpcError(
      ipc,
      'collection_diff',
      {current: {} as unknown as unknown[]},
      ['RUNTIME', 'VALIDATION'],
    );
    const targetsOk = await invokeTool(ipc, 'list_targets');
    assert.equal(targetsOk.structuredContent?.success, true);

    await expectIpcError(ipc, 'dump_target_scripts', {}, ['VALIDATION']);
    await expectIpcError(
      ipc,
      'dump_target_scripts',
      {targetId: ''},
      ['VALIDATION'],
    );
    await expectIpcError(
      ipc,
      'dump_target_scripts',
      {targetId: 'no-such-target-999'},
      ['NOT_FOUND', 'RUNTIME'],
    );

    // F11: console (2 tools)
    await expectIpcError(
      ipc,
      'list_console_messages',
      {pageSize: 0},
      ['VALIDATION'],
    );
    await expectIpcError(
      ipc,
      'list_console_messages',
      {pageIdx: -1},
      ['VALIDATION'],
    );
    await expectIpcError(
      ipc,
      'list_console_messages',
      {pageIdx: 1.5},
      ['VALIDATION'],
    );
    await expectIpcError(
      ipc,
      'list_console_messages',
      {types: ['bogus_console_type']},
      ['VALIDATION'],
    );
    await expectIpcError(
      ipc,
      'list_console_messages',
      {pageId: '999'},
      ['PAGE_NOT_FOUND'],
    );
    const outOfRangeConsole = await invokeTool(ipc, 'list_console_messages', {
      pageIdx: 9999,
    });
    assert.deepEqual(
      (outOfRangeConsole.structuredContent?.data as {messages: unknown[]})
        .messages,
      [],
    );

    await expectIpcError(
      ipc,
      'get_console_message',
      {msgid: 'abc' as unknown as number},
      ['VALIDATION'],
    );
    await expectIpcError(
      ipc,
      'get_console_message',
      {msgid: 1, pageId: '999'},
      ['PAGE_NOT_FOUND'],
    );
    // Quirk: nonexistent msgid returns success:true with type:'error'
    const missingMsgRes = await invokeTool(ipc, 'get_console_message', {
      msgid: 999999,
    });
    assert.equal(missingMsgRes.structuredContent?.success, true);
    assert.equal(
      (missingMsgRes.structuredContent?.data as {type?: string}).type,
      'error',
    );

    // F14: diagnostics (1 tool)
    await expectIpcError(
      ipc,
      'diagnose_environment',
      {checks: 'node_version' as unknown as string[]},
      ['VALIDATION'],
    );
    const unknownCheckRes = await invokeTool(ipc, 'diagnose_environment', {
      checks: ['nonexistent_check'],
    });
    assert.equal(
      (unknownCheckRes.structuredContent?.data as {status?: string}).status,
      'ok',
    );
    assert.deepEqual(
      (unknownCheckRes.structuredContent?.data as {checks?: unknown[]}).checks,
      [],
    );

    // F28: script (evaluate_script)
    await expectIpcError(ipc, 'evaluate_script', {}, ['VALIDATION']);
    const dummyScriptPath = path.join(session.envCtx.workspaceDir, 'dummy.js');
    fs.writeFileSync(dummyScriptPath, '() => 1', 'utf-8');
    await expectIpcError(
      ipc,
      'evaluate_script',
      {function: '() => 1', sourcePath: dummyScriptPath},
      ['VALIDATION'],
    );
    await expectIpcError(
      ipc,
      'evaluate_script',
      {function: '1 + 1', format: 'script', args: ['x']},
      ['VALIDATION'],
    );
    for (const badSyntax of ['() => {', "'unterminated", '/* unclosed']) {
      await expectIpcError(
        ipc,
        'evaluate_script',
        {function: badSyntax},
        ['VALIDATION'],
      );
    }
    await expectIpcError(
      ipc,
      'evaluate_script',
      {sourcePath: path.join(session.envCtx.workspaceDir, 'missing.js')},
      ['NOT_FOUND'],
    );
    const emptyScriptPath = path.join(session.envCtx.workspaceDir, 'empty.js');
    fs.writeFileSync(emptyScriptPath, '   ', 'utf-8');
    await expectIpcError(
      ipc,
      'evaluate_script',
      {sourcePath: emptyScriptPath},
      ['VALIDATION'],
    );
    await expectIpcError(
      ipc,
      'evaluate_script',
      {function: '() => 1', timeoutMs: 0},
      ['VALIDATION'],
    );
    await expectIpcError(
      ipc,
      'evaluate_script',
      {function: '() => 1', timeoutMs: 300001},
      ['VALIDATION'],
    );
    await expectIpcError(
      ipc,
      'evaluate_script',
      {function: '() => 1', frameId: 'BAD_FRAME_ID'},
      ['RUNTIME'],
    );
    await expectIpcError(
      ipc,
      'evaluate_script',
      {function: '() => 1', context: 'content-script'},
      ['RUNTIME', 'NOT_FOUND'],
    );

    // Timeout enforcement on isolated temp tab
    const tmpTab = await invokeTool(ipc, 'new_page', {url: `${server.baseUrl}/`});
    const tmpPageId = (tmpTab.structuredContent?.data as {pageId: string}).pageId;
    try {
      await expectIpcError(
        ipc,
        'evaluate_script',
        {function: '() => new Promise(() => {})', timeoutMs: 150},
        ['RUNTIME'],
        /timed out/i,
      );
    } finally {
      await invokeTool(ipc, 'close_page', {pageId: tmpPageId});
    }
  });

  it('F12, F15, F16, F19, F21, F22 & F24: covers css, dialog, dom, frames, input, navigation, and page boundaries', async () => {
    // F19: frames (2 tools) & child-frame restrictions for F12/F16
    await invokeTool(ipc, 'navigate_page', {url: `${server.baseUrl}/iframe`});
    await expectIpcError(ipc, 'list_frames', {pageId: '999'}, ['PAGE_NOT_FOUND']);
    await expectIpcError(ipc, 'select_frame', {}, ['VALIDATION']);
    await expectIpcError(ipc, 'select_frame', {frameIdx: -1}, ['VALIDATION']);
    await expectIpcError(ipc, 'select_frame', {frameIdx: 1.5}, ['VALIDATION']);
    await expectIpcError(ipc, 'select_frame', {frameIdx: 999}, ['VALIDATION']);

    await invokeTool(ipc, 'select_frame', {frameIdx: 1});
    try {
      await expectIpcError(
        ipc,
        'get_css_styles',
        {selector: '#child-text'},
        ['FRAME_REQUIRED'],
      );
      await expectIpcError(
        ipc,
        'reveal_in_devtools',
        {selector: '#child-text'},
        ['FRAME_REQUIRED'],
      );
    } finally {
      await invokeTool(ipc, 'select_frame', {frameIdx: 0});
    }

    // F12: css (1 tool) & F16: dom (5 tools)
    await invokeTool(ipc, 'navigate_page', {url: `${server.baseUrl}/`});
    await expectIpcError(ipc, 'get_css_styles', {}, ['VALIDATION']);
    await expectIpcError(
      ipc,
      'get_css_styles',
      {selector: '#status-text', pageSize: 0},
      ['VALIDATION'],
    );
    await expectIpcError(
      ipc,
      'get_css_styles',
      {selector: '#status-text', pageIdx: -1},
      ['VALIDATION'],
    );
    await expectIpcError(
      ipc,
      'get_css_styles',
      {selector: 'div[unclosed'},
      ['VALIDATION'],
    );
    await expectIpcError(
      ipc,
      'get_css_styles',
      {uid: '999_999'},
      ['RUNTIME'],
    );

    await expectIpcError(ipc, 'query_dom', {selector: ''}, ['VALIDATION']);
    await expectIpcError(
      ipc,
      'query_dom',
      {selector: 'button', limit: 0},
      ['VALIDATION'],
    );
    await expectIpcError(
      ipc,
      'query_dom',
      {selector: 'div[unclosed'},
      ['VALIDATION'],
    );
    const missingDom = await invokeTool(ipc, 'query_dom', {
      selector: '#does-not-exist-999',
    });
    assert.equal(missingDom.structuredContent?.data, null);

    await expectIpcError(
      ipc,
      'get_dom_structure',
      {maxDepth: 0},
      ['VALIDATION'],
    );
    await expectIpcError(
      ipc,
      'get_dom_structure',
      {maxDepth: 1.5},
      ['VALIDATION'],
    );
    await expectIpcError(
      ipc,
      'find_clickable_elements',
      {pageId: '999'},
      ['PAGE_NOT_FOUND'],
    );
    const noClickables = await invokeTool(ipc, 'find_clickable_elements', {
      filterText: 'zzz_never_matches_999',
    });
    assert.deepEqual(noClickables.structuredContent?.data, []);

    await expectIpcError(ipc, 'take_snapshot', {mode: 'dom'}, ['VALIDATION']);
    await expectCliNonZero(
      ['take_snapshot', '--mode', 'dom'],
      session,
      /Invalid values|dom/i,
    );
    await expectIpcError(
      ipc,
      'take_snapshot',
      {filePath: '../../escape.txt'},
      ['RUNTIME'],
    );

    await expectIpcError(
      ipc,
      'reveal_in_devtools',
      {selector: ''},
      ['VALIDATION'],
    );
    await expectIpcError(
      ipc,
      'reveal_in_devtools',
      {selector: '#main-heading', durationMs: 199},
      ['VALIDATION'],
    );
    await expectIpcError(
      ipc,
      'reveal_in_devtools',
      {selector: '#main-heading', durationMs: 30001},
      ['VALIDATION'],
    );
    await expectIpcError(
      ipc,
      'reveal_in_devtools',
      {selector: 'div['},
      ['VALIDATION'],
    );
    const revealMin = await invokeTool(ipc, 'reveal_in_devtools', {
      selector: '#main-heading',
      durationMs: 200,
    });
    assert.equal(revealMin.structuredContent?.success, true);

    // F15: dialog (1 tool) + blockedByDialog [PREREQUISITE]
    await expectIpcError(ipc, 'handle_dialog', {}, ['VALIDATION']);
    await expectIpcError(
      ipc,
      'handle_dialog',
      {action: 'ignore'},
      ['VALIDATION'],
    );
    await expectCliNonZero(
      ['handle_dialog', '--action', 'ignore'],
      session,
      /Invalid values|ignore/i,
    );
    await expectIpcError(
      ipc,
      'handle_dialog',
      {action: 'accept', pageId: '999'},
      ['PAGE_NOT_FOUND'],
    );

    const dlgTab = await invokeTool(ipc, 'new_page', {
      url: `${server.baseUrl}/dialog`,
    });
    const dlgPageId = (dlgTab.structuredContent?.data as {pageId: string}).pageId;
    try {
      // No dialog open -> NOT_FOUND
      await expectIpcError(
        ipc,
        'handle_dialog',
        {action: 'accept'},
        ['NOT_FOUND'],
      );
      // Open alert -> blockedByDialog tool returns PREREQUISITE until handled
      await invokeTool(ipc, 'click', {selector: '#btn-alert'});
      await expectIpcError(
        ipc,
        'evaluate_script',
        {function: '() => 1'},
        ['PREREQUISITE'],
      );
      await invokeTool(ipc, 'handle_dialog', {action: 'accept'});
    } finally {
      await invokeTool(ipc, 'close_page', {pageId: dlgPageId});
    }

    // F21: input (8 tools)
    await invokeTool(ipc, 'navigate_page', {url: `${server.baseUrl}/form`});
    await expectIpcError(ipc, 'click', {}, ['VALIDATION']);
    await expectIpcError(
      ipc,
      'click',
      {selector: '#submit-btn', timeoutMs: 0},
      ['VALIDATION'],
    );
    await expectIpcError(
      ipc,
      'click',
      {selector: '#submit-btn', timeoutMs: 300001},
      ['VALIDATION'],
    );
    await expectIpcError(ipc, 'click', {selector: 'div['}, ['VALIDATION']);
    await expectIpcError(ipc, 'click', {uid: '999_999'}, ['RUNTIME']);
    await expectIpcError(
      ipc,
      'click',
      {selector: '#no-such-btn-999', timeoutMs: 150},
      ['TIMEOUT'],
    );

    await expectIpcError(ipc, 'press_key', {key: ''}, ['VALIDATION']);
    await expectIpcError(
      ipc,
      'press_key',
      {key: 'NotARealKey999'},
      ['RUNTIME'],
    );

    await expectIpcError(ipc, 'fill', {selector: '#name-input'}, ['VALIDATION']);
    await expectIpcError(
      ipc,
      'fill',
      {selector: '#name-input', value: ''},
      ['VALIDATION'],
    );
    await expectIpcError(ipc, 'fill', {value: 'abc'}, ['VALIDATION']);
    await expectIpcError(
      ipc,
      'fill',
      {selector: '#name-input', value: 'abc', timeoutMs: 0},
      ['VALIDATION'],
    );
    await expectIpcError(
      ipc,
      'fill',
      {selector: '#no-such-inp-999', value: 'abc', timeoutMs: 150},
      ['NOT_FOUND', 'TIMEOUT'],
    );

    await expectIpcError(
      ipc,
      'fill_form',
      {elements: []},
      ['VALIDATION'],
    );
    await expectIpcError(
      ipc,
      'fill_form',
      {elements: [{value: 'x'}]},
      ['VALIDATION'],
    );
    await expectIpcError(
      ipc,
      'fill_form',
      {elements: [{selector: '#no-such-inp', value: 'x'}], timeoutMs: 150},
      ['TIMEOUT', 'NOT_FOUND'],
    );

    await expectIpcError(
      ipc,
      'upload_file',
      {filePath: '/tmp/x.txt'},
      ['VALIDATION'],
    );
    await expectIpcError(
      ipc,
      'upload_file',
      {selector: '#file-input'},
      ['VALIDATION'],
    );
    await expectIpcError(
      ipc,
      'upload_file',
      {selector: '#file-input', filePath: '/no/such/upload-file-999.txt'},
      ['RUNTIME'],
    );

    await expectIpcError(ipc, 'hover', {}, ['VALIDATION']);
    await expectIpcError(ipc, 'hover', {selector: 'div['}, ['VALIDATION']);
    await expectIpcError(ipc, 'hover', {uid: '999_999'}, ['RUNTIME']);

    await expectIpcError(
      ipc,
      'drag',
      {fromSelector: '#drag-source'},
      ['VALIDATION'],
    );
    await expectIpcError(
      ipc,
      'drag',
      {fromUid: '999_999', toSelector: '#drag-target'},
      ['RUNTIME'],
    );

    await expectIpcError(ipc, 'click_at', {x: 10}, ['VALIDATION']);
    await expectIpcError(ipc, 'click_at', {}, ['VALIDATION']);
    await expectIpcError(
      ipc,
      'click_at',
      {x: 10, y: 'abc' as unknown as number},
      ['VALIDATION'],
    );
    const negClickAt = await invokeTool(ipc, 'click_at', {x: -50, y: -50});
    assert.equal(negClickAt.structuredContent?.success, true);

    // Ambiguous selector on / (multiple <button> elements)
    await invokeTool(ipc, 'navigate_page', {url: `${server.baseUrl}/`});
    await expectIpcError(
      ipc,
      'click',
      {selector: 'button'},
      ['ELEMENT_LOCATOR_AMBIGUOUS'],
    );
    await expectIpcError(
      ipc,
      'hover',
      {selector: 'button'},
      ['ELEMENT_LOCATOR_AMBIGUOUS'],
    );

    // F22: navigation (5 tools)
    await expectIpcError(ipc, 'select_page', {}, ['VALIDATION']);
    await expectIpcError(ipc, 'select_page', {pageIdx: -1}, ['VALIDATION']);
    await expectIpcError(ipc, 'select_page', {pageIdx: 1.5}, ['VALIDATION']);
    await expectIpcError(
      ipc,
      'select_page',
      {pageIdx: 999},
      ['NOT_FOUND', 'PAGE_NOT_FOUND'],
    );
    await expectIpcError(
      ipc,
      'select_page',
      {pageId: 'nonexistent-999'},
      ['NOT_FOUND', 'PAGE_NOT_FOUND'],
    );

    await expectIpcError(ipc, 'new_page', {url: ''}, ['VALIDATION']);
    await expectIpcError(
      ipc,
      'new_page',
      {url: `${server.baseUrl}/`, preloadPreset: 'bad_preset'},
      ['VALIDATION'],
    );
    await expectIpcError(
      ipc,
      'new_page',
      {url: 'http://127.0.0.1:1/', timeout: 500},
      ['RUNTIME'],
    );

    await expectIpcError(
      ipc,
      'navigate_page',
      {type: 'url'},
      ['VALIDATION'],
    );
    await expectCliNonZero(
      ['navigate_page', '--type', 'jump'],
      session,
      /Invalid values|jump/i,
    );
    await expectIpcError(
      ipc,
      'navigate_page',
      {url: 'http://127.0.0.1:1/', timeout: 500},
      ['RUNTIME'],
    );
    await expectIpcError(
      ipc,
      'navigate_page',
      {type: 'reload', pageId: '999'},
      ['PAGE_NOT_FOUND'],
    );

    await expectIpcError(ipc, 'close_page', {}, ['VALIDATION']);
    await expectIpcError(ipc, 'close_page', {pageIdx: -1}, ['VALIDATION']);
    await expectIpcError(
      ipc,
      'close_page',
      {pageIdx: 999},
      ['RUNTIME', 'NOT_FOUND'],
    );
    // Quirk: closing the last remaining page protects it
    const listRes = await invokeTool(ipc, 'list_pages');
    const onlyPageId = (
      listRes.structuredContent?.data as {pageInfos: Array<{pageId: string}>}
    ).pageInfos[0].pageId;
    const closeLastRes = await invokeTool(ipc, 'close_page', {
      pageId: onlyPageId,
    });
    assert.equal(closeLastRes.structuredContent?.success, true);
    assert.equal(
      (closeLastRes.structuredContent?.data as {lastPageProtected?: boolean})
        .lastPageProtected,
      true,
    );

    // F24: page (5 tools)
    await invokeTool(ipc, 'navigate_page', {url: `${server.baseUrl}/form`});
    await expectIpcError(
      ipc,
      'wait_for_element',
      {selector: ''},
      ['VALIDATION'],
    );
    await expectIpcError(
      ipc,
      'wait_for_element',
      {selector: 'div['},
      ['VALIDATION'],
    );
    await expectIpcError(
      ipc,
      'wait_for_element',
      {selector: '#never-appears-999', timeout: 150},
      ['TIMEOUT'],
    );

    await expectIpcError(ipc, 'wait_for', {}, ['VALIDATION']);
    await expectIpcError(ipc, 'wait_for', {text: []}, ['RUNTIME']);
    await expectIpcError(
      ipc,
      'wait_for',
      {text: ['NEVER_APPEARS_999'], timeout: 150},
      ['TIMEOUT'],
    );
    // --timeout 0 falls back to default 5000ms (proves 60ms delayed text succeeds)
    await invokeTool(ipc, 'click', {selector: '#spawn-delayed'});
    const waitZeroOk = await runCliJson(
      ['wait_for', 'Appeared Text', '--timeout', '0'],
      session.envCtx,
    );
    assert.equal(
      (waitZeroOk.json as ToolInvokeEnvelope).structuredContent?.success,
      true,
    );

    await expectCliNonZero(
      ['scroll_by', 'left'],
      session,
      /Invalid values|left/i,
    );
    await expectIpcError(
      ipc,
      'scroll_by',
      {direction: 'down', pixels: 'abc' as unknown as number},
      ['VALIDATION'],
    );

    await expectIpcError(
      ipc,
      'detect_captcha',
      {action: 'solve'},
      ['VALIDATION'],
    );
    await expectIpcError(
      ipc,
      'detect_captcha',
      {timeout: 999},
      ['VALIDATION'],
    );
    await expectIpcError(
      ipc,
      'detect_captcha',
      {timeout: 300001},
      ['VALIDATION'],
    );
    const minCap = await invokeTool(ipc, 'detect_captcha', {
      action: 'detect',
      timeout: 1000,
    });
    assert.equal(minCap.structuredContent?.success, true);
  });

  it('F13, F17, F18, F20, F23, F25, F26, F27 & F29: covers debugger, emulation, extensions, hook, network/WS, recorder, screencast, screenshot & wasm boundaries', async () => {
    await invokeTool(ipc, 'navigate_page', {
      url: `${server.baseUrl}/debug-target`,
    });

    // F13: debugger (23 tools) — not-paused prerequisites & parameter boundaries
    await expectIpcError(
      ipc,
      'get_paused_info',
      {},
      ['DEBUGGER_NOT_PAUSED'],
    );
    await expectIpcError(
      ipc,
      'evaluate_on_callframe',
      {expression: '1 + 1'},
      ['DEBUGGER_NOT_PAUSED'],
    );
    await expectIpcError(
      ipc,
      'debugger_step',
      {direction: 'over'},
      ['DEBUGGER_NOT_PAUSED'],
    );

    await expectIpcError(ipc, 'set_breakpoint', {}, ['VALIDATION']);
    await expectIpcError(
      ipc,
      'set_breakpoint',
      {lineNumber: 1.5, url: `${server.baseUrl}/obfuscated.js`},
      ['VALIDATION'],
    );
    await expectIpcError(
      ipc,
      'set_breakpoint',
      {lineNumber: 1},
      ['VALIDATION'],
    );
    await expectIpcError(
      ipc,
      'set_breakpoint',
      {scriptId: '999999', lineNumber: 1},
      ['RUNTIME'],
    );

    await expectIpcError(
      ipc,
      'remove_breakpoint',
      {breakpointId: '   '},
      ['VALIDATION'],
    );
    await expectIpcError(
      ipc,
      'remove_breakpoint',
      {breakpointId: 'bp-nonexistent-999'},
      ['RUNTIME'],
    );
    await expectIpcError(
      ipc,
      'list_breakpoints',
      {pageId: '999'},
      ['PAGE_NOT_FOUND'],
    );
    await expectIpcError(ipc, 'pause', {pageId: '999'}, ['PAGE_NOT_FOUND']);
    await expectIpcError(ipc, 'resume', {pageId: '999'}, ['PAGE_NOT_FOUND']);

    const noMatchScripts = await invokeTool(ipc, 'list_scripts', {
      filter: 'zzz_no_such_script_999',
    });
    assert.deepEqual(
      (noMatchScripts.structuredContent?.data as {scripts: unknown[]}).scripts,
      [],
    );

    const allScripts = await invokeTool(ipc, 'list_scripts');
    const obfScript = (
      allScripts.structuredContent?.data as {
        scripts: Array<{scriptId: string; url: string}>;
      }
    ).scripts.find(s => s.url.includes('/obfuscated.js'));
    assert.ok(obfScript);

    await expectIpcError(ipc, 'get_script_source', {}, ['RUNTIME']);
    await expectIpcError(
      ipc,
      'get_script_source',
      {scriptId: obfScript.scriptId, startLine: 0},
      ['VALIDATION'],
    );
    await expectIpcError(
      ipc,
      'get_script_source',
      {scriptId: obfScript.scriptId, startLine: 1},
      ['RUNTIME'],
    );
    await expectIpcError(
      ipc,
      'get_script_source',
      {scriptId: obfScript.scriptId, startLine: 10, endLine: 2},
      ['RUNTIME'],
    );
    await expectIpcError(
      ipc,
      'get_script_source',
      {scriptId: '999999'},
      ['RUNTIME', 'NOT_FOUND'],
    );

    await expectIpcError(
      ipc,
      'search_in_sources',
      {query: ''},
      ['VALIDATION'],
    );
    await expectIpcError(
      ipc,
      'search_in_sources',
      {query: 'computeToken', occurrence: 0},
      ['VALIDATION'],
    );
    await expectIpcError(
      ipc,
      'search_in_sources',
      {query: 'computeToken', contextChars: -1},
      ['VALIDATION'],
    );
    await expectIpcError(
      ipc,
      'search_in_sources',
      {query: 'computeToken', source: 'disk'},
      ['VALIDATION'],
    );
    await expectIpcError(
      ipc,
      'search_in_sources',
      {query: '[unclosed', isRegex: true, scriptId: obfScript.scriptId},
      ['VALIDATION'],
    );
    await expectIpcError(
      ipc,
      'search_in_sources',
      {query: 'computeToken', scriptId: '999999'},
      ['NOT_FOUND'],
    );
    await expectIpcError(
      ipc,
      'search_in_sources',
      {query: 'NEVER_MATCH_999', scriptId: obfScript.scriptId},
      ['NOT_FOUND'],
    );
    const globalMiss = await invokeTool(ipc, 'search_in_sources', {
      query: 'NEVER_MATCH_999',
    });
    assert.equal(
      (globalMiss.structuredContent?.data as {totalMatches: number}).totalMatches,
      0,
    );

    await expectIpcError(
      ipc,
      'get_storage',
      {type: 'indexeddb'},
      ['VALIDATION'],
    );
    await expectIpcError(
      ipc,
      'monitor_events',
      {selector: '#no-such-mon-999'},
      ['RUNTIME'],
    );
    await expectIpcError(
      ipc,
      'monitor_events',
      {selector: 'div['},
      ['VALIDATION'],
    );
    await invokeTool(ipc, 'monitor_events', {
      selector: '#dbg-btn',
      events: ['click'],
      monitorId: 't2_dup_mon',
    });
    try {
      await expectIpcError(
        ipc,
        'monitor_events',
        {selector: '#dbg-btn', events: ['click'], monitorId: 't2_dup_mon'},
        ['RUNTIME'],
      );
    } finally {
      await invokeTool(ipc, 'stop_monitor', {monitorId: 't2_dup_mon'});
    }
    await expectIpcError(ipc, 'stop_monitor', {monitorId: ''}, ['VALIDATION']);
    await expectIpcError(
      ipc,
      'stop_monitor',
      {monitorId: 'mon-999'},
      ['RUNTIME'],
    );

    await expectIpcError(ipc, 'trace_function', {target: ''}, ['VALIDATION']);
    await expectIpcError(
      ipc,
      'trace_function',
      {target: 'noSuchFn999'},
      ['NOT_FOUND'],
    );

    await expectIpcError(
      ipc,
      'inspect_object',
      {expression: ''},
      ['VALIDATION'],
    );
    await expectIpcError(
      ipc,
      'inspect_object',
      {expression: 'window', depth: 1.5},
      ['VALIDATION'],
    );
    await expectIpcError(
      ipc,
      'inspect_object',
      {expression: 'window.((('},
      ['RUNTIME'],
    );

    await expectIpcError(
      ipc,
      'get_request_initiator',
      {requestId: 1.5},
      ['VALIDATION'],
    );
    await expectIpcError(
      ipc,
      'get_request_initiator',
      {requestId: 999999},
      ['RUNTIME'],
    );

    await expectIpcError(
      ipc,
      'set_breakpoint_on_text',
      {text: ''},
      ['VALIDATION'],
    );
    await expectIpcError(
      ipc,
      'set_breakpoint_on_text',
      {text: 'NEVER_MATCH_999'},
      ['NOT_FOUND'],
    );
    await expectIpcError(
      ipc,
      'set_breakpoint_on_text',
      {text: 'computeToken', urlFilter: 'obfuscated.js', occurrence: 99},
      ['VALIDATION'],
    );

    for (const badLp of [
      'bad-no-line',
      `${server.baseUrl}/obfuscated.js:0 'x'`,
      `${server.baseUrl}/obfuscated.js:1 (((`,
    ]) {
      await expectIpcError(
        ipc,
        'set_logpoints',
        {logpoints: [badLp]},
        ['VALIDATION'],
      );
    }
    await expectIpcError(
      ipc,
      'set_logpoints',
      {logpoints: ["no-such-999.js:1 'x'"]},
      ['RUNTIME'],
    );

    await expectIpcError(
      ipc,
      'debugger_step',
      {direction: 'sideways'},
      ['VALIDATION'],
    );
    await expectIpcError(
      ipc,
      'debugger_step',
      {direction: 'over', timeout: 0},
      ['VALIDATION'],
    );
    await expectIpcError(
      ipc,
      'debugger_wait_for_paused',
      {timeout: 0},
      ['VALIDATION'],
    );
    await expectIpcError(
      ipc,
      'debugger_wait_for_paused',
      {timeout: 30001},
      ['VALIDATION'],
    );
    await expectIpcError(
      ipc,
      'debugger_wait_for_paused',
      {timeout: 150},
      ['TIMEOUT'],
    );

    // Paused evaluate_on_callframe boundary checks (out-of-bounds frameIndex & bad expr)
    const bpSet = await invokeTool(ipc, 'set_breakpoint', {
      scriptId: obfScript.scriptId,
      lineNumber: 12,
    });
    const bpId = (bpSet.structuredContent?.data as {breakpointId: string})
      .breakpointId;
    try {
      await invokeTool(ipc, 'evaluate_script', {
        function:
          '() => { setTimeout(() => window.computeToken("bva", "s"), 20); return true; }',
      });
      await invokeTool(ipc, 'debugger_wait_for_paused', {timeout: 10000});

      await expectIpcError(
        ipc,
        'evaluate_on_callframe',
        {expression: '1+1', frameIndex: 999},
        ['VALIDATION'],
      );
      await expectIpcError(
        ipc,
        'evaluate_on_callframe',
        {expression: '1+1', frameIndex: -1},
        ['RUNTIME'],
      );
      await expectIpcError(
        ipc,
        'evaluate_on_callframe',
        {expression: '((('},
        ['RUNTIME'],
      );
      await expectIpcError(
        ipc,
        'get_paused_info',
        {scopeFrames: 'invalid_scope'},
        ['VALIDATION'],
      );
      await invokeTool(ipc, 'resume');
    } finally {
      await invokeTool(ipc, 'remove_breakpoint', {breakpointId: bpId}).catch(
        () => undefined,
      );
      await invokeTool(ipc, 'debugger_disable');
    }
    const idempotentDisable = await invokeTool(ipc, 'debugger_disable');
    assert.equal(idempotentDisable.structuredContent?.success, true);

    // F17: emulation (2 tools)
    await expectIpcError(
      ipc,
      'emulate',
      {networkConditions: '5G'},
      ['VALIDATION'],
    );
    await expectCliNonZero(
      ['emulate', '--colorScheme', 'sepia'],
      session,
      /Invalid values|sepia/i,
    );
    await expectIpcError(
      ipc,
      'emulate',
      {cpuThrottlingRate: 0.5},
      ['VALIDATION'],
    );
    await expectIpcError(
      ipc,
      'emulate',
      {cpuThrottlingRate: 20.1},
      ['VALIDATION'],
    );
    for (const badGeo of ['91,0', '0,181', 'bad']) {
      await expectIpcError(
        ipc,
        'emulate',
        {geolocation: badGeo},
        ['VALIDATION'],
      );
    }
    for (const badVp of ['0x600', '800x600,bogus', '800']) {
      await expectIpcError(ipc, 'emulate', {viewport: badVp}, ['VALIDATION']);
    }
    for (const badHdrs of ['[]', '{bad']) {
      await expectIpcError(
        ipc,
        'emulate',
        {extraHttpHeaders: badHdrs},
        ['VALIDATION'],
      );
    }
    for (const badResize of [
      {width: 0, height: 600},
      {width: 10001, height: 600},
      {width: 800, height: 0},
      {width: 800, height: 10001},
      {width: 100.5, height: 600},
    ]) {
      await expectIpcError(ipc, 'resize_page', badResize, ['VALIDATION']);
    }
    const minResize = await invokeTool(ipc, 'resize_page', {
      width: 1,
      height: 1,
    });
    assert.equal(minResize.structuredContent?.success, true);
    await invokeTool(ipc, 'resize_page', {width: 1280, height: 720});

    // F18: extensions (5 tools)
    const extListEmpty = await invokeTool(ipc, 'list_extensions');
    assert.equal(
      Array.isArray(extListEmpty.structuredContent?.extensions),
      true,
    );
    await expectIpcError(ipc, 'install_extension', {path: ''}, ['VALIDATION']);
    await expectIpcError(
      ipc,
      'install_extension',
      {path: '/no/such/extension/dir/999'},
      ['RUNTIME'],
    );
    for (const extTool of [
      'reload_extension',
      'trigger_extension_action',
      'uninstall_extension',
    ]) {
      await expectIpcError(ipc, extTool, {id: ''}, ['VALIDATION']);
      await expectIpcError(
        ipc,
        extTool,
        {id: 'ext-nonexistent-999'},
        ['RUNTIME'],
      );
    }

    // F20: hook (6 tools)
    await expectIpcError(ipc, 'create_hook', {type: ''}, ['VALIDATION']);
    await expectIpcError(
      ipc,
      'create_hook',
      {type: 'nonexistent_hook_type'},
      ['RUNTIME'],
    );
    await expectIpcError(
      ipc,
      'create_hook',
      {type: 'function', params: {}},
      ['RUNTIME'],
    );
    await expectIpcError(
      ipc,
      'create_hook',
      {type: 'property', params: {object: 'window'}},
      ['RUNTIME'],
    );
    await expectIpcError(
      ipc,
      'create_hook',
      {type: 'object-method', params: {object: 'window'}},
      ['RUNTIME'],
    );
    await expectIpcError(
      ipc,
      'create_hook',
      {type: 'custom', params: {}},
      ['RUNTIME'],
    );
    await expectIpcError(
      ipc,
      'create_hook',
      {type: 'custom', params: {script: 'function('}, inject: true},
      ['RUNTIME'],
    );
    await expectIpcError(
      ipc,
      'create_hook',
      {type: 'eval', action: 'drop'},
      ['VALIDATION'],
    );

    await expectIpcError(ipc, 'inject_hook', {hookId: ''}, ['VALIDATION']);
    await expectIpcError(
      ipc,
      'inject_hook',
      {hookId: 'no-such-hook-999'},
      ['VALIDATION'],
    );
    await expectIpcError(
      ipc,
      'inject_hook',
      {hookId: 'inline_bad', script: 'function('},
      ['RUNTIME'],
    );
    await expectIpcError(
      ipc,
      'inject_hook',
      {hookId: 'inline_bad_world', script: '1;', world: 'worker'},
      ['VALIDATION'],
    );

    await expectIpcError(
      ipc,
      'get_hook_data',
      {maxRecords: 0},
      ['VALIDATION'],
    );
    await expectIpcError(
      ipc,
      'get_hook_data',
      {view: 'csv'},
      ['VALIDATION'],
    );
    const noHookData = await invokeTool(ipc, 'get_hook_data', {
      hookId: 'no-hook-999',
    });
    assert.deepEqual(
      (noHookData.structuredContent?.data as Record<string, unknown>)[
        'no-hook-999'
      ],
      [],
    );
    await expectIpcError(ipc, 'remove_hook', {hookId: ''}, ['VALIDATION']);
    await expectIpcError(
      ipc,
      'remove_hook',
      {hookId: 'no-hook-999'},
      ['NOT_FOUND'],
    );

    // F23: network (9 tools) — VALIDATION + IPC {success: false} + CLI TOOL_FAILURE
    await expectIpcError(
      ipc,
      'list_network_requests',
      {pageSize: 0},
      ['VALIDATION'],
    );
    await expectIpcError(
      ipc,
      'list_network_requests',
      {pageIdx: -1},
      ['VALIDATION'],
    );
    await expectIpcError(
      ipc,
      'list_network_requests',
      {waitTimeoutMs: 0},
      ['VALIDATION'],
    );
    await expectIpcError(
      ipc,
      'list_network_requests',
      {targetPageIdx: -1},
      ['VALIDATION'],
    );
    await expectIpcError(
      ipc,
      'list_network_requests',
      {pageId: 'p1', targetPageId: 'p2'},
      ['VALIDATION'],
    );
    await expectCliNonZero(
      ['list_network_requests', '--targetPageIdx', '999'],
      session,
      /TOOL_FAILURE/,
    );
    const waitMissRes = await invokeTool(ipc, 'list_network_requests', {
      waitForRequest: '/never-matches-999',
      waitTimeoutMs: 150,
    });
    assert.equal(waitMissRes.structuredContent?.success, false);

    await expectIpcError(
      ipc,
      'get_network_request',
      {maxBodyLength: 0},
      ['VALIDATION'],
    );
    await expectCliNonZero(
      ['get_network_request', '999999'],
      session,
      /TOOL_FAILURE/,
    );

    await expectIpcError(
      ipc,
      'clear_network_requests',
      {targetPageIdx: -1},
      ['VALIDATION'],
    );
    await expectIpcError(
      ipc,
      'clear_network_requests',
      {pageId: 'p1', targetPageId: 'p2'},
      ['VALIDATION'],
    );
    await expectCliNonZero(
      ['clear_network_requests', '--targetPageIdx', '999'],
      session,
      /TOOL_FAILURE/,
    );

    await expectIpcError(
      ipc,
      'list_websocket_connections',
      {pageSize: 0},
      ['VALIDATION'],
    );
    await expectIpcError(
      ipc,
      'list_websocket_connections',
      {pageId: '999'},
      ['PAGE_NOT_FOUND'],
    );

    await expectIpcError(ipc, 'get_websocket_messages', {}, ['VALIDATION']);
    await expectIpcError(
      ipc,
      'get_websocket_messages',
      {wsid: 1, pageSize: 0},
      ['VALIDATION'],
    );
    await expectIpcError(
      ipc,
      'get_websocket_messages',
      {wsid: 1, direction: 'sideways'},
      ['VALIDATION'],
    );
    await expectCliNonZero(
      ['get_websocket_messages', '999999'],
      session,
      /TOOL_FAILURE/,
    );

    await expectIpcError(
      ipc,
      'get_websocket_message',
      {wsid: 1, frameIndex: -1},
      ['VALIDATION'],
    );
    await expectIpcError(
      ipc,
      'get_websocket_message',
      {wsid: 1, frameIndex: 0, decode: 'xml'},
      ['VALIDATION'],
    );
    await expectCliNonZero(
      ['get_websocket_message', '999999', '0'],
      session,
      /TOOL_FAILURE/,
    );

    await expectIpcError(ipc, 'analyze_websocket_messages', {}, ['VALIDATION']);
    await expectCliNonZero(
      ['analyze_websocket_messages', '999999'],
      session,
      /TOOL_FAILURE/,
    );

    // Live WebSocket frameIndex out-of-range & missing groupId
    await invokeTool(ipc, 'evaluate_script', {
      function: `() => window.openTestWebSocket(${JSON.stringify(server.wsUrl)})`,
    });
    await new Promise(resolve => setTimeout(resolve, 150));
    const wsList = await invokeTool(ipc, 'list_websocket_connections');
    const liveWsid = (
      wsList.structuredContent?.data as {connections: Array<{wsid: number}>}
    ).connections[0].wsid;
    await expectCliNonZero(
      ['get_websocket_message', String(liveWsid), '999'],
      session,
      /TOOL_FAILURE/,
    );
    await expectCliNonZero(
      ['get_websocket_messages', String(liveWsid), '--groupId', 'ZZZ_NONE'],
      session,
      /TOOL_FAILURE/,
    );

    // mock_network & remove_network_mock boundaries
    await expectIpcError(
      ipc,
      'mock_network',
      {route: '/api/sign'},
      ['VALIDATION'],
    );
    await expectIpcError(
      ipc,
      'mock_network',
      {route: 'https://example.invalid/(group)'},
      ['VALIDATION'],
    );
    await expectIpcError(
      ipc,
      'mock_network',
      {
        route: `${server.baseUrl}/api/sign*`,
        body: 'x.json',
        upstream: `${server.baseUrl}/`,
      },
      ['VALIDATION'],
    );
    await expectIpcError(
      ipc,
      'mock_network',
      {route: `${server.baseUrl}/api/sign*`, upstream: 'ftp://127.0.0.1/x'},
      ['VALIDATION'],
    );
    await expectIpcError(
      ipc,
      'mock_network',
      {route: `${server.baseUrl}/api/sign*`, allowOrigin: 'not-origin'},
      ['VALIDATION'],
    );
    await expectIpcError(
      ipc,
      'mock_network',
      {route: `${server.baseUrl}/api/sign*`, allowOrigin: '*'},
      ['RUNTIME'],
    );
    await expectIpcError(
      ipc,
      'mock_network',
      {
        route: `${server.baseUrl}/api/sign*`,
        body: path.join(session.envCtx.workspaceDir, 'no-such-body.json'),
      },
      ['RUNTIME'],
    );
    await expectIpcError(
      ipc,
      'remove_network_mock',
      {route: '/relative'},
      ['VALIDATION'],
    );
    const removeMissMock = await invokeTool(ipc, 'remove_network_mock', {
      route: 'https://no-such-999.invalid/*',
    });
    assert.equal(removeMissMock.structuredContent?.success, true);

    // F25 & F26: recorder & screencast
    await expectIpcError(
      ipc,
      'record_start',
      {pageId: '999'},
      ['PAGE_NOT_FOUND'],
    );
    await expectIpcError(ipc, 'record_stop', {}, ['RUNTIME']);

    await expectIpcError(ipc, 'screencast_stop', {}, ['PREREQUISITE']);
    await expectIpcError(
      ipc,
      'screencast_start',
      {maxDurationMs: 999},
      ['VALIDATION'],
    );
    await expectIpcError(
      ipc,
      'screencast_start',
      {maxDurationMs: 600001},
      ['VALIDATION'],
    );
    await expectIpcError(
      ipc,
      'screencast_start',
      {fps: 0},
      ['VALIDATION'],
    );
    await expectIpcError(
      ipc,
      'screencast_start',
      {filePath: '../../escape.mp4'},
      ['RUNTIME'],
    );
    const castPath = path.join(session.envCtx.workspaceDir, 't2-cast.mp4');
    await invokeTool(ipc, 'screencast_start', {filePath: castPath});
    try {
      await expectIpcError(
        ipc,
        'screencast_start',
        {filePath: castPath},
        ['PREREQUISITE'],
      );
    } finally {
      await invokeTool(ipc, 'screencast_stop');
    }

    // F27: screenshot
    await expectIpcError(
      ipc,
      'take_screenshot',
      {quality: -1},
      ['VALIDATION'],
    );
    await expectIpcError(
      ipc,
      'take_screenshot',
      {quality: 101},
      ['VALIDATION'],
    );
    await expectIpcError(
      ipc,
      'take_screenshot',
      {format: 'bmp'},
      ['VALIDATION'],
    );
    await expectIpcError(
      ipc,
      'take_screenshot',
      {timeoutMs: 0},
      ['VALIDATION'],
    );
    await expectIpcError(
      ipc,
      'take_screenshot',
      {fullPage: true, selector: 'h1'},
      ['VALIDATION'],
    );
    await expectIpcError(
      ipc,
      'take_screenshot',
      {uid: '999_999'},
      ['RUNTIME'],
    );
    await expectIpcError(
      ipc,
      'take_screenshot',
      {selector: '#no-such-el-999', timeoutMs: 150},
      ['RUNTIME'],
    );
    const q0 = await invokeTool(ipc, 'take_screenshot', {
      format: 'jpeg',
      quality: 0,
    });
    assert.equal(q0.structuredContent?.success, true);

    // F29: wasm (3 tools)
    await expectIpcError(ipc, 'collect_wasm', {url: ''}, ['VALIDATION']);
    await expectIpcError(
      ipc,
      'collect_wasm',
      {url: `${server.baseUrl}/wasm`, timeout: 0},
      ['VALIDATION'],
    );
    await expectIpcError(
      ipc,
      'collect_wasm',
      {url: `${server.baseUrl}/wasm`, waitAfterLoadMs: -1},
      ['VALIDATION'],
    );
    await expectIpcError(
      ipc,
      'collect_wasm',
      {url: `${server.baseUrl}/wasm`, maxModules: 0},
      ['VALIDATION'],
    );
    await expectIpcError(
      ipc,
      'collect_wasm',
      {url: 'not-a-url'},
      ['RUNTIME'],
    );
    // Before any collect_wasm -> NOT_FOUND
    await expectIpcError(
      ipc,
      'wasm_dump',
      {moduleIndex: 0},
      ['NOT_FOUND'],
    );
    await expectIpcError(
      ipc,
      'wasm_dump',
      {moduleIndex: -1},
      ['VALIDATION'],
    );
    await expectIpcError(
      ipc,
      'wasm_dump',
      {moduleIndex: 1.5},
      ['VALIDATION'],
    );
    await invokeTool(ipc, 'collect_wasm', {
      url: `${server.baseUrl}/wasm`,
      waitAfterLoadMs: 250,
    });
    await expectIpcError(
      ipc,
      'wasm_dump',
      {moduleIndex: 99},
      ['VALIDATION'],
    );

    await expectIpcError(
      ipc,
      'wasm_vmp_trace',
      {maxEvents: 0},
      ['VALIDATION'],
    );
    await expectIpcError(
      ipc,
      'wasm_vmp_trace',
      {pageId: '999'},
      ['PAGE_NOT_FOUND'],
    );
    const missVmp = await invokeTool(ipc, 'wasm_vmp_trace', {
      filterModule: 'no-such-module-999',
    });
    assert.equal(
      (missVmp.structuredContent?.data as {filteredEvents?: number})
        .filteredEvents,
      0,
    );
  });
});
