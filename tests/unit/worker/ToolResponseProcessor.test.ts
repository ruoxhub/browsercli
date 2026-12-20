/**
 * @license
 * Copyright 2026 JSReverser-MCP
 * SPDX-License-Identifier: Apache-2.0
 */

import assert from 'node:assert';
import {mkdtempSync, readFileSync, rmSync} from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {afterEach, describe, it} from 'node:test';

import {DetailedDataManager} from '../../../src/utils/detailedDataManager.js';
import {SessionContext} from '../../../src/worker/SessionContext.js';
import {
  ToolResponseAccumulator,
  ToolResponseProcessor,
  ToolResultRecorder,
  ToolTelemetry,
  type ToolCallBudgetRecorder,
} from '../../../src/worker/ToolResponse.js';

describe('ToolResponseProcessor', () => {
  afterEach(() => {
    DetailedDataManager.destroy();
  });

  describe('ToolResponseAccumulator', () => {
    it('emits only structuredContent, never a top-level text field', () => {
      const accumulator = new ToolResponseAccumulator();
      accumulator.setStructuredContent({message: 'hello'});
      const json = accumulator.toJSON();
      assert.strictEqual(json.text, undefined);
      assert.deepStrictEqual(json.structuredContent, {message: 'hello'});
    });

    it('materializes emitted intents into canonical structuredContent envelope', () => {
      const accumulator = new ToolResponseAccumulator();
      accumulator.emit({
        kind: 'wasm',
        success: true,
        message: 'done',
        tooltype: 'collect_wasm',
        data: {count: 1},
      });
      const json = accumulator.toJSON();
      assert.strictEqual(json.text, undefined);
      assert.deepStrictEqual(json.structuredContent, {
        success: true,
        message: 'done',
        tooltype: 'collect_wasm',
        data: {count: 1},
      });
    });

    it('drops empty accumulator with no structuredContent or intents', () => {
      const accumulator = new ToolResponseAccumulator();
      const json = accumulator.toJSON();
      assert.strictEqual(json.text, undefined);
      assert.strictEqual(json.structuredContent, undefined);
    });
  });

  describe('Processor normalization', () => {
    it('passes standard ToolDefinitionResponse unchanged', () => {
      const processor = new ToolResponseProcessor();
      const standardResponse = {text: 'standard response'};
      assert.strictEqual(
        processor.normalize(standardResponse),
        standardResponse,
      );

      const structuredResponse = {structuredContent: {foo: 'bar'}};
      assert.strictEqual(
        processor.normalize(structuredResponse),
        structuredResponse,
      );
    });

    it('normalizes string response to structuredContent json', () => {
      const processor = new ToolResponseProcessor();
      const res = processor.normalize('hello') as {structuredContent: unknown};
      assert.strictEqual(res.structuredContent, 'hello');
    });

    it('normalizes object response to structuredContent json', () => {
      const processor = new ToolResponseProcessor();
      const obj = {x: 1};
      const res = processor.normalize(obj) as {structuredContent: unknown};
      assert.deepStrictEqual(res.structuredContent, obj);
    });
  });

  describe('Processor response pass-through', () => {
    it('returns small response unchanged', () => {
      const response = {ok: true};
      const processor = new ToolResponseProcessor();

      assert.strictEqual(processor.process(response), response);
    });

    it('returns large response unchanged without offloading', () => {
      const response = {structuredContent: {payload: 'x'.repeat(128)}};
      const processor = new ToolResponseProcessor();

      const result = processor.process(response) as Record<string, unknown>;

      assert.strictEqual(result, response);
      assert.ok('structuredContent' in result);
      assert.ok(!('detailId' in result));
      assert.ok(!('summary' in result));
    });
  });

  describe('ToolTelemetry DI', () => {
    it('delegates recordToolCall to injected budgetManager instead of global singleton', () => {
      const session = new SessionContext();
      const recorded: Array<{
        toolName: string;
        request: Record<string, unknown>;
        response: unknown;
      }> = [];
      const budgetManager: ToolCallBudgetRecorder = {
        recordToolCall: (toolName, request, response) => {
          recorded.push({toolName, request, response});
        },
      };

      const telemetry = new ToolTelemetry(session, budgetManager);
      telemetry.success('probe_tool', {foo: 'bar'}, {ok: true}, 12, 'trace_1');

      assert.strictEqual(recorded.length, 1);
      assert.deepStrictEqual(recorded[0], {
        toolName: 'probe_tool',
        request: {foo: 'bar'},
        response: {ok: true},
      });
    });
  });

  describe('ToolResultRecorder', () => {
    it('records tool results to JSONL when enabled', async () => {
      const outputDir = mkdtempSync(path.join(os.tmpdir(), 'tool-results-'));
      try {
        const recorder = new ToolResultRecorder(
          () => ({
            enabled: true,
            outputDir,
          }),
          () => new Date('2026-05-21T00:00:00.000Z'),
        );

        recorder.record({
          toolName: 'pipeline_fixture',
          traceId: 'tr_pipeline_recorder_001',
          success: true,
          startedAt: '2026-05-21T00:00:00.000Z',
          durationMs: 5,
          request: {value: 'ok'},
          response: {structuredContent: {value: 'ok'}},
        });

        const content = readFileSync(
          path.join(outputDir, '2026-05-21.jsonl'),
          'utf-8',
        )
          .trim()
          .split('\n');
        assert.strictEqual(content.length, 1);
        assert.deepStrictEqual(JSON.parse(content[0]!), {
          toolName: 'pipeline_fixture',
          traceId: 'tr_pipeline_recorder_001',
          success: true,
          startedAt: '2026-05-21T00:00:00.000Z',
          durationMs: 5,
          input: {value: 'ok'},
          request: {value: 'ok'},
          response: {structuredContent: {value: 'ok'}},
        });
      } finally {
        rmSync(outputDir, {force: true, recursive: true});
      }
    });
  });
});
