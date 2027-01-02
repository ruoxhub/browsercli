/**
 * @license
 * Copyright 2026 Browser-CLI
 * SPDX-License-Identifier: Apache-2.0
 */

import assert from 'node:assert/strict';
import {describe, it} from 'node:test';

import type {WaitForEventsResult} from '../../../../src/modules/browser/WaitForHelper.js';
import {
  click,
  clickAt,
  drag,
  fill,
  fillForm,
  hover,
  pressKey,
  uploadFile,
} from '../../../../src/tools/input.js';
import {ToolResponseAccumulator} from '../../../../src/worker/ToolResponse.js';
import {
  fakeFormElement,
  type FakeFormElementInit,
  fakeFormLocator,
  type FakeFormLocatorOptions,
} from '../../helpers/fakeFormControl.js';

/** 观察 observe 参数是否透传给等待助手，并返回可控的 wait 结果。 */
function makeActionPage(waitResult: WaitForEventsResult | undefined) {
  const calls: Array<{observe?: boolean}> = [];
  return {
    calls,
    page: {
      getSelectedFrameOrNull: () => ({
        locator: () => ({click: async () => undefined}),
      }),
      ensureDebugger: async () => ({isPaused: () => false}),
      waitForEventsAfterAction: async (
        action: (signal: AbortSignal) => Promise<unknown>,
        options?: {observe?: boolean},
      ) => {
        calls.push({
          ...(options?.observe !== undefined ? {observe: options.observe} : {}),
        });
        await action(new AbortController().signal);
        return waitResult;
      },
    },
  };
}

const OBSERVED_WAIT_RESULT: WaitForEventsResult = {
  observation: {
    waitedMs: 120,
    settled: true,
    requests: [
      {
        id: 1,
        method: 'POST',
        url: 'https://example.com/api/submit',
        resourceType: 'xhr',
        status: 200,
      },
    ],
    pending: [],
    failed: [],
    pageErrors: [],
  },
};

/** 无选中页面的 SessionContext 桩（materialize 只用 getSelectedBrowserPage）。 */
const EMPTY_SESSION = {getSelectedBrowserPage: () => undefined};

const INTERACTIVE_TOOLS = [
  'click',
  'click_at',
  'drag',
  'fill',
  'fill_form',
  'hover',
  'press_key',
  'upload_file',
] as const;

