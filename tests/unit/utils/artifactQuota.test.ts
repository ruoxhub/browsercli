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

import {enforceDirectoryQuota} from '../../../src/utils/artifactQuota.js';

function withTempDir(fn: (dir: string) => void): void {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'artifact-quota-test-'));
  try {
    fn(dir);
  } finally {
    fs.rmSync(dir, {recursive: true, force: true});
  }
}

function writeSizedFile(
  filePath: string,
  sizeBytes: number,
  mtimeMs: number,
): void {
  fs.writeFileSync(filePath, Buffer.alloc(sizeBytes, 0x61));
  const mtimeSec = mtimeMs / 1000;
  fs.utimesSync(filePath, mtimeSec, mtimeSec);
}

describe('enforceDirectoryQuota', () => {
  it('evicts oldest top-level regular files until total bytes are within quota', () => {
    withTempDir(dir => {
      writeSizedFile(path.join(dir, 'oldest.json'), 100, 1_000_000);
      writeSizedFile(path.join(dir, 'middle.json'), 100, 2_000_000);
      writeSizedFile(path.join(dir, 'newest.json'), 100, 3_000_000);

      enforceDirectoryQuota({
        directory: dir,
        maxSizeBytes: 200,
      });

      assert.equal(fs.existsSync(path.join(dir, 'oldest.json')), false);
      assert.equal(fs.existsSync(path.join(dir, 'middle.json')), true);
      assert.equal(fs.existsSync(path.join(dir, 'newest.json')), true);
    });
  });

  it('breaks identical mtime ties deterministically by filename ascending', () => {
    withTempDir(dir => {
      const sameTime = 5_000_000;
      writeSizedFile(path.join(dir, 'c.json'), 100, sameTime);
      writeSizedFile(path.join(dir, 'a.json'), 100, sameTime);
      writeSizedFile(path.join(dir, 'b.json'), 100, sameTime);

      enforceDirectoryQuota({
        directory: dir,
        maxSizeBytes: 150,
      });

      // 'a.json' and 'b.json' should be evicted first, leaving 'c.json' (100 <= 150)
      assert.equal(fs.existsSync(path.join(dir, 'a.json')), false);
      assert.equal(fs.existsSync(path.join(dir, 'b.json')), false);
      assert.equal(fs.existsSync(path.join(dir, 'c.json')), true);
    });
  });

  it('never recurses into or deletes subdirectories', () => {
    withTempDir(dir => {
      const subDir = path.join(dir, 'exported-scripts');
      fs.mkdirSync(subDir, {recursive: true});
      writeSizedFile(path.join(subDir, 'evidence.js'), 500, 500_000);
      writeSizedFile(path.join(dir, 'old.json'), 100, 1_000_000);
      writeSizedFile(path.join(dir, 'new.json'), 100, 2_000_000);

      enforceDirectoryQuota({
        directory: dir,
        maxSizeBytes: 120,
      });

      assert.equal(fs.existsSync(path.join(dir, 'old.json')), false);
      assert.equal(fs.existsSync(path.join(dir, 'new.json')), true);
      assert.equal(fs.existsSync(path.join(subDir, 'evidence.js')), true);
    });
  });

  it('skips symlinks via lstat and never touches external symlink targets', () => {
    withTempDir(dir => {
      withTempDir(externalDir => {
        const externalTarget = path.join(externalDir, 'secret-evidence.txt');
        writeSizedFile(externalTarget, 500, 100_000);
        const linkPath = path.join(dir, 'external-link.json');
        fs.symlinkSync(externalTarget, linkPath);

        writeSizedFile(path.join(dir, 'a_old.json'), 100, 1_000_000);
        writeSizedFile(path.join(dir, 'b_new.json'), 100, 2_000_000);

        enforceDirectoryQuota({
          directory: dir,
          maxSizeBytes: 100,
        });

        assert.equal(fs.existsSync(externalTarget), true);
        assert.equal(fs.lstatSync(linkPath).isSymbolicLink(), true);
        assert.equal(fs.existsSync(path.join(dir, 'a_old.json')), false);
        assert.equal(fs.existsSync(path.join(dir, 'b_new.json')), true);
      });
    });
  });

  it('protects specified files by basename or full path even if oldest or over quota', () => {
    withTempDir(dir => {
      const protectedByPath = path.join(dir, 'just-written.json');
      writeSizedFile(protectedByPath, 150, 1_000_000);
      writeSizedFile(path.join(dir, '2026-05-21.jsonl'), 150, 1_500_000);
      writeSizedFile(path.join(dir, 'evictable.json'), 100, 2_000_000);

      enforceDirectoryQuota({
        directory: dir,
        maxSizeBytes: 100,
        protectedFiles: [protectedByPath, '2026-05-21.jsonl'],
      });

      assert.equal(fs.existsSync(protectedByPath), true);
      assert.equal(fs.existsSync(path.join(dir, '2026-05-21.jsonl')), true);
      assert.equal(fs.existsSync(path.join(dir, 'evictable.json')), false);
    });
  });

  it('is a no-op when maxSizeBytes is 0', () => {
    withTempDir(dir => {
      writeSizedFile(path.join(dir, 'a.json'), 200, 1_000_000);
      writeSizedFile(path.join(dir, 'b.json'), 200, 2_000_000);

      enforceDirectoryQuota({
        directory: dir,
        maxSizeBytes: 0,
      });

      assert.equal(fs.existsSync(path.join(dir, 'a.json')), true);
      assert.equal(fs.existsSync(path.join(dir, 'b.json')), true);
    });
  });

  it('silently tolerates ENOENT, EACCES, and EPERM during lstat and unlink', () => {
    withTempDir(dir => {
      const f1 = path.join(dir, '01_enoent.json');
      const f2 = path.join(dir, '02_eacces.json');
      const f3 = path.join(dir, '03_evictable.json');
      const f4 = path.join(dir, '04_keep.json');
      writeSizedFile(f1, 100, 1_000_000);
      writeSizedFile(f2, 100, 2_000_000);
      writeSizedFile(f3, 100, 3_000_000);
      writeSizedFile(f4, 100, 4_000_000);

      const unlinked: string[] = [];
      enforceDirectoryQuota({
        directory: dir,
        maxSizeBytes: 200,
        fsOps: {
          readdirSync: target => [
            ...fs.readdirSync(target),
            'vanished_before_lstat.json',
          ],
          lstatSync: target => {
            if (String(target).endsWith('vanished_before_lstat.json')) {
              const err = new Error('ENOENT') as NodeJS.ErrnoException;
              err.code = 'ENOENT';
              throw err;
            }
            return fs.lstatSync(target);
          },
          unlinkSync: target => {
            const str = String(target);
            if (str.endsWith('01_enoent.json')) {
              const err = new Error('ENOENT') as NodeJS.ErrnoException;
              err.code = 'ENOENT';
              throw err;
            }
            if (str.endsWith('02_eacces.json')) {
              const err = new Error('EACCES') as NodeJS.ErrnoException;
              err.code = 'EACCES';
              throw err;
            }
            unlinked.push(path.basename(str));
            fs.unlinkSync(target);
          },
        },
      });

      // Total starts at 400. 01_enoent counts as already removed (-> 300),
      // 02_eacces is skipped (stays 300), 03_evictable is unlinked (-> 200 <= 200).
      assert.deepEqual(unlinked, ['03_evictable.json']);
      assert.equal(fs.existsSync(f3), false);
      assert.equal(fs.existsSync(f4), true);
    });
  });
});
