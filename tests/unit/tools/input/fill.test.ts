/**
 * @license
 * Copyright 2026 Browser-CLI
 * SPDX-License-Identifier: Apache-2.0
 */

import assert from 'node:assert/strict';
import {describe, it} from 'node:test';

import {fill} from '../../../../src/tools/input.js';
import {fillForm} from '../../../../src/tools/input.js';
import {ToolError} from '../../../../src/utils/errors.js';

function captureResponse() {
  let content: Record<string, unknown> | undefined;
  return {
    response: {
      setStructuredContent(value: Record<string, unknown>) {
        content = value;
      },
    },
    get content() {
      return content;
    },
  };
}

describe('input fill tools', () => {
  it('fill preserves its structured response without using page()', async () => {
    let fillOptions: {timeout: number} | undefined;
    const loc = {
      count: async () => 1,
      first: () => ({evaluate: async () => false}),
      fill: async (_value: string, options: {timeout: number}) => {
        fillOptions = options;
      },
    };
    const frame = {
      locator: () => loc,
      page: () => {
        throw new Error('page() must not be used');
      },
    };
    const output = captureResponse();

    await fill.handler(
      {
        page: {getSelectedFrameOrNull: () => frame},
        params: {selector: '#name', value: 'alice', timeoutMs: 23},
      } as never,
      output.response as never,
      {} as never,
    );

    assert.deepEqual(output.content, {
      success: true,
      message: 'Successfully filled value into element: #name',
      tooltype: 'fill',
      data: {selector: '#name', value: 'alice', isSelect: false},
    });
    assert.deepEqual(fillOptions, {timeout: 23});
  });

  it('fill resumes an existing debugger-statement trap before querying', async () => {
    const calls: string[] = [];
    const loc = {
      count: async () => {
        calls.push('count');
        return 0;
      },
    };
    const frame = {
      locator: () => {
        calls.push('locator');
        return loc;
      },
    };
    const output = captureResponse();

    await assert.rejects(
      () =>
        fill.handler(
          {
            page: {
              getSelectedFrameOrNull: () => frame,
              getExistingDebugger: () => ({
                getPausedState: () => ({reason: 'debugCommand'}),
                getClient: () => ({
                  send: async (
                    method: string,
                    params: Record<string, unknown>,
                  ) => {
                    calls.push(`${method}:${JSON.stringify(params)}`);
                  },
                }),
                resume: async () => {
                  calls.push('resume');
                },
              }),
            },
            params: {selector: '#name', value: 'alice'},
          } as never,
          output.response as never,
          {} as never,
        ),
      (error: unknown) =>
        error instanceof ToolError && error.code === 'NOT_FOUND',
    );

    assert.deepEqual(calls, [
      'Debugger.setSkipAllPauses:{"skip":true}',
      'resume',
      'locator',
      'count',
      'Debugger.setSkipAllPauses:{"skip":false}',
    ]);
  });

  it('fill_form counts selected-frame fills and skips missing elements', async () => {
    const selected: Array<{value: string; timeout: number}> = [];
    const frame = {
      locator: (selector: string) =>
        selector === '#missing'
          ? {
              count: async () => 0,
            }
          : {
              count: async () => 1,
              first: () => ({
                evaluate: async (fn: (el: unknown) => unknown) =>
                  fn({tagName: 'SELECT', value: '', selectedOptions: []}),
              }),
              fill: async () => {
                throw new Error('select must not use fill');
              },
              selectOption: async (value: string, options: {timeout: number}) =>
                selected.push({value, timeout: options.timeout}),
            },
      page: () => {
        throw new Error('page() must not be used');
      },
    };
    const output = captureResponse();
    const elements = [
      {selector: '#country', value: 'SG'},
      {selector: '#missing', value: 'ignored'},
    ];

    await fillForm.handler(
      {
        page: {getSelectedFrameOrNull: () => frame},
        params: {elements, timeoutMs: 31},
      } as never,
      output.response as never,
      {} as never,
    );

    assert.deepEqual(selected, [{value: 'SG', timeout: 31}]);
    assert.deepEqual(output.content, {
      success: true,
      message: 'Successfully filled out 1/2 form elements',
      tooltype: 'fill_form',
      data: {filled: 1, total: 2, elements},
    });
  });
});