describe('interactive tools --observe parameter', () => {
  it('declares a boolean observe parameter on every includeSnapshot tool', () => {
    const tools = {
      click,
      clickAt,
      drag,
      fill,
      fillForm,
      hover,
      pressKey,
      uploadFile,
    };
    for (const name of INTERACTIVE_TOOLS) {
      const tool =
        tools[
          {
            click: 'click',
            click_at: 'clickAt',
            drag: 'drag',
            fill: 'fill',
            fill_form: 'fillForm',
            hover: 'hover',
            press_key: 'pressKey',
            upload_file: 'uploadFile',
          }[name] as keyof typeof tools
        ];
      const schema = tool.schema as Record<string, unknown>;
      assert.ok('observe' in schema, `${name} is missing the observe param`);
      assert.ok(
        'includeSnapshot' in schema,
        `${name} is missing includeSnapshot`,
      );
    }
  });

  it('forwards observe to waitForEventsAfterAction for click', async () => {
    const {calls, page} = makeActionPage(OBSERVED_WAIT_RESULT);
    const response = new ToolResponseAccumulator();
    await click.handler(
      {
        page: page as never,
        params: {selector: '#submit', observe: true},
      },
      response,
      {} as never,
    );
    assert.deepEqual(calls, [{observe: true}]);
    assert.deepEqual(response.getObservationRequest(), {skipSnapshot: false});
    assert.deepEqual(response.getWaitForResult(), OBSERVED_WAIT_RESULT);
  });

  it('does not enable observation when observe is not set', async () => {
    const {calls, page} = makeActionPage(undefined);
    const response = new ToolResponseAccumulator();
    await click.handler(
      {
        page: page as never,
        params: {selector: '#submit'},
      },
      response,
      {} as never,
    );
    assert.deepEqual(calls, [{}]);
    assert.equal(response.getObservationRequest(), undefined);
  });

  it('skips the snapshot delta part when a dialog opened during the action', async () => {
    const {page} = makeActionPage({
      dialogOpened: {type: 'alert', message: 'hi'},
      observation: OBSERVED_WAIT_RESULT.observation,
    });
    const response = new ToolResponseAccumulator();
    await click.handler(
      {
        page: page as never,
        params: {selector: '#submit', observe: true},
      },
      response,
      {} as never,
    );
    assert.deepEqual(response.getObservationRequest(), {skipSnapshot: true});
  });

  it('reports requests even when a dialog opened', async () => {
    const response = new ToolResponseAccumulator();
    response.attachWaitForResult({
      dialogOpened: {type: 'alert', message: 'hi'},
      observation: OBSERVED_WAIT_RESULT.observation,
    });
    response.attachObservation({skipSnapshot: true});
    // 无 BrowserPage：跳过快照，但仍汇总请求
    await response.materialize(EMPTY_SESSION as never, undefined);
    const content = response.getStructuredContent() as {
      observation?: {requests: unknown[]; snapshot?: unknown};
    };
    assert.equal(content.observation?.requests.length, 1);
    assert.equal(content.observation?.snapshot, undefined);
  });

  it('materializes observation with a snapshot delta from the latest revision', async () => {
    const response = new ToolResponseAccumulator();
    response.attachWaitForResult(OBSERVED_WAIT_RESULT);
    response.attachObservation({});
    const capturedOptions: unknown[] = [];
    const fakePage = {
      captureSnapshot: async (options?: unknown) => {
        capturedOptions.push(options);
        return {
          snapshotId: '2',
          revision: 2,
          root: {role: 'WebArea', name: 'doc', id: '2_0'},
          idToNode: new Map(),
          formattedText: '',
          nodeCount: 1,
          delta: {
            status: 'delta',
            baseRevision: 1,
            revision: 2,
            added: 1,
            removed: 0,
            changed: 0,
            entries: [
              {
                op: '+',
                uid: '2_1',
                role: 'button',
                name: '提交',
                path: 'WebArea',
              },
            ],
          },
        };
      },
    };
    await response.materialize(EMPTY_SESSION as never, fakePage as never);
    assert.deepEqual(capturedOptions, [{delta: true}]);
    const content = response.getStructuredContent() as {
      observation: {
        waitedMs: number;
        settled: boolean;
        requests: unknown[];
        pending: unknown[];
        failed: unknown[];
        pageErrors: unknown[];
        snapshot: {status: string; lines: string[]; entries: unknown[]};
      };
    };
    assert.equal(content.observation.waitedMs, 120);
    assert.equal(content.observation.settled, true);
    assert.equal(content.observation.snapshot.status, 'delta');
    assert.equal(content.observation.snapshot.entries.length, 1);
    assert.ok(
      content.observation.snapshot.lines.some(line =>
        line.startsWith('+ uid=2_1'),
      ),
    );
  });

  it('marks no_baseline when the page has no previous revision', async () => {
    const response = new ToolResponseAccumulator();
    response.attachWaitForResult(OBSERVED_WAIT_RESULT);
    response.attachObservation({});
    const fakePage = {
      captureSnapshot: async () => ({
        snapshotId: '1',
        revision: 1,
        root: {role: 'WebArea', name: 'doc', id: '1_0'},
        idToNode: new Map(),
        formattedText: '',
        nodeCount: 1,
        delta: {
          status: 'full',
          reason: 'no_baseline',
          revision: 1,
          added: 0,
          removed: 0,
          changed: 0,
          entries: [],
        },
      }),
    };
    await response.materialize(EMPTY_SESSION as never, fakePage as never);
    const content = response.getStructuredContent() as {
      observation: {snapshot: {status: string; reason?: string}};
    };
    assert.equal(content.observation.snapshot.status, 'full');
    assert.equal(content.observation.snapshot.reason, 'no_baseline');
  });

  it('captures once when includeSnapshot and observe are both requested', async () => {
    const response = new ToolResponseAccumulator();
    response.attachWaitForResult(OBSERVED_WAIT_RESULT);
    response.attachObservation({});
    response.includeSnapshot();
    const capturedOptions: unknown[] = [];
    const fakePage = {
      captureSnapshot: async (options?: unknown) => {
        capturedOptions.push(options);
        return {
          snapshotId: '2',
          revision: 2,
          root: {role: 'WebArea', name: 'doc', id: '2_0'},
          idToNode: new Map(),
          formattedText: 'uid=2_0 WebArea "doc"',
          nodeCount: 1,
          delta: {
            status: 'delta',
            baseRevision: 1,
            revision: 2,
            added: 1,
            removed: 0,
            changed: 0,
            entries: [
              {
                op: '+',
                uid: '2_1',
                role: 'button',
                name: '提交',
                path: 'WebArea',
              },
            ],
          },
        };
      },
    };
    await response.materialize(EMPTY_SESSION as never, fakePage as never);
    assert.equal(capturedOptions.length, 1, 'snapshot is captured once');
    const content = response.getStructuredContent() as {
      snapshot: {revision: number; textOutline: string};
      observation: {snapshot: {status: string; baseRevision?: number}};
    };
    assert.equal(content.snapshot.revision, 2);
    assert.equal(content.snapshot.textOutline, 'uid=2_0 WebArea "doc"');
    assert.equal(content.observation.snapshot.status, 'delta');
    assert.equal(content.observation.snapshot.baseRevision, 1);
  });

  it('still reports requests when the snapshot cannot be captured', async () => {
    const response = new ToolResponseAccumulator();
    response.attachWaitForResult(OBSERVED_WAIT_RESULT);
    response.attachObservation({});
    const fakePage = {
      captureSnapshot: async () => {
        throw new Error('page closed');
      },
    };
    await response.materialize(EMPTY_SESSION as never, fakePage as never);
    const content = response.getStructuredContent() as {
      observation: {requests: unknown[]; snapshot?: unknown};
    };
    assert.equal(content.observation.requests.length, 1);
    assert.equal(content.observation.snapshot, undefined);
  });

  it('surfaces page errors and failed requests in the observation payload', async () => {
    const response = new ToolResponseAccumulator();
    response.attachWaitForResult({
      pageErrors: ['TypeError: boom'],
      observation: {
        waitedMs: 1500,
        settled: false,
        requests: [
          {
            id: 1,
            method: 'GET',
            url: 'https://example.com/api/slow',
            resourceType: 'fetch',
          },
          {
            id: 2,
            method: 'GET',
            url: 'https://example.com/api/500',
            resourceType: 'xhr',
            status: 500,
            error: 'HTTP 500',
          },
        ],
        pending: [
          {
            id: 1,
            method: 'GET',
            url: 'https://example.com/api/slow',
            resourceType: 'fetch',
          },
        ],
        failed: [
          {
            id: 2,
            method: 'GET',
            url: 'https://example.com/api/500',
            resourceType: 'xhr',
            status: 500,
            error: 'HTTP 500',
          },
        ],
        pageErrors: ['TypeError: boom'],
      },
    });
    response.attachObservation({skipSnapshot: true});
    await response.materialize(EMPTY_SESSION as never, undefined);
    const content = response.getStructuredContent() as {
      observation: {
        waitedMs: number;
        settled: boolean;
        pending: unknown[];
        failed: unknown[];
        pageErrors: string[];
      };
    };
    assert.equal(content.observation.waitedMs, 1500);
    assert.equal(content.observation.settled, false);
    assert.equal(content.observation.pending.length, 1);
    assert.equal(content.observation.failed.length, 1);
    assert.deepEqual(content.observation.pageErrors, ['TypeError: boom']);
  });
});

