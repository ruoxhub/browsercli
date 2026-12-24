/**
 * @license
 * Copyright 2026 Browser-CLI
 * SPDX-License-Identifier: Apache-2.0
 */

import assert from 'node:assert/strict';
import {describe, it} from 'node:test';

import {formatToolResponseAsMarkdown} from '../../../src/cli/formatResponse.js';
import {renderEnrichmentSections} from '../../../src/formatters/enrichmentFormatter.js';

const OBSERVATION = {
  waitedMs: 1500,
  settled: false,
  requests: [
    {
      id: 1,
      method: 'GET',
      url: 'https://example.com/api/sign',
      resourceType: 'xhr',
      status: 200,
    },
  ],
  pending: [],
  failed: [],
  pageErrors: [],
};

describe('renderEnrichmentSections', () => {
  it('renders nothing when neither observation nor warnings are present', () => {
    assert.deepEqual(renderEnrichmentSections({}), []);
    assert.deepEqual(renderEnrichmentSections({observation: null}), []);
    assert.deepEqual(renderEnrichmentSections({warnings: []}), []);
  });

  it('renders the observation section from a valid payload', () => {
    const lines = renderEnrichmentSections({observation: OBSERVATION});
    assert.equal(lines[0], '');
    assert.equal(lines[1], '## Observation');
    assert.equal(lines[2], '```text');
    assert.match(lines[3]!, /^observation: waitedMs=1500/);
    assert.equal(lines[lines.length - 1], '```');
  });

  it('ignores malformed observation payloads instead of rendering garbage', () => {
    assert.deepEqual(renderEnrichmentSections({observation: {foo: 1}}), []);
  });

  it('renders warnings as a bullet list and drops non-warning entries', () => {
    const lines = renderEnrichmentSections({
      warnings: [
        {
          code: 'value_truncated',
          uid: '1_4',
          target: 'uid=1_4',
          expected: 'abcdefgh',
          actual: 'abcd',
        },
        {code: 'bogus', target: 'x'},
      ],
    });
    assert.deepEqual(lines, [
      '',
      '## Warnings',
      '- warning: value_truncated uid=1_4 expected="abcdefgh" actual="abcd"',
    ]);
  });

  it('falls back to target= when the warning has no uid', () => {
    const lines = renderEnrichmentSections({
      warnings: [
        {
          code: 'value_rewritten',
          uid: null,
          target: '#name',
          expected: 'alice',
          actual: 'bob',
        },
      ],
    });
    assert.ok(
      lines.some(line =>
        line.startsWith('- warning: value_rewritten target=#name'),
      ),
    );
  });

  it('is wired into markdown rendering of tool responses', () => {
    const md = formatToolResponseAsMarkdown('click', {
      structuredContent: {success: true, observation: OBSERVATION},
    });
    assert.match(md, /## Observation/);
  });
});
