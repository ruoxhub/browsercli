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
  pageSnapshot,
  startIsolatedBrowserSession,
  withTemporaryPage,
  type BrowserSessionHandle,
} from '../helpers/browserFixture.js';
import {runCli, runCliJson} from '../helpers/cliRunner.js';
import {createTestExtensionDir} from '../helpers/extensionFixture.js';
import {
  startFixtureServer,
  type FixtureServerHandle,
} from '../helpers/fixtureServer.js';

interface ToolResponseJson {
  structuredContent?: Record<string, unknown>;
  pages?: Array<{pageId: string; url: string; selected?: boolean}>;
  events?: {
    dialogOpened?: {type: string; message: string};
    dialogHandled?: boolean;
  };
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

describe('Tier 1: Browser, Diagnostics, Navigation, Page, DOM, CSS, Input, Frames, Dialog, Console, Emulation, Extensions, Recorder, Screencast & Screenshot (44 tools)', () => {
  let server: FixtureServerHandle;
  let session: BrowserSessionHandle;

  before(async () => {
    server = await startFixtureServer();
    session = await startIsolatedBrowserSession('t1-bdi', {
      profile: 'full',
      initialUrl: `${server.baseUrl}/`,
    });
  });

  after(async () => {
    await session.stop();
    await server.close();
  });

  it('redacts marked controls across DOM fields, discovery and rows', async () => {
    const {envCtx} = session;
    await withTemporaryPage(session, server.baseUrl, async () => {
      const html =
        '<main class="session-token" title="csrf-secret-value"><input type="password" value="fixture-private"><input value="public"><table><tr><th>Title</th></tr><tr><td><textarea name="csrf">fixture-private</textarea></td></tr></table><ul><li>first</li><li>second</li></ul></main>';
      await runCliJson(
        [
          'evaluate_script',
          '() => {document.body.innerHTML = ' + JSON.stringify(html) + '}',
        ],
        envCtx,
      );
      async function data(tool: string, params: Record<string, unknown>) {
        const result = getStructured(
          await runCliJson([tool, '--data', JSON.stringify(params)], envCtx),
        ).data;
        assert.doesNotMatch(JSON.stringify(result), /fixture-private/);
        return result as Record<string, unknown>;
      }
      const read = await data('read_dom', {
        selector: 'main',
        fields: [
          {key: 'classMarker', type: 'attribute', attribute: 'class'},
          {key: 'titleMarker', type: 'attribute', attribute: 'title'},
          {
            key: 'pass',
            selector: 'input[type=password]',
            type: 'attribute',
            attribute: 'value',
          },
          {key: 'normal', selector: 'input:not([type])', type: 'value'},
          {key: 'all', type: 'text'},
        ],
      });
      const readValues = (
        read.rows as Array<{values: Record<string, unknown>}>
      )[0].values;
      assert.equal(readValues.classMarker, '[REDACTED]');
      assert.equal(readValues.titleMarker, '[REDACTED]');
      assert.match(JSON.stringify(read), /REDACTED/);
      assert.match(JSON.stringify(read), /public/);
      await data('extract_data', {mode: 'discover'});
      const table = await data('extract_data', {mode: 'table'});
      assert.deepEqual(table.rows, [['[REDACTED]']]);
      const list = await data('extract_data', {mode: 'list', maxRows: 1});
      assert.deepEqual(list.rows, [['first']]);
      assert.deepEqual(list.coverage, {
        rowsReturned: 1,
        declaredRows: 2,
        truncated: true,
        stopReason: 'maxRows',
      });
    });
  });

  it('restores the selected page despite pending dialogs on failure and success', async () => {
    const {envCtx} = session;
    const pages = () => pageSnapshot(envCtx);
    const initial = await pages();
    await withTemporaryPage(session, server.baseUrl, async outerId => {
      const outer = await pages();
      assert.equal(outer.selectedPageId, outerId);
      await assert.rejects(
        withTemporaryPage(session, server.baseUrl, async innerId => {
          assert.equal((await pages()).selectedPageId, innerId);
          await runCliJson(
            ['evaluate_script', '() => alert("pending")'],
            envCtx,
          );
          throw new Error('test action failed');
        }),
        /test action failed/,
      );
      assert.deepEqual(await pages(), outer);
      await runCliJson(['evaluate_script', '() => alert("pending")'], envCtx);
    });
    assert.deepEqual(await pages(), initial);
  });

  it('accepts a blank prompt answer and leaves unspecified dialogs open', () =>
    withTemporaryPage(session, server.baseUrl, checkPromptAnswers));

  async function checkPromptAnswers() {
    const {envCtx} = session;
    const prompt = '() => window.answer = prompt("reply", "default")';
    const blank = await runCliJson(
      ['evaluate_script', prompt, '--dialogAction', ''],
      envCtx,
    );
    assert.equal(getEvalValue(blank), '');
    assert.deepEqual(getStructured(blank).events, {dialogHandled: true});
    await runCliJson(['click', '#btn-click'], envCtx);
    const output = path.join(envCtx.artifactsDir, 'delayed.json');
    for (const options of [[], ['--waitForStableDom', 'true']]) {
      const open = await runCliJson(
        [
          'evaluate_script',
          prompt,
          '--filePath',
          output,
          '--timeoutMs',
          '5000',
          ...options,
        ],
        envCtx,
        {timeoutMs: 3500},
      );
      assert.deepEqual(getStructured(open).events, {
        dialogOpened: {type: 'prompt', message: 'reply'},
      });
      await runCliJson(
        ['handle_dialog', '--action', 'accept', '--promptText', 'manual'],
        envCtx,
      );
      const read = await runCliJson(
        ['evaluate_script', '() => window.answer'],
        envCtx,
      );
      assert.equal(getEvalValue(read), 'manual');
      assert.equal(
        fs.existsSync(output),
        false,
        'a late result must not write after dialog interruption',
      );
    }
  }

  it('keeps UIDs across same-document and child navigation until the main document reloads', () =>
    withTemporaryPage(session, server.baseUrl, checkNavigationHistory));

  async function checkNavigationHistory() {
    const {envCtx} = session;
    const snapshot = getStructured(
      await runCliJson(['take_snapshot', '--mode', 'ax'], envCtx),
    );
    const uid = /uid=(\d+_\d+) button "Click Me"/.exec(
      String(snapshot.textOutline),
    )?.[1];
    assert.ok(uid);
    const readButton = [
      'evaluate_script',
      '(button) => button.id',
      '--args',
      uid,
    ];
    const readConsole = async (preserve = false) => {
      const list = await runCliJson(
        [
          'list_console_messages',
          '--includeStackTraces',
          'true',
          '--includePreservedMessages',
          String(preserve),
        ],
        envCtx,
      );
      const {messages} = getStructured(list).data as {
        messages: Array<{message: string; stackTrace?: unknown}>;
      };
      return messages.find(message => message.message === 'before-reload');
    };
    await runCliJson(
      ['evaluate_script', '() => console.log("before-reload")'],
      envCtx,
    );
    const message = await readConsole();
    assert.ok(message);
    for (const [fn, suffix] of [
      ['() => {window.marker = 42; location.hash="anchor"}', '/#anchor'],
      ['() => history.pushState({}, "", "?step=2")', '/?step=2'],
    ]) {
      const result = getStructured(
        await runCliJson(['evaluate_script', fn], envCtx),
      );
      assert.deepEqual(result.events, {
        navigatedToUrl: server.baseUrl + suffix,
      });
      assert.equal(
        getEvalValue(await runCliJson(readButton, envCtx)),
        'btn-click',
      );
      assert.deepEqual(await readConsole(), message);
    }
    const child = await runCliJson(
      [
        'evaluate_script',
        `() => new Promise(resolve => {
          const child = document.createElement('iframe');
          child.onload = () => resolve(window.marker);
          child.src = '/iframe-child';
          document.body.append(child);
        })`,
      ],
      envCtx,
    );
    assert.equal(getEvalValue(child), 42);
    assert.equal(getStructured(child).events, undefined);
    assert.equal(
      getEvalValue(await runCliJson(readButton, envCtx)),
      'btn-click',
    );
    const reload = await runCliJson(
      ['evaluate_script', '() => location.reload()'],
      envCtx,
    );
    assert.deepEqual(getStructured(reload).events, {
      navigatedToUrl: server.baseUrl + '/?step=2',
      documentNavigated: true,
    });
    assert.equal(
      getEvalValue(
        await runCliJson(
          ['evaluate_script', '() => window.marker ?? null'],
          envCtx,
        ),
      ),
      null,
    );
    const stale = await runCli(readButton, envCtx);
    assert.notEqual(stale.status, 0);
    assert.match(stale.stderr + stale.stdout, /导航|navigation/i);
    assert.equal(await readConsole(), undefined);
    assert.deepEqual(await readConsole(true), message);
    assert.ok(message.stackTrace);
  }

  it('F14 & F22 & F24: covers diagnostics (1), navigation (5), and page (5) tools', async () => {
    const envCtx = session.envCtx;

    // diagnostics: diagnose_environment
    const diagRes = await runCliJson(['diagnose_environment'], envCtx);
    const diagData = getStructured(diagRes).data as {
      status?: string;
      checks?: Array<{name: string; status: string}>;
    };
    assert.ok(diagData.status === 'ok' || diagData.status === 'warn');
    assert.ok(Array.isArray(diagData.checks));
    const checkNames = new Set(diagData.checks.map(c => c.name));
    assert.equal(checkNames.has('node_version'), true);
    assert.equal(checkNames.has('build_output'), true);
    assert.equal(checkNames.has('artifacts_dir'), true);
    for (const check of diagData.checks) {
      assert.ok(check.status === 'ok' || check.status === 'warn');
    }

    // page: check_browser_health
    const healthRes = await runCliJson(['check_browser_health'], envCtx);
    const healthData = getStructured(healthRes).data as {
      healthy?: boolean;
      connected?: boolean;
    };
    assert.equal(healthData.healthy, true);
    assert.equal(healthData.connected, true);

    // navigation: list_pages, new_page, select_page, navigate_page, close_page
    const list1 = await runCliJson(['list_pages'], envCtx);
    const pages1 = (
      getStructured(list1).data as {
        pageInfos: Array<{pageId: string; url: string}>;
      }
    ).pageInfos.filter(p => !session.baselinePageIds.includes(p.pageId));
    assert.equal(pages1.length, 1);
    const firstPageId = pages1[0].pageId;

    const newPageRes = await runCliJson(
      ['new_page', '--url', `${server.baseUrl}/form`],
      envCtx,
    );
    const secondPageId = (getStructured(newPageRes).data as {pageId: string})
      .pageId;
    assert.ok(secondPageId && secondPageId !== firstPageId);

    const list2 = await runCliJson(['list_pages'], envCtx);
    const pages2 = (
      getStructured(list2).data as {pageInfos: Array<{pageId: string}>}
    ).pageInfos.filter(p => !session.baselinePageIds.includes(p.pageId));
    assert.equal(pages2.length, 2);

    await runCliJson(['select_page', firstPageId], envCtx);
    await runCliJson(
      ['navigate_page', '--type', 'url', '--url', `${server.baseUrl}/#step2`],
      envCtx,
    );
    await runCliJson(['navigate_page', 'back'], envCtx);
    await runCliJson(['navigate_page', 'forward'], envCtx);
    await runCliJson(
      ['navigate_page', '--type', 'url', '--url', `${server.baseUrl}/form`],
      envCtx,
    );
    await runCliJson(['navigate_page', 'reload'], envCtx);

    // page: wait_for_element, wait_for, scroll_by, detect_captcha
    await runCliJson(['click', '#spawn-delayed'], envCtx);
    const waitElRes = await runCliJson(
      ['wait_for_element', '#delayed-el', '--timeout', '5000'],
      envCtx,
    );
    assert.equal(
      (getStructured(waitElRes).data as {appeared?: boolean}).appeared,
      true,
    );

    const waitForRes = await runCliJson(
      ['wait_for', 'Appeared Text', '--timeout', '5000'],
      envCtx,
    );
    assert.equal(getStructured(waitForRes).success, true);

    const scrollRes = await runCliJson(
      ['scroll_by', 'down', '--pixels', '400'],
      envCtx,
    );
    const scrollData = getStructured(scrollRes).data as {
      direction?: string;
      pixels?: number;
      result?: string;
    };
    assert.equal(scrollData.direction, 'down');
    assert.equal(scrollData.result, 'scrolled down 400px');
    const scrollYRes = await runCliJson(
      ['evaluate_script', '() => window.scrollY'],
      envCtx,
    );
    assert.ok(
      Number(getEvalValue(scrollYRes)) > 0,
      `Expected window.scrollY > 0 after scroll_by down, got ${String(getEvalValue(scrollYRes))}`,
    );

    const captchaRes = await runCliJson(
      ['detect_captcha', '--action', 'detect'],
      envCtx,
    );
    const captchaData = getStructured(captchaRes).data as {
      action?: string;
      assessment?: {detected?: boolean; status?: string};
    };
    assert.equal(captchaData.action, 'detect');
    assert.equal(captchaData.assessment?.detected, false);
    assert.equal(captchaData.assessment?.status, 'not_detected');

    await runCliJson(['close_page', secondPageId], envCtx);
    const afterClose = await runCliJson(['list_pages'], envCtx);
    const pagesAfter = (
      getStructured(afterClose).data as {pageInfos: Array<{pageId: string}>}
    ).pageInfos.filter(p => !session.baselinePageIds.includes(p.pageId));
    assert.equal(pagesAfter.length, 1);
  });

  it('F16 & F12: covers dom (5) + css (1) tools including ax/vom snapshots and UID styling', async () => {
    const envCtx = session.envCtx;
    await runCliJson(['navigate_page', `${server.baseUrl}/`], envCtx);

    const qSingle = await runCliJson(['query_dom', '#status-text'], envCtx);
    const singleData = getStructured(qSingle).data as {
      found: boolean;
      textContent?: string;
    };
    assert.equal(singleData.found, true);
    assert.equal(singleData.textContent, 'Ready');

    const qAll = await runCliJson(
      ['query_dom', 'button', '--all', 'true'],
      envCtx,
    );
    const allData = getStructured(qAll).data as {count: number};
    assert.ok(allData.count >= 4);

    const structRes = await runCliJson(
      ['get_dom_structure', '--maxDepth', '3', '--includeText', 'true'],
      envCtx,
    );
    assert.equal(
      (getStructured(structRes).data as {tag?: string}).tag?.toLowerCase(),
      'body',
    );

    const clickableRes = await runCliJson(['find_clickable_elements'], envCtx);
    const clickables = getStructured(clickableRes).data as Array<{
      text: string;
    }>;
    assert.ok(Array.isArray(clickables) && clickables.length >= 4);

    // take_snapshot in vom mode (saves file) & ax mode (assigns numeric UIDs)
    const snapPath = path.join(envCtx.workspaceDir, 'vom-snapshot.txt');
    const vomSnap = await runCliJson(
      ['take_snapshot', '--mode', 'vom', '--filePath', snapPath],
      envCtx,
    );
    assert.equal(fs.existsSync(snapPath), true);
    const vomContent = fs.readFileSync(snapPath, 'utf-8');
    assert.ok(vomContent.includes('@vom'));
    assert.ok(Number(getStructured(vomSnap).nodeCount) > 0);

    const axSnap = await runCliJson(['take_snapshot', '--mode', 'ax'], envCtx);
    const axText = String(getStructured(axSnap).textOutline ?? '');
    assert.ok(axText.includes('Fixture Home') || axText.includes('Click Me'));

    // Extract a non-root UID from latest ax snapshot for get_css_styles by uid
    const uidMatch =
      /uid=(\d+_[1-9]\d*)/.exec(axText) ?? /(\d+_[1-9]\d*)/.exec(axText);
    assert.ok(uidMatch, `Expected non-root UID in snapshot text: ${axText}`);

    // reveal_in_devtools (main frame, short duration)
    const revealRes = await runCliJson(
      ['reveal_in_devtools', '#status-text', '--durationMs', '200'],
      envCtx,
    );
    assert.equal(getStructured(revealRes).success, true);

    // get_css_styles by selector & by uid
    const cssSel = await runCliJson(['get_css_styles', '#status-text'], envCtx);
    const cssSelData = getStructured(cssSel).data as {
      totalRules: number;
      rules: Array<{
        selector: string;
        properties: Array<{name: string; value: string; status: string}>;
      }>;
    };
    assert.ok(cssSelData.totalRules >= 1);
    const styledRule = cssSelData.rules.find(r =>
      r.selector.includes('.styled-box'),
    );
    assert.ok(styledRule, 'Expected .styled-box rule in get_css_styles');
    assert.ok(
      styledRule.properties.some(
        p => p.name === 'color' && p.value.includes('rgb(255, 0, 0)'),
      ),
    );
    assert.ok(
      styledRule.properties.some(
        p => p.name === 'font-size' && p.value === '18px',
      ),
    );

    const cssUid = await runCliJson(['get_css_styles', uidMatch[1]], envCtx);
    const cssUidData = getStructured(cssUid).data as {
      totalRules: number;
      rules: Array<{selector: string}>;
    };
    assert.ok(cssUidData.totalRules >= 1);
    assert.ok(Array.isArray(cssUidData.rules) && cssUidData.rules.length >= 1);
  });

  it('F21: covers all 8 input tools (click, click_at, hover, fill, fill_form, press_key, drag, upload_file)', async () => {
    const envCtx = session.envCtx;
    await runCliJson(['navigate_page', `${server.baseUrl}/`], envCtx);

    await runCliJson(['click', '#btn-click'], envCtx);
    const c1 = await runCliJson(
      [
        'evaluate_script',
        '() => document.getElementById("status-text").textContent',
      ],
      envCtx,
    );
    assert.equal(getEvalValue(c1), 'Clicked 1');

    await runCliJson(['hover', '#btn-hover'], envCtx);
    const cHover = await runCliJson(
      [
        'evaluate_script',
        '() => document.getElementById("status-text").textContent',
      ],
      envCtx,
    );
    assert.equal(getEvalValue(cHover), 'Hovered');

    const boxRes = await runCliJson(['query_dom', '#btn-click'], envCtx);
    const box = (
      getStructured(boxRes).data as {
        boundingBox: {x: number; y: number; width: number; height: number};
      }
    ).boundingBox;
    const cx = Math.round(box.x + box.width / 2);
    const cy = Math.round(box.y + box.height / 2);
    await runCliJson(['click_at', String(cx), String(cy)], envCtx);
    const c2 = await runCliJson(
      ['evaluate_script', '() => window.__clicked'],
      envCtx,
    );
    assert.equal(getEvalValue(c2), 2);

    await runCliJson(['navigate_page', `${server.baseUrl}/form`], envCtx);

    await runCliJson(['fill', '#name-input', 'SingleFill'], envCtx);
    await runCliJson(['press_key', 'Enter'], envCtx);
    const keyVal = await runCliJson(
      [
        'evaluate_script',
        '() => document.getElementById("key-result").textContent',
      ],
      envCtx,
    );
    assert.equal(getEvalValue(keyVal), 'key:Enter');

    const formElements = JSON.stringify([
      {selector: '#name-input', value: 'Alice'},
      {selector: '#email-input', value: 'alice@example.com'},
      {selector: '#agree-checkbox', value: 'true'},
      {selector: '#role-select', value: 'admin'},
    ]);
    await runCliJson(['fill_form', '--elements', formElements], envCtx);
    await runCliJson(['click', '#submit-btn'], envCtx);
    const formRes = await runCliJson(
      [
        'evaluate_script',
        '() => document.getElementById("form-result").textContent',
      ],
      envCtx,
    );
    assert.equal(getEvalValue(formRes), 'Alice|alice@example.com|true|admin');

    await runCliJson(['drag', '#drag-source', '#drag-target'], envCtx);
    const dragRes = await runCliJson(
      [
        'evaluate_script',
        '() => document.getElementById("drag-target").dataset.dropped',
      ],
      envCtx,
    );
    assert.equal(getEvalValue(dragRes), 'yes');

    const uploadPath = path.join(envCtx.workspaceDir, 'sample-upload.txt');
    fs.writeFileSync(uploadPath, 'e2e upload payload', 'utf-8');
    await runCliJson(
      ['upload_file', '--selector', '#file-input', '--filePath', uploadPath],
      envCtx,
    );
    const uploadRes = await runCliJson(
      [
        'evaluate_script',
        '() => document.getElementById("upload-result").textContent',
      ],
      envCtx,
    );
    assert.equal(getEvalValue(uploadRes), 'sample-upload.txt');

    // Positional upload_file override slot check (completes 18/18 OVERRIDE_SLOT_BUILDERS)
    const uploadPosPath = path.join(
      envCtx.workspaceDir,
      'sample-upload-pos.txt',
    );
    fs.writeFileSync(uploadPosPath, 'e2e positional upload payload', 'utf-8');
    await runCliJson(['upload_file', '#file-input', uploadPosPath], envCtx);
    const uploadPosRes = await runCliJson(
      [
        'evaluate_script',
        '() => document.getElementById("upload-result").textContent',
      ],
      envCtx,
    );
    assert.equal(getEvalValue(uploadPosRes), 'sample-upload-pos.txt');
  });

  it('F19, F15 & F11: covers frames (2), dialog (1), and console (2) tools', async () => {
    const envCtx = session.envCtx;

    // frames: list_frames, select_frame
    await runCliJson(['navigate_page', `${server.baseUrl}/iframe`], envCtx);
    const framesRes = await runCliJson(['list_frames'], envCtx);
    const framesData = getStructured(framesRes).data as {
      frameInfos: Array<{url: string}>;
      selectedIndex: number;
    };
    assert.ok(framesData.frameInfos.length >= 2);
    assert.ok(framesData.frameInfos.some(f => f.url.includes('/iframe-child')));

    const selFrameRes = await runCliJson(['select_frame', '1'], envCtx);
    assert.equal(
      (getStructured(selFrameRes).data as {selectedIndex?: number})
        .selectedIndex,
      1,
    );
    await runCliJson(['click', '#child-btn'], envCtx);
    const childText = await runCliJson(
      [
        'evaluate_script',
        '() => document.getElementById("child-text")?.textContent',
      ],
      envCtx,
    );
    assert.equal(getEvalValue(childText), 'Child Clicked');
    await runCliJson(['select_frame', '0'], envCtx);

    // dialog: handle_dialog + dialogOpened event + evaluate_script --dialogAction
    await runCliJson(['navigate_page', `${server.baseUrl}/dialog`], envCtx);
    const alertClick = await runCliJson(['click', '#btn-alert'], envCtx);
    const alertEvents = getStructured(alertClick).events as
      | {dialogOpened?: {type: string; message: string}}
      | undefined;
    assert.equal(alertEvents?.dialogOpened?.type, 'alert');
    assert.equal(alertEvents?.dialogOpened?.message, 'e2e-alert');

    const acceptRes = await runCliJson(
      ['handle_dialog', '--action', 'accept'],
      envCtx,
    );
    // 部分浏览器会自行关闭 JS 弹窗（如 fingerprint 版 Chromium）：此时 handle_dialog
    // 清理幽灵状态并返回 alreadyDismissed，prompt() 直接返回 null
    const browserAutoDismissesDialogs =
      (getStructured(acceptRes).data as {alreadyDismissed?: boolean})
        ?.alreadyDismissed === true;
    const alertOut = await runCliJson(
      [
        'evaluate_script',
        '() => document.getElementById("dialog-out").textContent',
      ],
      envCtx,
    );
    assert.equal(getEvalValue(alertOut), 'alert-done');

    await runCliJson(['click', '#btn-prompt'], envCtx);
    await runCliJson(
      ['handle_dialog', '--action', 'accept', '--promptText', 'e2e-val'],
      envCtx,
    );
    const promptOut = await runCliJson(
      [
        'evaluate_script',
        '() => document.getElementById("dialog-out").textContent',
      ],
      envCtx,
    );
    const promptValue = getEvalValue(promptOut);
    if (browserAutoDismissesDialogs) {
      // 浏览器自行关闭弹窗与 dialogAction 存在竞态：prompt 可能收到我们输入的值，也可能收到 null
      assert.ok(
        promptValue === 'prompt:e2e-val' || promptValue === 'prompt:null',
        `unexpected prompt result: ${String(promptValue)}`,
      );
    } else {
      assert.equal(promptValue, 'prompt:e2e-val');
    }

    await withTemporaryPage(session, `${server.baseUrl}/dialog`, async () => {
      const inlinePrompt = await runCliJson(
        [
          'evaluate_script',
          "() => prompt('inline-q')",
          '--dialogAction',
          'inline-ans',
        ],
        envCtx,
      );
      const inlineValue = getEvalValue(inlinePrompt);
      if (browserAutoDismissesDialogs) {
        assert.ok(inlineValue === 'inline-ans' || inlineValue === null);
      } else {
        assert.equal(inlineValue, 'inline-ans');
      }
    });

    // console: list_console_messages, get_console_message
    await runCliJson(['navigate_page', `${server.baseUrl}/console`], envCtx);
    const consoleList = await runCliJson(['list_console_messages'], envCtx);
    const consoleData = getStructured(consoleList).data as {
      messages: Array<{consoleMessageStableId: number; message: string}>;
    };
    assert.ok(consoleData.messages.length >= 3);
    const targetMsg = consoleData.messages.find(m =>
      m.message.includes('e2e-info-msg'),
    );
    assert.ok(targetMsg);

    const msgDetail = await runCliJson(
      ['get_console_message', String(targetMsg.consoleMessageStableId)],
      envCtx,
    );
    const msgStructured = getStructured(msgDetail);
    const msgData = msgStructured.data as {
      consoleMessageStableId?: number;
      message?: string;
      args?: string[];
    };
    assert.equal(
      msgData.consoleMessageStableId,
      targetMsg.consoleMessageStableId,
    );
    const msgText = `${String(msgStructured.message ?? '')} ${String(msgData.message ?? '')} ${(msgData.args ?? []).join(' ')}`;
    assert.ok(
      msgText.includes('e2e-info-msg'),
      `Expected e2e-info-msg in console message detail: ${msgText}`,
    );
  });

  it('F17, F25, F26 & F27: covers emulation (2), recorder (2), screencast (2), and screenshot (1)', async () => {
    const envCtx = session.envCtx;
    await runCliJson(['navigate_page', `${server.baseUrl}/form`], envCtx);

    // emulation: resize_page & emulate
    await runCliJson(['resize_page', '1024', '768'], envCtx);
    const sizeCheck = await runCliJson(
      [
        'evaluate_script',
        '() => ({w: window.innerWidth, h: window.innerHeight})',
      ],
      envCtx,
    );
    const sizeVal = getEvalValue(sizeCheck) as {w: number; h: number};
    assert.equal(sizeVal.w, 1024);
    assert.equal(sizeVal.h, 768);

    await runCliJson(
      [
        'emulate',
        '--viewport',
        '800x600x2,mobile',
        '--userAgent',
        'E2EAgent/1.0',
        '--colorScheme',
        'dark',
      ],
      envCtx,
    );
    const emuCheck = await runCliJson(
      [
        'evaluate_script',
        '() => ({ua: navigator.userAgent, dpr: window.devicePixelRatio})',
      ],
      envCtx,
    );
    const emuVal = getEvalValue(emuCheck) as {ua: string; dpr: number};
    assert.equal(emuVal.ua, 'E2EAgent/1.0');
    assert.equal(emuVal.dpr, 2);

    // recorder: record_start & record_stop
    await runCliJson(['record_start'], envCtx);
    await runCliJson(['fill', '#name-input', 'RecordedUser'], envCtx);
    const recStop = await runCliJson(['record_stop'], envCtx);
    const evidence = getStructured(recStop).evidence as {
      interactions: Array<{type: string}>;
    };
    assert.ok(evidence.interactions.length >= 1);

    // screencast: screencast_start & screencast_stop (no ffmpeg required)
    const mp4Path = path.join(envCtx.workspaceDir, 'e2e-cast.mp4');
    await runCliJson(['screencast_start', '--filePath', mp4Path], envCtx);
    await runCliJson(['click', '#submit-btn'], envCtx);
    const castStop = await runCliJson(['screencast_stop'], envCtx);
    assert.equal(getStructured(castStop).success, true);
    assert.equal(fs.existsSync(mp4Path), true);
    assert.ok(fs.statSync(mp4Path).size > 0);

    // screenshot: take_screenshot (filePath png & base64 jpeg)
    const pngPath = path.join(envCtx.workspaceDir, 'shot.png');
    const shotFile = await runCliJson(
      ['take_screenshot', '--format', 'png', '--filePath', pngPath],
      envCtx,
    );
    assert.equal(getStructured(shotFile).success, true);
    assert.equal(fs.existsSync(pngPath), true);
    const pngHeader = fs.readFileSync(pngPath).subarray(0, 4);
    assert.deepEqual(pngHeader, Buffer.from([0x89, 0x50, 0x4e, 0x47]));

    const shotInline = await runCliJson(
      ['take_screenshot', '--format', 'jpeg', '--quality', '75'],
      envCtx,
    );
    assert.equal(getStructured(shotInline).success, true);
    const inlineJson = shotInline.json as {images?: Array<{data: string}>};
    assert.ok(
      (inlineJson.images && inlineJson.images.length > 0) ||
        typeof getStructured(shotInline).base64 === 'string',
    );
  });

  it('F18: covers all 5 extensions tools in an isolated session (install, list, reload, trigger_extension_action, uninstall)', async t => {
    if (session.remote) {
      // 远程接入已有浏览器时未由 browsercli 启动浏览器，无 Extensions CDP 域
      t.skip(
        'remote browser has no Extensions domain (needs --isolated launch)',
      );
      return;
    }
    const extSession = await startIsolatedBrowserSession('t1-ext', {
      profile: 'full',
      initialUrl: `${server.baseUrl}/`,
    });
    try {
      const extDir = createTestExtensionDir(extSession.envCtx.workspaceDir, {
        withPopup: false,
      });

      const instRes = await runCliJson(
        ['install_extension', extDir],
        extSession.envCtx,
      );
      const extId = String(getStructured(instRes).id ?? '');
      assert.ok(extId.length > 0);

      const listRes = await runCliJson(['list_extensions'], extSession.envCtx);
      const extensions = getStructured(listRes).extensions as Array<{
        id: string;
        name: string;
      }>;
      assert.ok(extensions.some(e => e.id === extId));

      const reloadRes = await runCliJson(
        ['reload_extension', extId],
        extSession.envCtx,
      );
      assert.equal(getStructured(reloadRes).success, true);
      assert.equal(getStructured(reloadRes).id, extId);

      const listReloaded = await runCliJson(
        ['list_extensions'],
        extSession.envCtx,
      );
      const reloadedExts = getStructured(listReloaded).extensions as Array<{
        id: string;
      }>;
      const currentId = reloadedExts[0]?.id ?? extId;

      const uninstRes = await runCliJson(
        ['uninstall_extension', currentId],
        extSession.envCtx,
      );
      assert.equal(getStructured(uninstRes).success, true);

      const listAfter = await runCliJson(
        ['list_extensions'],
        extSession.envCtx,
      );
      const afterExts = getStructured(listAfter).extensions as Array<{
        id: string;
      }>;
      assert.equal(
        afterExts.some(e => e.id === currentId),
        false,
      );

      // Reinstall to test trigger_extension_action's headless ToolError contract
      const reinstRes = await runCliJson(
        ['install_extension', extDir],
        extSession.envCtx,
      );
      const reinstId = String(getStructured(reinstRes).id ?? '');
      const trigRes = await runCli(
        ['trigger_extension_action', reinstId],
        extSession.envCtx,
      );
      assert.notEqual(trigRes.status, 0);
      assert.match(
        trigRes.stderr,
        /Extensions\.triggerAction|RUNTIME|default_popup|not found|extension/i,
      );
      assert.doesNotMatch(trigRes.stderr, /VALIDATION|Missing required/i);
    } finally {
      await extSession.stop();
    }
  });
});
