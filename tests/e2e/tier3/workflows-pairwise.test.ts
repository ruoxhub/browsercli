/**
 * @license
 * Copyright 2026 Browser-CLI
 * SPDX-License-Identifier: Apache-2.0
 */

import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {after, before, describe, it} from 'node:test';
import {pathToFileURL} from 'node:url';

import {decode as decodeToon} from '@toon-format/toon';

import {
  startIsolatedBrowserSession,
  type BrowserSessionHandle,
} from '../helpers/browserFixture.js';
import {runCli, runCliJson} from '../helpers/cliRunner.js';
import {getRepoRoot} from '../helpers/envIsolation.js';
import {createTestExtensionDir} from '../helpers/extensionFixture.js';
import {
  startFixtureServer,
  type FixtureServerHandle,
} from '../helpers/fixtureServer.js';
import {connectIpc, type IpcEventMessage} from '../helpers/ipcClient.js';

interface ToolStructured {
  structuredContent?: Record<string, unknown>;
}

function getStructured(res: {json: unknown}): Record<string, unknown> {
  const body = res.json as ToolStructured;
  assert.ok(
    body.structuredContent,
    'Expected structuredContent in JSON output',
  );
  return body.structuredContent;
}

function getEvalValue(res: {json: unknown}): unknown {
  return (getStructured(res).data as {value?: unknown} | undefined)?.value;
}

