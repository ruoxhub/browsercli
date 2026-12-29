/**
 * @license
 * Copyright 2026 Browser-CLI
 * SPDX-License-Identifier: Apache-2.0
 */

import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {describe, it} from 'node:test';

import {ArtifactStorage} from '../../../src/utils/ArtifactStorage.js';
import {ToolResponseProcessor} from '../../../src/worker/ToolResponse.js';

describe('ArtifactStorage & Reference over Value', () => {
  it('detects when content exceeds threshold', () => {
    const storage = new ArtifactStorage({thresholdBytes: 100});
    assert.strictEqual(storage.shouldOffload({small: 'data'}), false);

    const largeData = {big: 'a'.repeat(200)};
    assert.strictEqual(storage.shouldOffload(largeData), true);
  });

  it('saves large artifact to disk and creates reference metadata with preview', () => {
    const storage = new ArtifactStorage({
      thresholdBytes: 50,
      outputDir: 'artifacts/test-outputs',
    });

    const largeArray = Array.from({length: 100}, (_, i) => ({
      id: i,
      name: `item_${i}`,
      description: 'some long string content to inflate bytes',
    }));

    const ref = storage.createReference('test_tool', largeArray);

    assert.strictEqual(ref._referenceOverValue, true);
    assert.ok(typeof ref.artifactPath === 'string');
    assert.ok(fs.existsSync(ref.artifactPath));
    assert.ok(ref.totalBytes > 50);
    assert.strictEqual(ref.totalItems, 100);
    assert.ok(Array.isArray(ref.preview));
    assert.strictEqual(ref.preview.length, 3);

    // Read file and verify full content is preserved
    const savedContent = JSON.parse(fs.readFileSync(ref.artifactPath, 'utf8'));
    assert.strictEqual(savedContent.length, 100);

    // Clean up test file
    fs.unlinkSync(ref.artifactPath);
  });

  it('ToolResponseProcessor offloads huge structuredContent when threshold exceeded', () => {
    const processor = new ToolResponseProcessor({
      autoOffload: true,
      thresholdBytes: 100,
      outputDir: 'artifacts/test-outputs',
    });

    const smallResult = {success: true, data: 'short'};
    const processedSmall = processor.process({structuredContent: smallResult});
    assert.deepStrictEqual(processedSmall, {structuredContent: smallResult});

    const hugeResult = {
      success: true,
      data: Array.from({length: 50}, (_, i) => `item_${i}_${'x'.repeat(20)}`),
    };
    const processedHuge: any = processor.process({
      structuredContent: hugeResult,
      toolName: 'dump_data',
    });

    assert.ok(processedHuge.structuredContent);
    assert.strictEqual(
      processedHuge.structuredContent._referenceOverValue,
      true,
    );
    assert.ok(fs.existsSync(processedHuge.structuredContent.artifactPath));

    // Clean up
    fs.unlinkSync(processedHuge.structuredContent.artifactPath);
  });

  it('enforces LRU maxSizeBytes on saveArtifact while protecting newly written file, subdirs, and symlink targets', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'artifact-lru-'));
    const externalDir = fs.mkdtempSync(
      path.join(os.tmpdir(), 'artifact-lru-ext-'),
    );
    try {
      const oldFile = path.join(dir, 'old_artifact.json');
      const midFile = path.join(dir, 'mid_artifact.json');
      fs.writeFileSync(oldFile, 'x'.repeat(200), 'utf8');
      fs.utimesSync(oldFile, 1_000, 1_000);
      fs.writeFileSync(midFile, 'y'.repeat(200), 'utf8');
      fs.utimesSync(midFile, 2_000, 2_000);

      const subDir = path.join(dir, 'scripts');
      fs.mkdirSync(subDir, {recursive: true});
      const subFile = path.join(subDir, 'exported.js');
      fs.writeFileSync(subFile, 'z'.repeat(500), 'utf8');
      fs.utimesSync(subFile, 500, 500);

      const extTarget = path.join(externalDir, 'keep.txt');
      fs.writeFileSync(extTarget, 'w'.repeat(500), 'utf8');
      fs.utimesSync(extTarget, 500, 500);
      fs.symlinkSync(extTarget, path.join(dir, 'link.json'));

      const storage = new ArtifactStorage({
        outputDir: dir,
        maxSizeBytes: 300,
      });

      const saved = storage.saveArtifact('dump', 'n'.repeat(180));

      // Newly written file (180B) is protected; old_artifact (200B) & mid_artifact (200B) evicted so total <= 300B
      assert.strictEqual(fs.existsSync(saved.filePath), true);
      assert.strictEqual(fs.existsSync(oldFile), false);
      assert.strictEqual(fs.existsSync(midFile), false);
      // Subdirectory and external symlink target untouched
      assert.strictEqual(fs.existsSync(subFile), true);
      assert.strictEqual(fs.existsSync(extTarget), true);
    } finally {
      fs.rmSync(dir, {recursive: true, force: true});
      fs.rmSync(externalDir, {recursive: true, force: true});
    }
  });

  it('disables LRU eviction when maxSizeBytes is 0 and respects dynamic maxSizeBytes getter', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'artifact-lru-dyn-'));
    try {
      const oldFile = path.join(dir, 'old.json');
      fs.writeFileSync(oldFile, 'a'.repeat(300), 'utf8');
      fs.utimesSync(oldFile, 1_000, 1_000);

      let quota = 0;
      const processor = new ToolResponseProcessor({
        autoOffload: true,
        thresholdBytes: 10,
        outputDir: dir,
        maxSizeBytes: () => quota,
      });

      // With quota = 0 (disabled), old.json stays intact
      const first = processor.process(
        {structuredContent: 'b'.repeat(100)},
        'tool_a',
      ) as {structuredContent: {artifactPath: string}};
      assert.strictEqual(fs.existsSync(oldFile), true);
      assert.strictEqual(
        fs.existsSync(first.structuredContent.artifactPath),
        true,
      );

      // Hot-reload quota down to 150 bytes -> next offload evicts old.json and first artifact
      quota = 150;
      const second = processor.process(
        {structuredContent: 'c'.repeat(100)},
        'tool_b',
      ) as {structuredContent: {artifactPath: string}};
      assert.strictEqual(fs.existsSync(oldFile), false);
      assert.strictEqual(
        fs.existsSync(first.structuredContent.artifactPath),
        false,
      );
      assert.strictEqual(
        fs.existsSync(second.structuredContent.artifactPath),
        true,
      );
    } finally {
      fs.rmSync(dir, {recursive: true, force: true});
    }
  });
});