describe('fill / fill_form / select read-back warnings', () => {
  function fillFrame(
    init: FakeFormElementInit,
    options?: FakeFormLocatorOptions,
  ) {
    const el = fakeFormElement(init);
    const locator = fakeFormLocator(el, options);
    const frame = {
      locator: () => locator,
      page: () => {
        throw new Error('page() must not be used');
      },
    };
    return {frame, el, locator};
  }

  async function runFill(
    frame: unknown,
    params: {selector: string; value: string},
  ) {
    const response = new ToolResponseAccumulator();
    await fill.handler(
      {
        page: {getSelectedFrameOrNull: () => frame} as never,
        params,
      },
      response,
      {} as never,
    );
    return response;
  }

  it('reports no warning when the read-back value matches', async () => {
    const {frame} = fillFrame({tag: 'input', name: 'nick'});
    const response = await runFill(frame, {selector: '#name', value: 'alice'});
    assert.deepEqual(response.getReadbackWarnings(), []);
    assert.equal(
      (response.getStructuredContent() as {success: boolean}).success,
      true,
    );
  });

  it('reports value_truncated for a maxlength-clipped fill without changing success', async () => {
    const {frame} = fillFrame(
      {tag: 'input', maxLength: 6},
      {rewrite: value => value.slice(0, 6)},
    );
    const response = await runFill(frame, {
      selector: '#name',
      value: 'abcdefghij',
    });
    assert.deepEqual(response.getReadbackWarnings(), [
      {
        code: 'value_truncated',
        uid: null,
        target: '#name',
        expected: 'abcdefghij',
        actual: 'abcdef',
      },
    ]);
    await response.materialize(EMPTY_SESSION as never, undefined);
    const content = response.getStructuredContent() as {
      success: boolean;
      warnings?: unknown[];
    };
    assert.equal(content.success, true);
    assert.equal(content.warnings?.length, 1);
  });

  it('reports value_rewritten for a mask-rewritten value', async () => {
    const {locator} = fillFrame(
      {tag: 'input', name: 'phone'},
      {rewrite: () => '138****8000'},
    );
    const response = new ToolResponseAccumulator();
    await fill.handler(
      {
        page: {getLocatorByUid: async () => locator} as never,
        params: {uid: '1_4', value: '13800138000'},
      },
      response,
      {} as never,
    );
    assert.deepEqual(response.getReadbackWarnings(), [
      {
        code: 'value_rewritten',
        uid: '1_4',
        target: 'uid=1_4',
        expected: '13800138000',
        actual: '138****8000',
      },
    ]);
  });

  it('redacts password fields to lengths only', async () => {
    const {frame} = fillFrame(
      {tag: 'input', type: 'password', name: 'nick'},
      {rewrite: () => 'hunt'},
    );
    const response = await runFill(frame, {selector: '#pwd', value: 'hunter2'});
    const warnings = response.getReadbackWarnings();
    assert.deepEqual(warnings, [
      {
        code: 'value_rewritten',
        uid: null,
        target: '#pwd',
        expected: 7,
        actual: 4,
      },
    ]);
    assert.equal(JSON.stringify(warnings).includes('hunter2'), false);
    assert.equal(JSON.stringify(warnings).includes('hunt'), false);
  });

  it('reports element_detached when the element vanished after fill', async () => {
    const {frame} = fillFrame({tag: 'input'}, {counts: [1, 0]});
    const response = await runFill(frame, {selector: '#name', value: 'alice'});
    assert.deepEqual(response.getReadbackWarnings(), [
      {
        code: 'element_detached',
        uid: null,
        target: '#name',
        expected: 'alice',
        actual: null,
      },
    ]);
  });

  it('reports navigated when the action window replaced the document', async () => {
    const {frame} = fillFrame({tag: 'input'});
    const {page} = makeActionPage({
      navigatedToUrl: 'https://example.com/next',
      documentNavigated: true,
    });
    const response = new ToolResponseAccumulator();
    await fill.handler(
      {
        page: {...page, getSelectedFrameOrNull: () => frame} as never,
        params: {selector: '#name', value: 'alice'},
      },
      response,
      {} as never,
    );
    assert.deepEqual(response.getReadbackWarnings(), [
      {
        code: 'navigated',
        uid: null,
        target: '#name',
        expected: 'alice',
        actual: null,
      },
    ]);
  });

  it('does not warn navigated for same-document navigations (hash / pushState)', async () => {
    const {frame} = fillFrame({tag: 'input'});
    const {page} = makeActionPage({
      navigatedToUrl: 'https://example.com/#next',
    });
    const response = new ToolResponseAccumulator();
    await fill.handler(
      {
        page: {...page, getSelectedFrameOrNull: () => frame} as never,
        params: {selector: '#name', value: 'alice'},
      },
      response,
      {} as never,
    );
    assert.deepEqual(response.getReadbackWarnings(), []);
  });

  it('accepts the selected option label as a match for select', async () => {
    const {frame, locator} = fillFrame(
      {tag: 'select', optionLabel: '中国'},
      {rewrite: () => 'cn'},
    );
    const response = await runFill(frame, {
      selector: '#country',
      value: '中国',
    });
    assert.deepEqual(response.getReadbackWarnings(), []);
    assert.equal(
      locator.calls.some(call => call.method === 'selectOption'),
      true,
    );
  });

  for (const value of ['true', 'yes', '1', 'on', 'checked']) {
    it(`accepts boolean alias "${value}" on a native checkbox without a warning`, async () => {
      const {frame, el} = fillFrame({tag: 'input', type: 'checkbox'});
      const response = await runFill(frame, {selector: '#agree', value});
      assert.equal(el.checked, true);
      assert.deepEqual(response.getReadbackWarnings(), []);
    });
  }

  for (const value of ['false', 'no', '0', 'off', 'unchecked']) {
    it(`accepts boolean alias "${value}" when unchecking a native checkbox`, async () => {
      const {frame, el} = fillFrame({
        tag: 'input',
        type: 'checkbox',
        checked: true,
      });
      const response = await runFill(frame, {selector: '#agree', value});
      assert.equal(el.checked, false);
      assert.deepEqual(response.getReadbackWarnings(), []);
    });
  }

  for (const role of ['switch', 'checkbox', 'radio']) {
    it(`reads back an ARIA role="${role}" toggle from aria-checked`, async () => {
      const {frame, el, locator} = fillFrame({
        tag: 'div',
        text: '开启',
        attrs: {role, 'aria-checked': 'false'},
      });
      const response = await runFill(frame, {
        selector: '#toggle',
        value: 'on',
      });
      assert.equal(el.attrs['aria-checked'], 'true');
      assert.deepEqual(
        locator.calls.filter(call => call.method === 'setChecked'),
        [{method: 'setChecked', args: [true, {timeout: 10000}]}],
      );
      assert.deepEqual(response.getReadbackWarnings(), []);
      assert.equal(
        (response.getStructuredContent() as {data: {isToggle?: boolean}}).data
          .isToggle,
        true,
      );
    });
  }

  it('still warns when the page refuses the toggle change', async () => {
    const {frame} = fillFrame(
      {tag: 'div', attrs: {role: 'switch', 'aria-checked': 'false'}},
      {rejectToggle: true},
    );
    const response = await runFill(frame, {selector: '#toggle', value: 'yes'});
    assert.deepEqual(response.getReadbackWarnings(), [
      {
        code: 'value_rewritten',
        uid: null,
        target: '#toggle',
        expected: 'yes',
        actual: 'false',
      },
    ]);
  });

  it('read-backs every field of fill_form and names the offending uid', async () => {
    const locators: Record<string, ReturnType<typeof fakeFormLocator>> = {
      '#ok': fakeFormLocator(fakeFormElement({tag: 'input'})),
      '#nick': fakeFormLocator(fakeFormElement({tag: 'input', maxLength: 3}), {
        rewrite: value => value.slice(0, 3),
      }),
      '#agree': fakeFormLocator(
        fakeFormElement({tag: 'input', type: 'checkbox'}),
      ),
    };
    const frame = {
      locator: (selector: string) => locators[selector],
      page: () => {
        throw new Error('page() must not be used');
      },
    };
    const response = new ToolResponseAccumulator();
    await fillForm.handler(
      {
        page: {getSelectedFrameOrNull: () => frame} as never,
        params: {
          elements: [
            {selector: '#ok', value: 'alice'},
            {selector: '#nick', value: 'abcdef'},
            {selector: '#agree', value: 'yes'},
          ],
        },
      },
      response,
      {} as never,
    );
    assert.deepEqual(response.getReadbackWarnings(), [
      {
        code: 'value_truncated',
        uid: null,
        target: '#nick',
        expected: 'abcdef',
        actual: 'abc',
      },
    ]);
  });

  it('does not read back on click', async () => {
    const response = new ToolResponseAccumulator();
    const {page} = makeActionPage(OBSERVED_WAIT_RESULT);
    await click.handler(
      {
        page: page as never,
        params: {selector: '#submit'},
      },
      response,
      {} as never,
    );
    assert.deepEqual(response.getReadbackWarnings(), []);
  });
});