describe('Tier 3: Pairwise Combinatorial Cross-Feature Workflows (F1-F30)', () => {
  let server: FixtureServerHandle;
  let session: BrowserSessionHandle;

  before(async () => {
    server = await startFixtureServer();
    session = await startIsolatedBrowserSession('t3-pw', {
      profile: 'full',
      initialUrl: `${server.baseUrl}/`,
    });
  });

  after(async () => {
    await session.stop();
    await server.close();
  });

  it('Workflow 1: Live EventHub (hook.sample, tool.invoke, worker.status) + signed-API hook + network/WS + replay + mock + output-format', async () => {
    const envCtx = session.envCtx;
    const ipc = await connectIpc(session.socketPath);
    const events: IpcEventMessage[] = [];

    try {
      const subRes = await ipc.subscribe(
        ['worker.status', 'tool.invoke', 'hook.event', 'hook.sample', 'log'],
        ev => {
          events.push(ev);
        },
      );
      assert.deepEqual(subRes.subscribed.sort(), [
        'hook.event',
        'hook.sample',
        'log',
        'tool.invoke',
        'worker.status',
      ]);

      await new Promise(resolve => setTimeout(resolve, 120));
      assert.ok(
        events.some(
          e => e.type === 'snapshot' && e.channel === 'worker.status',
        ),
        'Expected worker.status snapshot after subscribe',
      );

      await runCliJson(
        ['navigate_page', `${server.baseUrl}/debug-target`],
        envCtx,
      );
      await runCliJson(['clear_network_requests'], envCtx);

      await runCliJson(
        [
          'create_hook',
          'fetch',
          '--params',
          JSON.stringify({urlPattern: '/api/sign'}),
          '--hookId',
          'w1_fetch',
          '--inject',
          'true',
        ],
        envCtx,
      );
      await runCliJson(
        [
          'create_hook',
          'function',
          '--params',
          JSON.stringify({target: 'window.computeToken'}),
          '--capture',
          JSON.stringify({args: true, returnValue: true}),
          '--hookId',
          'w1_fn',
          '--inject',
          'true',
        ],
        envCtx,
      );

      const fetchCall = await runCliJson(
        ['evaluate_script', '() => window.triggerSignedFetch("pw-sign")'],
        envCtx,
      );
      assert.equal(
        (getEvalValue(fetchCall) as {signature?: string}).signature,
        'srv_pw-sign',
      );

      // get_hook_data bridges window.__hookStore into HookManager -> triggers live hook.sample EventHub event
      const fnHookData = await runCliJson(
        ['get_hook_data', '--hookId', 'w1_fn', '--view', 'detail'],
        envCtx,
      );
      const fnDetail = getStructured(fnHookData).data as {
        totalRecords?: number;
        normalizedRecords?: Array<{
          hookId?: string;
          args?: unknown[];
          returnValue?: unknown;
        }>;
      };
      assert.ok((fnDetail.totalRecords ?? 0) >= 1);
      assert.ok(
        fnDetail.normalizedRecords?.some(
          r =>
            r.hookId === 'w1_fn' &&
            Array.isArray(r.args) &&
            r.args.includes('pw-sign') &&
            r.args.includes('e2e-salt') &&
            typeof r.returnValue === 'string' &&
            r.returnValue.startsWith('tk_'),
        ),
      );

      const fetchHookRaw = await runCliJson(
        ['get_hook_data', '--hookId', 'w1_fetch', '--view', 'raw'],
        envCtx,
      );
      const rawFetchRecs = (
        getStructured(fetchHookRaw).data as Record<string, unknown[]>
      ).w1_fetch;
      assert.ok(Array.isArray(rawFetchRecs) && rawFetchRecs.length >= 1);

      await new Promise(resolve => setTimeout(resolve, 120));
      const sampleEvents = events.filter(
        e => e.type === 'event' && e.channel === 'hook.sample',
      );
      assert.ok(
        sampleEvents.some(
          e => (e.payload as {hookId?: string})?.hookId === 'w1_fn',
        ),
        `Expected live hook.sample event for w1_fn, got ${JSON.stringify(sampleEvents)}`,
      );
      assert.ok(
        events.some(
          e =>
            e.type === 'event' &&
            e.channel === 'tool.invoke' &&
            (e.payload as {toolName?: string; phase?: string})?.toolName ===
              'get_hook_data' &&
            (e.payload as {phase?: string})?.phase === 'end',
        ),
      );

      // Network + initiator correlation + replay
      const netList = await runCliJson(
        [
          'list_network_requests',
          '--urlFilter',
          '/api/sign',
          '--includeSignatureEvidence',
          'true',
        ],
        envCtx,
      );
      const reqs = (
        getStructured(netList).data as {requests: Array<{reqid: number}>}
      ).requests;
      assert.ok(reqs.length >= 1);
      const reqId = reqs[0].reqid;

      const netDetail = await runCliJson(
        ['get_network_request', String(reqId), '--fullBody', 'true'],
        envCtx,
      );
      const detailObj = getStructured(netDetail).data as {
        requestHeaders?: Record<string, string>;
        responseBody?: string;
      };
      assert.ok(JSON.stringify(detailObj).includes('srv_pw-sign'));
      const capturedSig =
        detailObj.requestHeaders?.['x-e2e-sig'] ??
        detailObj.requestHeaders?.['X-E2E-Sig'];
      assert.ok(capturedSig && capturedSig.startsWith('tk_'));

      const initRes = await runCliJson(
        ['get_request_initiator', String(reqId)],
        envCtx,
      );
      assert.ok(
        JSON.stringify(getStructured(initRes)).includes('triggerSignedFetch'),
      );

      const replayRes = await runCliJson(
        [
          'evaluate_script',
          `(sig) => fetch('/api/sign?payload=pw-replay', {headers: {'X-E2E-Sig': sig}}).then(r => r.json())`,
          '--args',
          JSON.stringify([capturedSig]),
        ],
        envCtx,
      );
      const replayVal = getEvalValue(replayRes) as {
        signature?: string;
        headers?: Record<string, string>;
      };
      assert.equal(replayVal.signature, 'srv_pw-replay');
      assert.equal(replayVal.headers?.['x-e2e-sig'], capturedSig);

      // Mock + remove mock
      const mockRoute = `${server.baseUrl}/api/sign*`;
      const mockBodyPath = path.join(envCtx.workspaceDir, 'w1-mock.json');
      fs.writeFileSync(mockBodyPath, '{"pairwiseMock":true}', 'utf-8');
      await runCliJson(
        ['mock_network', mockRoute, '--body', mockBodyPath],
        envCtx,
      );
      const mocked = await runCliJson(
        [
          'evaluate_script',
          '() => fetch("/api/sign?payload=m").then(r => r.json())',
        ],
        envCtx,
      );
      assert.deepEqual(getEvalValue(mocked), {pairwiseMock: true});
      await runCliJson(['remove_network_mock', mockRoute], envCtx);

      // WebSocket capture + analysis
      await runCliJson(
        [
          'evaluate_script',
          `() => window.openTestWebSocket(${JSON.stringify(server.wsUrl)})`,
        ],
        envCtx,
      );
      await new Promise(resolve => setTimeout(resolve, 150));
      const wsList = await runCliJson(['list_websocket_connections'], envCtx);
      const wsid = (
        getStructured(wsList).data as {connections: Array<{wsid: number}>}
      ).connections[0].wsid;
      const wsAnalysis = await runCliJson(
        ['analyze_websocket_messages', String(wsid)],
        envCtx,
      );
      assert.ok(
        ((getStructured(wsAnalysis).data as {totalFrames?: number})
          .totalFrames ?? 0) >= 2,
      );
      const wsMsgs = await runCliJson(
        ['get_websocket_messages', String(wsid), '--show_content', 'true'],
        envCtx,
      );
      assert.ok(
        ((getStructured(wsMsgs).data as {frames?: unknown[]}).frames?.length ??
          0) >= 2,
      );
      const wsMsg0 = await runCliJson(
        ['get_websocket_message', String(wsid), '0', '--decode', 'json'],
        envCtx,
      );
      assert.deepEqual(
        (
          getStructured(wsMsg0).data as {
            frame?: {decodedJson?: {action?: string; seq?: number}};
          }
        ).frame?.decodedJson,
        {action: 'ping', seq: 1},
      );

      await runCliJson(['remove_hook', 'w1_fetch'], envCtx);
      await runCliJson(['remove_hook', 'w1_fn'], envCtx);
    } finally {
      ipc.close();
    }
  });

  it('Workflow 2: debugger + collector + script + console (collect -> diff -> target dump -> search -> breakpoint -> scope eval -> trace)', async () => {
    const envCtx = session.envCtx;
    const pageRes = await runCliJson(
      ['new_page', '--url', `${server.baseUrl}/debug-target`],
      envCtx,
    );
    const tmpPageId = (getStructured(pageRes).data as {pageId: string}).pageId;

    try {
      const colRes = await runCliJson(
        [
          'collect_code',
          `${server.baseUrl}/debug-target`,
          '--returnMode',
          'pattern',
          '--pattern',
          'obfuscated',
        ],
        envCtx,
      );
      assert.ok(
        ((getStructured(colRes).data as {count?: number}).count ?? 0) >= 1,
      );

      const diffRes = await runCliJson(
        ['collection_diff', '--previous', '[]'],
        envCtx,
      );
      assert.ok(
        ((getStructured(diffRes).data as {addedCount?: number}).addedCount ??
          0) >= 1,
      );

      const targetsRes = await runCliJson(['list_targets'], envCtx);
      const pageTarget = (
        getStructured(targetsRes).data as {
          targets: Array<{
            targetId: string;
            type: string;
            canDumpScripts: boolean;
          }>;
        }
      ).targets.find(t => t.type === 'page' && t.canDumpScripts);
      assert.ok(pageTarget);

      const dumpRes = await runCliJson(
        ['dump_target_scripts', pageTarget.targetId],
        envCtx,
      );
      assert.ok(
        ((getStructured(dumpRes).data as {scripts?: unknown[]}).scripts
          ?.length ?? 0) >= 1,
      );

      const searchRes = await runCliJson(
        ['search_in_sources', 'computeToken'],
        envCtx,
      );
      const match = (
        getStructured(searchRes).data as {
          matches: Array<{scriptId: string; lineNumber: number; url: string}>;
        }
      ).matches.find(m => m.url.includes('/obfuscated.js'));
      assert.ok(match);

      const slicePath = path.join(envCtx.workspaceDir, 'slice-obf.js');
      const srcSlice = await runCliJson(
        [
          'get_script_source',
          match.scriptId,
          '--startLine',
          '10',
          '--endLine',
          '20',
          '--filePath',
          slicePath,
        ],
        envCtx,
      );
      assert.ok(
        ((getStructured(srcSlice).data as {sourceLength?: number})
          .sourceLength ?? 0) > 0,
      );

      const bpRes = await runCliJson(
        ['set_breakpoint', '12', '--scriptId', match.scriptId],
        envCtx,
      );
      const bpId = (getStructured(bpRes).data as {breakpointId: string})
        .breakpointId;

      await runCliJson(
        [
          'evaluate_script',
          '() => { setTimeout(() => window.computeToken("pw_dbg", "s2"), 25); return "armed"; }',
        ],
        envCtx,
      );
      await runCliJson(
        ['debugger_wait_for_paused', '--timeout', '10000'],
        envCtx,
      );

      const pausedInfo = await runCliJson(
        ['get_paused_info', '--scopeFrames', 'all'],
        envCtx,
      );
      assert.equal(
        (getStructured(pausedInfo).data as {isPaused?: boolean}).isPaused,
        true,
      );

      const callframeEval = await runCliJson(
        ['evaluate_on_callframe', 'input + ":" + salt'],
        envCtx,
      );
      assert.ok(
        JSON.stringify(getStructured(callframeEval)).includes('pw_dbg:s2'),
      );

      await runCliJson(['resume'], envCtx);
      await runCliJson(['remove_breakpoint', bpId], envCtx);

      // Pair with trace_function -> console messages
      const traceRes = await runCliJson(
        ['trace_function', 'computeToken', '--urlFilter', 'obfuscated.js'],
        envCtx,
      );
      const traceBpId = (getStructured(traceRes).data as {breakpointId: string})
        .breakpointId;
      await runCliJson(
        ['evaluate_script', '() => window.computeToken("tr_pw", "s3")'],
        envCtx,
      );
      const consoleList = await runCliJson(['list_console_messages'], envCtx);
      const msgs = (
        getStructured(consoleList).data as {
          messages: Array<{consoleMessageStableId: number; message: string}>;
        }
      ).messages;
      const traceMsg = msgs.find(
        m =>
          m.message.includes('[Trace computeToken]') &&
          m.message.includes('tr_pw'),
      );
      assert.ok(traceMsg);

      const msgDetail = await runCliJson(
        ['get_console_message', String(traceMsg.consoleMessageStableId)],
        envCtx,
      );
      assert.ok(
        JSON.stringify(getStructured(msgDetail)).includes('Trace computeToken'),
      );

      await runCliJson(['remove_breakpoint', traceBpId], envCtx);
      await runCliJson(['debugger_disable'], envCtx);
    } finally {
      await runCliJson(['close_page', tmpPageId], envCtx);
    }
  });

  it('Workflow 3: frames + dialog (isolated temp tab) + input + snapshot + css + screenshot', async () => {
    const envCtx = session.envCtx;

    // Frames (isolated S1 workaround: --allowAnyFrame true)
    await runCliJson(['navigate_page', `${server.baseUrl}/iframe`], envCtx);
    const framesRes = await runCliJson(['list_frames'], envCtx);
    assert.ok(
      ((getStructured(framesRes).data as {frameInfos: unknown[]}).frameInfos
        .length ?? 0) >= 2,
    );
    await runCliJson(['select_frame', '1'], envCtx);
    await runCliJson(['click', '#child-btn'], envCtx);
    const childText = await runCliJson(
      [
        'evaluate_script',
        '() => document.getElementById("child-text")?.textContent',
        '--allowAnyFrame',
        'true',
      ],
      envCtx,
    );
    assert.equal(getEvalValue(childText), 'Child Clicked');
    await runCliJson(['select_frame', '0'], envCtx);

    // Snapshot + input + css + webp screenshot on /form
    await runCliJson(['navigate_page', `${server.baseUrl}/form`], envCtx);
    const axSnap = await runCliJson(['take_snapshot', '--mode', 'ax'], envCtx);
    const axText = String(getStructured(axSnap).textOutline ?? '');
    assert.ok(axText.includes('Interactive Form') || axText.includes('Name'));

    const uploadPath = path.join(envCtx.workspaceDir, 'w3-upload.txt');
    fs.writeFileSync(uploadPath, 'pairwise upload', 'utf-8');
    await runCliJson(
      [
        'fill_form',
        '--elements',
        JSON.stringify([
          {selector: '#name-input', value: 'PairwiseUser'},
          {selector: '#email-input', value: 'pw@example.com'},
          {selector: '#agree-checkbox', value: 'true'},
          {selector: '#role-select', value: 'admin'},
        ]),
      ],
      envCtx,
    );
    await runCliJson(['click', '#submit-btn'], envCtx);
    await runCliJson(['drag', '#drag-source', '#drag-target'], envCtx);
    await runCliJson(['upload_file', '#file-input', uploadPath], envCtx);

    const formCheck = await runCliJson(
      [
        'evaluate_script',
        '() => ({form: document.getElementById("form-result").textContent, drop: document.getElementById("drag-target").dataset.dropped, up: document.getElementById("upload-result").textContent})',
      ],
      envCtx,
    );
    assert.deepEqual(getEvalValue(formCheck), {
      form: 'PairwiseUser|pw@example.com|true|admin',
      drop: 'yes',
      up: 'w3-upload.txt',
    });

    const cssRes = await runCliJson(['get_css_styles', '#drag-target'], envCtx);
    assert.ok(
      ((getStructured(cssRes).data as {totalRules?: number}).totalRules ?? 0) >=
        1,
    );

    const webpPath = path.join(envCtx.workspaceDir, 'w3-shot.webp');
    await runCliJson(
      [
        'take_screenshot',
        '--format',
        'webp',
        '--quality',
        '80',
        '--filePath',
        webpPath,
      ],
      envCtx,
    );
    assert.equal(fs.existsSync(webpPath), true);
    const webpHeader = fs.readFileSync(webpPath);
    assert.equal(webpHeader.subarray(0, 4).toString('ascii'), 'RIFF');
    assert.equal(webpHeader.subarray(8, 12).toString('ascii'), 'WEBP');

    // Dialog isolation on temp tab closed in finally
    const dlgPage = await runCliJson(
      ['new_page', '--url', `${server.baseUrl}/dialog`],
      envCtx,
    );
    const dlgPageId = (getStructured(dlgPage).data as {pageId: string}).pageId;
    try {
      await runCliJson(['click', '#btn-confirm'], envCtx);
      await runCliJson(['handle_dialog', '--action', 'dismiss'], envCtx);
      const confirmVal = await runCliJson(
        [
          'evaluate_script',
          '() => document.getElementById("dialog-out").textContent',
        ],
        envCtx,
      );
      assert.equal(getEvalValue(confirmVal), 'confirm:false');

      const inlinePrompt = await runCliJson(
        ['evaluate_script', "() => prompt('pw-q')", '--dialogAction', 'pw-ans'],
        envCtx,
      );
      assert.equal(getEvalValue(inlinePrompt), 'pw-ans');
    } finally {
      await runCliJson(['close_page', dlgPageId], envCtx);
    }
  });

  it('Workflow 4: extensions + storage/cookies + emulation + hash/reload navigation (isolated session)', async () => {
    const extSession = await startIsolatedBrowserSession('t3-ext', {
      profile: 'full',
      initialUrl: `${server.baseUrl}/`,
    });
    const envCtx = extSession.envCtx;

    try {
      const extDir = createTestExtensionDir(envCtx.workspaceDir, {
        withPopup: true,
      });
      const inst = await runCliJson(['install_extension', extDir], envCtx);
      const extId = String(getStructured(inst).id ?? '');
      assert.ok(extId.length > 0);

      const listed = await runCliJson(['list_extensions'], envCtx);
      assert.ok(
        (getStructured(listed).extensions as Array<{id: string}>).some(
          e => e.id === extId,
        ),
      );
      await runCliJson(['reload_extension', extId], envCtx);

      await runCliJson(
        [
          'emulate',
          '--userAgent',
          'PW-Agent/2.0',
          '--extraHttpHeaders',
          JSON.stringify({'X-Pairwise': 'ok'}),
        ],
        envCtx,
      );

      await runCliJson(
        ['navigate_page', `${server.baseUrl}/debug-target`],
        envCtx,
      );
      const storageRes = await runCliJson(
        ['get_storage', '--type', 'all'],
        envCtx,
      );
      const storageStr = JSON.stringify(getStructured(storageRes));
      assert.ok(storageStr.includes('e2e_ls_key'));
      assert.ok(storageStr.includes('e2e_ss_key'));
      assert.ok(storageStr.includes('e2e_cookie'));

      const hdrCheck = await runCliJson(
        [
          'evaluate_script',
          '() => fetch("/api/sign?payload=ext").then(r => r.json())',
        ],
        envCtx,
      );
      const hdrVal = getEvalValue(hdrCheck) as {
        headers?: Record<string, string>;
      };
      assert.equal(hdrVal.headers?.['x-pairwise'], 'ok');
      assert.equal(hdrVal.headers?.['user-agent'], 'PW-Agent/2.0');

      // Same-document hash history & cache-bypassing reload
      await runCliJson(
        ['navigate_page', `${server.baseUrl}/debug-target#p2`],
        envCtx,
      );
      await runCliJson(['navigate_page', 'back'], envCtx);
      await runCliJson(['navigate_page', 'forward'], envCtx);
      const hashAfter = await runCliJson(
        ['evaluate_script', '() => location.hash'],
        envCtx,
      );
      assert.equal(getEvalValue(hashAfter), '#p2');
      await runCliJson(
        ['navigate_page', 'reload', '--ignoreCache', 'true'],
        envCtx,
      );

      const postReloadList = await runCliJson(['list_extensions'], envCtx);
      const currentId =
        (getStructured(postReloadList).extensions as Array<{id: string}>)[0]
          ?.id ?? extId;
      await runCliJson(['uninstall_extension', currentId], envCtx);
    } finally {
      await extSession.stop();
    }
  });

  it('Workflow 5: recorder + screencast + input + emulation + page', async () => {
    const envCtx = session.envCtx;
    await runCliJson(['navigate_page', `${server.baseUrl}/form`], envCtx);

    await runCliJson(['resize_page', '1280', '800'], envCtx);
    const mp4Path = path.join(envCtx.workspaceDir, 'w5-cast.mp4');

    await runCliJson(['record_start'], envCtx);
    await runCliJson(['screencast_start', '--filePath', mp4Path], envCtx);

    await runCliJson(['fill', '#name-input', 'PairwiseRec'], envCtx);
    await runCliJson(['click', '#spawn-delayed'], envCtx);
    await runCliJson(
      ['wait_for_element', '#delayed-el', '--timeout', '5000'],
      envCtx,
    );
    await runCliJson(
      ['wait_for', 'Appeared Text', '--timeout', '5000'],
      envCtx,
    );
    await runCliJson(['scroll_by', 'down', '--pixels', '500'], envCtx);
    await runCliJson(['detect_captcha', '--action', 'detect'], envCtx);
    const health = await runCliJson(['check_browser_health'], envCtx);
    assert.equal(
      (getStructured(health).data as {healthy?: boolean}).healthy,
      true,
    );

    const recStop = await runCliJson(['record_stop'], envCtx);
    const interactions = (
      getStructured(recStop).evidence as {interactions: unknown[]}
    ).interactions;
    assert.ok(interactions.length >= 1);

    const castStop = await runCliJson(['screencast_stop'], envCtx);
    assert.equal(getStructured(castStop).success, true);
    assert.equal(fs.existsSync(mp4Path), true);
    assert.ok(fs.statSync(mp4Path).size > 0);
  });

  it('Workflow 6: wasm + collector + script + network', async () => {
    const envCtx = session.envCtx;
    await runCliJson(['clear_network_requests'], envCtx);

    const collectWasm = await runCliJson(
      [
        'collect_wasm',
        `${server.baseUrl}/wasm`,
        '--captureBase64',
        'true',
        '--clearPrevious',
        'true',
        '--waitAfterLoadMs',
        '300',
      ],
      envCtx,
    );
    const modules = (
      getStructured(collectWasm).data as {
        modules: Array<{size: number; base64?: string}>;
      }
    ).modules;
    assert.ok(modules.length >= 1);
    assert.equal(modules[0].size, 52);

    const wasmOut = path.join(envCtx.workspaceDir, 'w6.wasm');
    await runCliJson(['wasm_dump', '0', '--outputPath', wasmOut], envCtx);
    const wasmBytes = fs.readFileSync(wasmOut);
    assert.equal(wasmBytes.length, 52);
    assert.deepEqual(
      wasmBytes.subarray(0, 4),
      Buffer.from([0x00, 0x61, 0x73, 0x6d]),
    );

    const vmp = await runCliJson(['wasm_vmp_trace'], envCtx);
    assert.ok(
      ((getStructured(vmp).data as {totalEvents?: number}).totalEvents ?? 0) >=
        1,
    );

    const wasmEval = await runCliJson(
      ['evaluate_script', '() => window.__wasmExports.add(19, 23)'],
      envCtx,
    );
    assert.equal(getEvalValue(wasmEval), 42);

    const wasmNet = await runCliJson(
      ['list_network_requests', '--urlFilter', 'add.wasm'],
      envCtx,
    );
    assert.ok(
      ((getStructured(wasmNet).data as {requests: unknown[]}).requests.length ??
        0) >= 1,
    );

    const wasmCode = await runCliJson(
      ['collect_code', `${server.baseUrl}/wasm`, '--returnMode', 'summary'],
      envCtx,
    );
    assert.equal(getStructured(wasmCode).success, true);
  });

  it('Workflow 7: CLI --data/--file/--stdin + --output-format (toon/md/json) + diagnostics + anti-debug + F1/F30 parity', async () => {
    const envCtx = session.envCtx;

    // Output formats matrix on diagnose_environment
    const toonRes = await runCli(
      ['diagnose_environment', '--output-format', 'toon'],
      envCtx,
    );
    assert.equal(toonRes.status, 0);
    const toonLines = toonRes.stdout.split(/\r?\n/);
    const toonStart = toonLines.findIndex(l =>
      /^[a-zA-Z_][a-zA-Z0-9_]*:/.test(l),
    );
    assert.ok(toonStart >= 0);
    const decoded = decodeToon(toonLines.slice(toonStart).join('\n')) as {
      status?: string;
    };
    assert.ok(decoded.status === 'ok' || decoded.status === 'warn');

    const mdRes = await runCli(
      ['diagnose_environment', '--output-format', 'md'],
      envCtx,
    );
    assert.equal(mdRes.status, 0);
    assert.ok(mdRes.stdout.includes('# diagnose_environment'));
    assert.ok(mdRes.stdout.includes('```json'));

    const jsonRes = await runCliJson(
      ['diagnose_environment', '--output-format', 'json'],
      envCtx,
    );
    assert.equal(getStructured(jsonRes).success, true);

    // --file (.js & .json), --data, --stdin matrix on evaluate_script
    const jsPath = path.join(envCtx.workspaceDir, 'w7.js');
    fs.writeFileSync(jsPath, '() => "w7-js"', 'utf-8');
    const jsonPath = path.join(envCtx.workspaceDir, 'w7.json');
    fs.writeFileSync(
      jsonPath,
      JSON.stringify({function: '() => "w7-json-file"'}),
      'utf-8',
    );

    assert.equal(
      getEvalValue(
        await runCliJson(['evaluate_script', '--file', jsPath], envCtx),
      ),
      'w7-js',
    );
    assert.equal(
      getEvalValue(
        await runCliJson(['evaluate_script', '--file', jsonPath], envCtx),
      ),
      'w7-json-file',
    );
    assert.equal(
      getEvalValue(
        await runCliJson(
          [
            'evaluate_script',
            '--data',
            JSON.stringify({function: '() => 6 * 7'}),
          ],
          envCtx,
        ),
      ),
      42,
    );
    assert.equal(
      getEvalValue(
        await runCliJson(['evaluate_script', '--stdin'], envCtx, {
          stdin: JSON.stringify({function: '() => "w7-stdin"'}),
        }),
      ),
      'w7-stdin',
    );

    // anti-debug on /trap (safe evalTrap check without hitting S2 active-debugger race)
    await runCliJson(['navigate_page', `${server.baseUrl}/trap`], envCtx);
    const antiRes = await runCliJson(
      ['anti_anti_debug', '--features', '["hideWebdriver","fixedTime"]'],
      envCtx,
    );
    assert.equal(getStructured(antiRes).success, true);

    const bypassRes = await runCliJson(
      ['bypass_debugger', '--targets', '["eval","Function","constructor"]'],
      envCtx,
    );
    assert.equal(getStructured(bypassRes).success, true);

    const trapRes = await runCliJson(
      ['evaluate_script', '() => window.evalTrap()'],
      envCtx,
    );
    assert.equal(getEvalValue(trapRes), 42);

    // F1 & F30 manifest + chrome-devtools-frontend runtime shim check
    const repoRoot = getRepoRoot();
    const manifest = JSON.parse(
      fs.readFileSync(
        path.join(repoRoot, 'build/src/tools/tools-manifest.json'),
        'utf-8',
      ),
    ) as {count: number; tools: Array<{domain: string}>};
    assert.equal(manifest.count, 107);
    assert.equal(new Set(manifest.tools.map(t => t.domain)).size, 21);

    const mcpMod = (await import(
      pathToFileURL(
        path.join(
          repoRoot,
          'build/node_modules/chrome-devtools-frontend/mcp/mcp.js',
        ),
      ).href
    )) as {
      PerformanceTraceFormatter: new () => {formatTraceSummary: () => string};
    };
    assert.ok(
      new mcpMod.PerformanceTraceFormatter().formatTraceSummary().length > 0,
    );
  });
});
