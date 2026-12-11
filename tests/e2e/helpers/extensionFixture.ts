/**
 * @license
 * Copyright 2026 Browser-CLI
 * SPDX-License-Identifier: Apache-2.0
 */

import fs from 'node:fs';
import path from 'node:path';

export interface TestExtensionOptions {
  name?: string;
  version?: string;
  withPopup?: boolean;
}

export function createTestExtensionDir(
  parentDir: string,
  opts?: TestExtensionOptions,
): string {
  const extDir = path.join(parentDir, 'test-extension');
  fs.mkdirSync(extDir, {recursive: true});

  const manifest: Record<string, unknown> = {
    manifest_version: 3,
    name: opts?.name ?? 'E2E Test Extension',
    version: opts?.version ?? '1.0.0',
    description: 'Minimal MV3 extension for E2E tests',
    background: {
      service_worker: 'bg.js',
    },
    action: {
      default_title: 'E2E Test Action',
      ...(opts?.withPopup ? {default_popup: 'popup.html'} : {}),
    },
  };

  fs.writeFileSync(
    path.join(extDir, 'manifest.json'),
    JSON.stringify(manifest, null, 2),
    'utf-8',
  );
  fs.writeFileSync(
    path.join(extDir, 'bg.js'),
    'globalThis.__e2eExtensionLoaded = true;\n',
    'utf-8',
  );

  if (opts?.withPopup) {
    fs.writeFileSync(
      path.join(extDir, 'popup.html'),
      '<!doctype html><html><body><p>E2E Popup</p></body></html>\n',
      'utf-8',
    );
  }

  return extDir;
}
