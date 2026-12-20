/**
 * @license
 * Copyright 2026 Browser-CLI
 * SPDX-License-Identifier: Apache-2.0
 */

import {BrowserManager} from '../../src/modules/browser/index.js';

async function testBrowserManager() {
  console.log('=== Testing BrowserManager ===\n');
  const manager = new BrowserManager({headless: true, isolated: true});
  console.log('✓ Created BrowserManager instance:', Boolean(manager));
  const browser = await manager.ensureBrowser();
  console.log('✓ Browser connected:', browser.isConnected());
  await manager.close();
  console.log('✓ Browser closed');
}

void testBrowserManager();
