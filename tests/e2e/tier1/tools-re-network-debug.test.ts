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

function getEvalValue(res: {json: unknown}): unknown {
  const data = getStructured(res).data as {value?: unknown} | undefined;
  return data?.value;
}

describe('Tier 1: Anti-Debug, Collector, Script, Hook (12 types), Network/WS, Debugger (23 tools) & WASM (48 tools)', () => {
  let server: FixtureServerHandle;
  let session: BrowserSessionHandle;

  before(async () => {
    server = await startFixtureServer();
    session = await startIsolatedBrowserSession('t1-rend', {
      profile: 'full',
      initialUrl: `${server.baseUrl}/`,
    });
  });

  after(async () => {
    await session.stop();
    await server.close();
  });

  it('exports binary and empty request bodies byte for byte', async () => {
    const {envCtx} = session;
    const target = path.join(envCtx.artifactsDir, 'request.bin');
    for (const bytes of [[0, 255, 128, 65], []]) {
      const url = '/api/sign?payload=bytes' + bytes.length;
      await runCliJson(
        [
          'evaluate_script',
          `async () => (await fetch('${url}', {method:'POST', body:new Uint8Array(${JSON.stringify(bytes)})})).status`,
        ],
        envCtx,
      );
      const list = await runCliJson(
        ['list_network_requests', '--urlFilter', url],
        envCtx,
      );
      const {requests} = getStructured(list).data as {
        requests: Array<{reqid: number}>;
      };
      assert.equal(requests.length, 1);
      await runCliJson(
        [
          'get_network_request',
          String(requests[0].reqid),
          '--requestFilePath',
          target,
        ],
        envCtx,
      );
      assert.deepEqual(fs.readFileSync(target), Buffer.from(bytes));
    }
  });

  it('protects existing files when a multipart upload omits file bytes', async () => {
    const {envCtx} = session;
    const target = path.join(envCtx.artifactsDir, 'upload.bin');
    const files = ['one.bin', 'two.bin'].map(name =>
      path.join(envCtx.artifactsDir, name),
    );
    fs.writeFileSync(target, 'original');
    for (const file of files) fs.writeFileSync(file, path.basename(file));
    await runCliJson(['navigate_page', `${server.baseUrl}/form`], envCtx);
    try {
      await runCliJson(
        ['upload_file', '#file-input', '--filePaths', JSON.stringify(files)],
        envCtx,
      );
      const upload = await runCliJson(
        [
          'evaluate_script',
          `async () => {
            const form = new FormData();
            for (const file of document.querySelector('#file-input').files) form.append('file', file);
            const response = await fetch('/api/sign?payload=files', {method:'POST', body:form});
            return (await response.json()).body;
          }`,
        ],
        envCtx,
      );
      const body = getEvalValue(upload) as string;
      assert.match(body, /\r\none\.bin\r\n/);
      assert.match(body, /\r\ntwo\.bin\r\n/);
      const list = await runCliJson(
        ['list_network_requests', '--urlFilter', 'payload=files'],
        envCtx,
      );
      const {requests} = getStructured(list).data as {
        requests: Array<{reqid: number}>;
      };
      const result = await runCli(
        [
          'get_network_request',
          String(requests[0].reqid),
          '--requestFilePath',
          target,
        ],
        envCtx,
      );
      if (result.status === 0) {
        assert.equal(fs.readFileSync(target, 'utf-8'), body);
      } else {
        assert.match(result.stdout + result.stderr, /请求体/);
        assert.equal(fs.readFileSync(target, 'utf-8'), 'original');
      }
    } finally {
      await runCliJson(['navigate_page', server.baseUrl], envCtx);
    }
  });

  it('F9 & F28: covers anti-debug (2) and evaluate_script (functions, UID args, allowAnyFrame, timeout)', async () => {
    const envCtx = session.envCtx;

    // script: evaluate_script with function & UID args from take_snapshot
    const evalFnRes = await runCliJson(
      ['evaluate_script', '() => window.secretCompute("k1", "v2")'],
      envCtx,
    );
    assert.equal(getEvalValue(evalFnRes), 'k1:v2');

    const snapRes = await runCliJson(['take_snapshot', '--mode', 'ax'], envCtx);
    const snapText = String(getStructured(snapRes).textOutline ?? '');
    const uidMatch =
      /uid=(\d+_[1-9]\d*)/.exec(snapText) ?? /(\d+_[1-9]\d*)/.exec(snapText);
    assert.ok(uidMatch, `Expected non-root UID in snapshot: ${snapText}`);

    const evalUidRes = await runCliJson(
      [
        'evaluate_script',
        '(el) => el ? el.tagName : null',
        '--args',
        JSON.stringify([uidMatch[1]]),
      ],
      envCtx,
    );
    assert.equal(typeof getEvalValue(evalUidRes), 'string');

    // allowAnyFrame on /iframe page
    await runCliJson(['navigate_page', `${server.baseUrl}/iframe`], envCtx);
    const anyFrameRes = await runCliJson(
      [
        'evaluate_script',
        '() => window.__frameRole',
        '--allowAnyFrame',
        'true',
      ],
      envCtx,
    );
    const frameRole = getEvalValue(anyFrameRes);
    assert.ok(
      frameRole === 'parent' || frameRole === 'child',
      `Expected parent or child __frameRole, got ${String(frameRole)}`,
    );

    // anti-debug: bypass_debugger & anti_anti_debug on /trap
    await runCliJson(['navigate_page', `${server.baseUrl}/trap`], envCtx);
    const bypassRes = await runCliJson(
      ['bypass_debugger', '--targets', '["eval","Function","constructor"]'],
      envCtx,
    );
    assert.equal(getStructured(bypassRes).success, true);

    const antiRes = await runCliJson(
      [
        'anti_anti_debug',
        '--features',
        '["hideWebdriver","preventConsoleClear","fixedWindowSize","preventClose","preventHistoryBack","fixedTime"]',
      ],
      envCtx,
    );
    assert.equal(getStructured(antiRes).success, true);

    const trapEval = await runCliJson(
      ['evaluate_script', '() => window.evalTrap()'],
      envCtx,
    );
    assert.equal(getEvalValue(trapEval), 42);

    // Verify bypass_debugger strips actual `debugger;` traps in eval, Function, and constructor
    const bypassEvalRes = await runCliJson(
      [
        'evaluate_script',
        '() => ({ ev: eval("debugger; 20 + 22"), fn: new Function("debugger; return 99")(), ctor: (function(){}).constructor("debugger; return 77")() })',
      ],
      envCtx,
    );
    assert.deepEqual(getEvalValue(bypassEvalRes), {ev: 42, fn: 99, ctor: 77});

    // Timeout enforcement on evaluate_script in an isolated page
    const timeoutPage = await runCliJson(
      ['new_page', '--url', `${server.baseUrl}/`],
      envCtx,
    );
    const tmpPageId = (getStructured(timeoutPage).data as {pageId: string})
      .pageId;

    const timeoutRes = await runCli(
      ['evaluate_script', '() => new Promise(() => {})', '--timeoutMs', '300'],
      envCtx,
    );
    assert.notEqual(timeoutRes.status, 0);

    if (tmpPageId) {
      await runCliJson(['close_page', tmpPageId], envCtx);
    }
  });

  it('F10: covers all 4 collector tools (collect_code, collection_diff, list_targets, dump_target_scripts)', async () => {
    const envCtx = session.envCtx;
    await runCliJson(
      ['navigate_page', `${server.baseUrl}/debug-target`],
      envCtx,
    );

    const collectRes = await runCliJson(
      ['collect_code', `${server.baseUrl}/debug-target`],
      envCtx,
    );
    const collectData = getStructured(collectRes).data as {
      files: Array<{url: string}>;
      count: number;
    };
    assert.ok(collectData.count >= 2);
    assert.ok(collectData.files.some(f => f.url.includes('/obfuscated.js')));

    const diffRes = await runCliJson(
      ['collection_diff', '--previous', '[]'],
      envCtx,
    );
    const diffData = getStructured(diffRes).data as {addedCount: number};
    assert.ok(diffData.addedCount >= 1);

    const targetsRes = await runCliJson(['list_targets'], envCtx);
    const targets = (
      getStructured(targetsRes).data as {
        targets: Array<{
          targetId: string;
          type: string;
          canDumpScripts: boolean;
        }>;
      }
    ).targets;
    const pageTarget = targets.find(t => t.type === 'page' && t.canDumpScripts);
    assert.ok(pageTarget);

    const dumpRes = await runCliJson(
      ['dump_target_scripts', pageTarget.targetId],
      envCtx,
    );
    const dumpData = getStructured(dumpRes).data as {
      scripts: Array<{url: string}>;
    };
    assert.ok(dumpData.scripts.length >= 1);
  });

  it('F20: covers all 6 hook tools and all 12 built-in hook types', async () => {
    const envCtx = session.envCtx;
    await runCliJson(['navigate_page', `${server.baseUrl}/`], envCtx);

    const hookCases: Array<{
      type: string;
      params: Record<string, unknown>;
      capture?: Record<string, unknown>;
    }> = [
      {
        type: 'function',
        params: {target: 'window.appApi.sign'},
        capture: {args: true, returnValue: true},
      },
      {type: 'fetch', params: {urlPattern: '/api/sign'}},
      {type: 'xhr', params: {urlPattern: '/api/sign'}},
      {type: 'websocket', params: {urlPattern: '/ws'}},
      {
        type: 'property',
        params: {object: 'window.__propTarget', property: 'token'},
      },
      {type: 'event', params: {eventName: 'click'}},
      {type: 'timer', params: {timerType: 'setTimeout'}},
      {type: 'localstorage', params: {keyPattern: 'e2e_'}},
      {type: 'cookie', params: {}},
      {type: 'eval', params: {}},
      {
        type: 'object-method',
        params: {object: 'window.appApi', method: 'sign'},
      },
      {type: 'custom', params: {script: 'window.__e2eCustomHooked = true;'}},
    ];

    const createdIds: string[] = [];
    for (const hc of hookCases) {
      const hookArgs = [
        'create_hook',
        hc.type,
        '--params',
        JSON.stringify(hc.params),
        '--hookId',
        `t1_${hc.type}`,
      ];
      if (hc.capture) {
        hookArgs.push('--capture', JSON.stringify(hc.capture));
      }
      const res = await runCliJson(hookArgs, envCtx);
      const data = getStructured(res).data as {hookId: string};
      assert.equal(data.hookId, `t1_${hc.type}`);
      createdIds.push(data.hookId);
    }

    const listedCreated = await runCliJson(
      ['list_created_hooks', '--syncFromBrowser', 'false'],
      envCtx,
    );
    const createdStr = JSON.stringify(getStructured(listedCreated));
    for (const id of createdIds) {
      assert.ok(
        createdStr.includes(id),
        `Expected ${id} in list_created_hooks`,
      );
    }

    // Inject function hook & persistent custom hook
    await runCliJson(['inject_hook', 't1_function'], envCtx);
    await runCliJson(
      ['inject_hook', 't1_custom', '--persistent', 'true'],
      envCtx,
    );

    const persistRes = await runCliJson(['list_persistent_hooks'], envCtx);
    assert.ok(JSON.stringify(getStructured(persistRes)).includes('t1_custom'));

    const signCallRes = await runCliJson(
      ['evaluate_script', '() => window.appApi.sign("hello")'],
      envCtx,
    );
    assert.equal(getEvalValue(signCallRes), 'sig_hello');

    const hookRawRes = await runCliJson(
      ['get_hook_data', '--hookId', 't1_function'],
      envCtx,
    );
    const rawRecords = (
      getStructured(hookRawRes).data as Record<
        string,
        Array<{args?: unknown[]; returnValue?: unknown; target?: string}>
      >
    ).t1_function;
    assert.ok(Array.isArray(rawRecords) && rawRecords.length >= 1);
    assert.ok(
      rawRecords.some(
        r =>
          Array.isArray(r.args) &&
          r.args.includes('hello') &&
          r.returnValue === 'sig_hello',
      ),
      `Expected captured "hello" call in raw hook data: ${JSON.stringify(rawRecords)}`,
    );

    const hookDataRes = await runCliJson(
      ['get_hook_data', '--hookId', 't1_function', '--view', 'detail'],
      envCtx,
    );
    const detailData = getStructured(hookDataRes).data as {
      view?: string;
      totalRecords?: number;
      normalizedRecords?: Array<{hookId?: string; target?: string}>;
    };
    assert.equal(detailData.view, 'detail');
    assert.ok((detailData.totalRecords ?? 0) >= 1);
    assert.ok(
      detailData.normalizedRecords?.some(
        r => r.hookId === 't1_function' && r.target === 'window.appApi.sign',
      ),
    );

    for (const id of createdIds) {
      await runCliJson(['remove_hook', id], envCtx);
    }
  });

  it('F23: covers all 9 network & WebSocket & mock tools', async () => {
    const netSession = await startIsolatedBrowserSession('t1-net', {
      profile: 'full',
      initialUrl: `${server.baseUrl}/debug-target`,
    });
    const envCtx = netSession.envCtx;

    try {
      await runCliJson(['clear_network_requests'], envCtx);

      const fetchRes = await runCliJson(
        ['evaluate_script', '() => window.triggerSignedFetch("net-item")'],
        envCtx,
      );
      assert.equal(
        (getEvalValue(fetchRes) as {signature?: string}).signature,
        'srv_net-item',
      );

      const listNet = await runCliJson(
        ['list_network_requests', '--urlFilter', '/api/sign'],
        envCtx,
      );
      const reqs = (
        getStructured(listNet).data as {requests: Array<{reqid: number}>}
      ).requests;
      assert.ok(reqs.length >= 1);

      const reqDetail = await runCliJson(
        ['get_network_request', String(reqs[0].reqid), '--fullBody', 'true'],
        envCtx,
      );
      assert.ok(
        JSON.stringify(getStructured(reqDetail)).includes('srv_net-item'),
      );

      // WebSocket tools
      await runCliJson(
        [
          'evaluate_script',
          `() => window.openTestWebSocket(${JSON.stringify(server.wsUrl)})`,
        ],
        envCtx,
      );
      await new Promise(resolve => setTimeout(resolve, 200));

      const wsList = await runCliJson(['list_websocket_connections'], envCtx);
      const conns = (
        getStructured(wsList).data as {connections: Array<{wsid: number}>}
      ).connections;
      assert.ok(conns.length >= 1);
      const wsid = conns[0].wsid;

      const wsMsgs = await runCliJson(
        ['get_websocket_messages', String(wsid), '--show_content', 'true'],
        envCtx,
      );
      const frames = (
        getStructured(wsMsgs).data as {frames: Array<{payloadPreview?: string}>}
      ).frames;
      assert.ok(frames.length >= 2);

      const wsMsg0 = await runCliJson(
        ['get_websocket_message', String(wsid), '0', '--decode', 'json'],
        envCtx,
      );
      const wsMsg0Data = getStructured(wsMsg0).data as {
        wsid?: number;
        frameIndex?: number;
        frame?: {
          direction?: string;
          decodeType?: string;
          decodedJson?: {action?: string; seq?: number};
        };
      };
      assert.equal(wsMsg0Data.wsid, wsid);
      assert.equal(wsMsg0Data.frameIndex, 0);
      assert.deepEqual(wsMsg0Data.frame?.decodedJson, {action: 'ping', seq: 1});

      const wsAnalyze = await runCliJson(
        ['analyze_websocket_messages', String(wsid)],
        envCtx,
      );
      const wsAnalyzeData = getStructured(wsAnalyze).data as {
        wsid?: number;
        totalFrames?: number;
        sentCount?: number;
        receivedCount?: number;
        groups?: Array<{id: string; direction: string; count: number}>;
      };
      assert.equal(wsAnalyzeData.wsid, wsid);
      assert.ok((wsAnalyzeData.totalFrames ?? 0) >= 2);
      assert.ok((wsAnalyzeData.sentCount ?? 0) >= 2);
      assert.ok(
        Array.isArray(wsAnalyzeData.groups) && wsAnalyzeData.groups.length >= 1,
      );

      // Network mock & remove mock (absolute URL pattern & body file path required)
      const mockRoute = `${server.baseUrl}/api/sign*`;
      const mockBodyPath = path.join(envCtx.workspaceDir, 'mock-response.json');
      fs.writeFileSync(mockBodyPath, '{"mocked":true}', 'utf-8');
      await runCliJson(
        ['mock_network', mockRoute, '--body', mockBodyPath],
        envCtx,
      );
      const mockedEval = await runCliJson(
        [
          'evaluate_script',
          'async () => await (await fetch("/api/sign?payload=m1")).json()',
        ],
        envCtx,
      );
      assert.deepEqual(getEvalValue(mockedEval), {mocked: true});

      await runCliJson(['remove_network_mock', mockRoute], envCtx);
      const unmockedEval = await runCliJson(
        [
          'evaluate_script',
          'async () => await (await fetch("/api/sign?payload=m2")).json()',
        ],
        envCtx,
      );
      assert.equal(
        (getEvalValue(unmockedEval) as {signature?: string}).signature,
        'srv_m2',
      );
    } finally {
      await netSession.stop();
    }
  });

  it('F13: covers all 23 debugger tools', async () => {
    const envCtx = session.envCtx;
    const dbgPage = await runCliJson(
      ['new_page', '--url', `${server.baseUrl}/debug-target`],
      envCtx,
    );
    const dbgPageId = (getStructured(dbgPage).data as {pageId: string}).pageId;

    try {
      // 1. list_scripts
      const scriptsRes = await runCliJson(['list_scripts'], envCtx);
      const scripts = (
        getStructured(scriptsRes).data as {
          scripts: Array<{scriptId: string; url: string}>;
        }
      ).scripts;
      const obfScript = scripts
        .filter(s => s.url.includes('/obfuscated.js'))
        .pop();
      assert.ok(obfScript, 'Expected /obfuscated.js in list_scripts');

      // 2. get_script_source
      const srcOutPath = path.join(envCtx.workspaceDir, 'dumped-obf.js');
      const srcRes = await runCliJson(
        ['get_script_source', obfScript.scriptId, '--filePath', srcOutPath],
        envCtx,
      );
      assert.equal(fs.existsSync(srcOutPath), true);
      assert.ok(
        Number(
          (getStructured(srcRes).data as {sourceLength?: number}).sourceLength,
        ) > 0,
      );

      // 3. search_in_sources
      const searchDir = path.join(envCtx.workspaceDir, 'search-out');
      fs.mkdirSync(searchDir, {recursive: true});
      const searchRes = await runCliJson(
        ['search_in_sources', 'computeToken', '--filePath', searchDir],
        envCtx,
      );
      const searchData = getStructured(searchRes).data as {
        totalMatches: number;
        matches: Array<{
          scriptId: string;
          lineNumber: number;
          sourcePath: string | null;
        }>;
      };
      assert.ok(searchData.totalMatches >= 1);
      const matchedFile = searchData.matches.find(
        m => m.scriptId === obfScript.scriptId,
      );
      assert.ok(matchedFile?.sourcePath);
      const obfSource = fs.readFileSync(matchedFile.sourcePath, 'utf-8');
      const obfLines = obfSource.split('\n');
      assert.ok(obfSource.includes('computeToken'));
      assert.ok(
        obfLines[matchedFile.lineNumber - 1]?.includes('computeToken'),
        `Expected search_in_sources 1-based line ${matchedFile.lineNumber} to contain computeToken`,
      );

      // 4. get_storage
      const storageRes = await runCliJson(
        ['get_storage', '--type', 'all'],
        envCtx,
      );
      const storageStr = JSON.stringify(getStructured(storageRes));
      assert.ok(storageStr.includes('e2e_ls_key'));
      assert.ok(storageStr.includes('e2e_ss_key'));
      assert.ok(storageStr.includes('e2e_cookie'));

      // 5. inspect_object
      const inspectRes = await runCliJson(
        ['inspect_object', 'window.DebugTarget'],
        envCtx,
      );
      assert.ok(
        JSON.stringify(getStructured(inspectRes)).includes('alpha-key'),
      );

      // 6. get_request_initiator (requires JS-initiated fetch reqid)
      await runCliJson(['clear_network_requests'], envCtx);
      await runCliJson(
        ['evaluate_script', '() => window.triggerSignedFetch("init-test")'],
        envCtx,
      );
      const netList = await runCliJson(
        ['list_network_requests', '--urlFilter', '/api/sign'],
        envCtx,
      );
      const fetchReqId = (
        getStructured(netList).data as {requests: Array<{reqid: number}>}
      ).requests[0].reqid;

      const initRes = await runCliJson(
        ['get_request_initiator', String(fetchReqId)],
        envCtx,
      );
      assert.ok(
        JSON.stringify(getStructured(initRes)).includes('triggerSignedFetch'),
      );

      // 7. monitor_events & 8. stop_monitor
      const monStartRes = await runCliJson(
        [
          'monitor_events',
          '--selector',
          '#dbg-btn',
          '--events',
          '["click"]',
          '--monitorId',
          'e2e_dbg_mon',
        ],
        envCtx,
      );
      const monStartData = getStructured(monStartRes).data as {
        monitorId?: string;
        eventCount?: number;
      };
      assert.equal(getStructured(monStartRes).success, true);
      assert.equal(monStartData.monitorId, 'e2e_dbg_mon');
      assert.equal(monStartData.eventCount, 1);

      await runCliJson(['click', '#dbg-btn'], envCtx);
      const monConsoleRes = await runCliJson(['list_console_messages'], envCtx);
      const monMessages = (
        getStructured(monConsoleRes).data as {
          messages: Array<{message: string; args?: string[]}>;
        }
      ).messages;
      assert.ok(
        monMessages.some(
          m =>
            m.message.includes('[MCP Event]') &&
            JSON.stringify(m).includes('e2e_dbg_mon'),
        ),
        'Expected [MCP Event] console entry for e2e_dbg_mon after clicking #dbg-btn',
      );

      const monStopRes = await runCliJson(
        ['stop_monitor', 'e2e_dbg_mon'],
        envCtx,
      );
      assert.equal(getStructured(monStopRes).success, true);
      assert.equal(
        (getStructured(monStopRes).data as {monitorId?: string}).monitorId,
        'e2e_dbg_mon',
      );

      // 9. trace_function (non-pausing logStack=false on /obfuscated.js)
      const traceRes = await runCliJson(
        ['trace_function', 'computeToken', '--urlFilter', 'obfuscated.js'],
        envCtx,
      );
      const traceData = getStructured(traceRes).data as {
        target?: string;
        breakpointId?: string;
        lineNumber?: number;
      };
      assert.equal(traceData.target, 'computeToken');
      assert.ok(traceData.breakpointId);
      assert.ok(
        typeof traceData.lineNumber === 'number' &&
          obfLines[traceData.lineNumber - 1]?.includes('computeToken'),
        `Expected trace_function 1-based line ${traceData.lineNumber} to contain computeToken`,
      );

      await runCliJson(
        ['evaluate_script', '() => window.computeToken("tr1", "tr2")'],
        envCtx,
      );
      const traceConsoleRes = await runCliJson(
        ['list_console_messages'],
        envCtx,
      );
      const traceMessages = (
        getStructured(traceConsoleRes).data as {
          messages: Array<{message: string}>;
        }
      ).messages;
      assert.ok(
        traceMessages.some(
          m =>
            m.message.includes('[Trace computeToken]') &&
            m.message.includes('tr1'),
        ),
        'Expected [Trace computeToken] console entry after calling computeToken("tr1", "tr2")',
      );
      await runCliJson(['remove_breakpoint', traceData.breakpointId], envCtx);

      // 10. set_logpoints (1-based line 16 on /obfuscated.js)
      const lpSetRes = await runCliJson(
        ['set_logpoints', `${server.baseUrl}/obfuscated.js:16 'lp:', hash`],
        envCtx,
      );
      const lpSetData = getStructured(lpSetRes).data as {
        logpoints: Array<{lineNumber: number; bound: boolean}>;
      };
      assert.equal(lpSetData.logpoints.length, 1);
      assert.equal(lpSetData.logpoints[0].lineNumber, 16);
      assert.equal(lpSetData.logpoints[0].bound, true);

      await runCliJson(
        ['evaluate_script', '() => window.computeToken("a", "b")'],
        envCtx,
      );
      const lpConsoleRes = await runCliJson(['list_console_messages'], envCtx);
      const lpMessages = (
        getStructured(lpConsoleRes).data as {
          messages: Array<{message: string; args?: string[]}>;
        }
      ).messages;
      assert.ok(
        lpMessages.some(
          m => m.message.includes('lp:') || (m.args ?? []).includes('lp:'),
        ),
        'Expected "lp:" logpoint message in list_console_messages',
      );

      const lpClearRes = await runCliJson(
        ['set_logpoints', '--data', '{"logpoints":[]}'],
        envCtx,
      );
      assert.equal(
        (getStructured(lpClearRes).data as {logpoints: unknown[]}).logpoints
          .length,
        0,
      );

      // 11. set_breakpoint_on_text, 12. list_breakpoints, 13. remove_breakpoint
      const bpTextRes = await runCliJson(
        [
          'set_breakpoint_on_text',
          "const token = 'tk_'",
          '--urlFilter',
          'obfuscated.js',
        ],
        envCtx,
      );
      const bpTextData = getStructured(bpTextRes).data as {
        breakpointId: string;
        lineNumber: number;
        contextPreview: string | null;
      };
      const textBpId = bpTextData.breakpointId;
      assert.ok(
        obfLines[bpTextData.lineNumber - 1]?.includes("const token = 'tk_'"),
        `Expected set_breakpoint_on_text 1-based line ${bpTextData.lineNumber} to contain target text`,
      );
      assert.ok(bpTextData.contextPreview?.includes("const token = 'tk_'"));

      const listBpRes = await runCliJson(['list_breakpoints'], envCtx);
      const bps = (
        getStructured(listBpRes).data as {
          breakpoints: Array<{breakpointId: string}>;
        }
      ).breakpoints;
      assert.ok(bps.some(b => b.breakpointId === textBpId));
      await runCliJson(['remove_breakpoint', textBpId], envCtx);

      // 14. set_breakpoint (line 12), 15. debugger_wait_for_paused, 16. get_paused_info,
      // 17. evaluate_on_callframe, 18. debugger_step, 19. resume
      const bpRes = await runCliJson(
        ['set_breakpoint', '12', '--url', `${server.baseUrl}/obfuscated.js`],
        envCtx,
      );
      const lineBpId = (getStructured(bpRes).data as {breakpointId: string})
        .breakpointId;

      await runCliJson(
        [
          'evaluate_script',
          '() => { setTimeout(() => window.computeToken("bp_in", "s1"), 25); return "scheduled"; }',
        ],
        envCtx,
      );

      const pausedRes = await runCliJson(
        ['debugger_wait_for_paused', '--timeout', '10000'],
        envCtx,
      );
      assert.equal(getStructured(pausedRes).success, true);

      const pausedInfo = await runCliJson(
        ['get_paused_info', '--includeScopes', 'true'],
        envCtx,
      );
      const pausedData = getStructured(pausedInfo).data as {
        isPaused?: boolean;
        callFrames?: Array<{functionName: string; lineNumber: number}>;
      };
      assert.equal(pausedData.isPaused, true);
      assert.ok(pausedData.callFrames && pausedData.callFrames.length >= 1);
      assert.equal(pausedData.callFrames[0].functionName, 'computeToken');
      const beforeStepLine = pausedData.callFrames[0].lineNumber;

      const evalFrame = await runCliJson(
        ['evaluate_on_callframe', 'input + ":" + salt'],
        envCtx,
      );
      assert.ok(JSON.stringify(getStructured(evalFrame)).includes('bp_in:s1'));

      const stepRes = await runCliJson(
        ['debugger_step', 'over', '--timeout', '5000'],
        envCtx,
      );
      const stepData = getStructured(stepRes).data as {
        direction?: string;
        action?: string;
        isPaused?: boolean;
        pausedInfo?: {
          callFrames?: Array<{functionName: string; lineNumber: number}>;
        };
      };
      assert.equal(stepData.direction, 'over');
      assert.equal(stepData.action, 'stepOver');
      assert.equal(stepData.isPaused, true);
      assert.ok(
        (stepData.pausedInfo?.callFrames?.length ?? 0) >= 1,
        'Expected callFrames in debugger_step pausedInfo',
      );
      assert.ok(
        stepData.pausedInfo!.callFrames![0].lineNumber > beforeStepLine,
        `Expected debugger_step over to advance line from ${beforeStepLine}, got ${stepData.pausedInfo!.callFrames![0].lineNumber}`,
      );

      await runCliJson(['resume'], envCtx);
      await runCliJson(['remove_breakpoint', lineBpId], envCtx);

      // 20. pause -> get_paused_info -> resume (periodic timer ensures Debugger.pause breaks deterministically)
      await runCliJson(
        [
          'evaluate_script',
          '() => { window.__stopPauseTimer = false; const id = setInterval(() => { if (window.__stopPauseTimer) clearInterval(id); }, 100); return "armed"; }',
        ],
        envCtx,
      );
      const pauseRes = await runCliJson(['pause'], envCtx);
      assert.equal(
        (getStructured(pauseRes).data as {action?: string}).action,
        'pause',
      );
      const pauseState = await runCliJson(
        ['get_paused_info', '--includeScopes', 'false'],
        envCtx,
      );
      const pauseStateData = getStructured(pauseState).data as {
        isPaused?: boolean;
        callFrames?: unknown[];
      };
      assert.equal(pauseStateData.isPaused, true);
      assert.ok((pauseStateData.callFrames?.length ?? 0) >= 1);
      await runCliJson(['resume'], envCtx);
      await runCliJson(
        [
          'evaluate_script',
          '() => { window.__stopPauseTimer = true; return true; }',
        ],
        envCtx,
      );

      // 21. break_on_xhr & 22. remove_xhr_breakpoint
      const xhrBpRes = await runCliJson(['break_on_xhr', '/api/sign'], envCtx);
      assert.equal(
        (getStructured(xhrBpRes).data as {url?: string}).url,
        '/api/sign',
      );
      await runCliJson(
        [
          'evaluate_script',
          '() => { setTimeout(() => window.triggerXhrRequest("xhr-bp"), 25); return "xhr-scheduled"; }',
        ],
        envCtx,
      );
      const xhrPausedRes = await runCliJson(
        ['debugger_wait_for_paused', '--timeout', '10000'],
        envCtx,
      );
      const xhrPausedData = getStructured(xhrPausedRes).data as {
        isPaused?: boolean;
        pausedInfo?: {callFrames?: unknown[]};
      };
      assert.equal(xhrPausedData.isPaused, true);
      assert.ok((xhrPausedData.pausedInfo?.callFrames?.length ?? 0) >= 1);
      await runCliJson(['resume'], envCtx);
      await runCliJson(['remove_xhr_breakpoint', '/api/sign'], envCtx);

      // 23. debugger_disable
      const disableRes = await runCliJson(['debugger_disable'], envCtx);
      assert.equal(getStructured(disableRes).success, true);
    } finally {
      if (dbgPageId) {
        await runCli(['close_page', dbgPageId], envCtx);
      }
    }
  });

  it('F29: covers all 3 wasm tools (collect_wasm, wasm_dump, wasm_vmp_trace)', async () => {
    const envCtx = session.envCtx;

    const collectWasmRes = await runCliJson(
      [
        'collect_wasm',
        `${server.baseUrl}/wasm`,
        '--waitAfterLoadMs',
        '300',
        '--clearPrevious',
        'true',
      ],
      envCtx,
    );
    const collectData = getStructured(collectWasmRes).data as {
      modules: Array<{id: string; size: number}>;
    };
    assert.ok(collectData.modules.length >= 1);
    assert.equal(collectData.modules[0].size, 52);

    const dumpWasmPath = path.join(envCtx.workspaceDir, 'dumped.wasm');
    const dumpRes = await runCliJson(
      ['wasm_dump', '0', '--outputPath', dumpWasmPath],
      envCtx,
    );
    assert.equal(getStructured(dumpRes).success, true);
    assert.equal(fs.existsSync(dumpWasmPath), true);
    const wasmBytes = fs.readFileSync(dumpWasmPath);
    assert.equal(wasmBytes.length, 52);
    assert.deepEqual(
      wasmBytes.subarray(0, 4),
      Buffer.from([0x00, 0x61, 0x73, 0x6d]),
    );

    const vmpRes = await runCliJson(['wasm_vmp_trace'], envCtx);
    const vmpData = getStructured(vmpRes).data as {totalEvents: number};
    assert.ok(vmpData.totalEvents >= 1);
  });
});
