/**
 * @license
 * Copyright 2026 Browser-CLI
 * SPDX-License-Identifier: Apache-2.0
 */

import assert from 'node:assert/strict';
import {describe, it} from 'node:test';

import {handleDialog} from '../../../../src/tools/dialog.js';
import {
  createFakeBrowserPage,
  createFakeResponse,
} from '../../helpers/fakeBrowserFixtures.js';

describe('handle_dialog tool', () => {
  it('clears stale dialog state when the browser already dismissed the dialog', async () => {
    let cleared = false;
    const dialog = {
      type: () => 'alert',
      accept: async () => {
        throw new Error(
          'dialog.accept: Protocol error (Page.handleJavaScriptDialog): No dialog is showing',
        );
      },
      dismiss: async () => undefined,
    };
    const mockPage = createFakeBrowserPage();
    const targetPage = {
      rawPage: mockPage,
      getDialog: () => dialog,
      clearDialog: () => {
        cleared = true;
      },
    };
    const fixture = createFakeResponse();

    await handleDialog.handler(
      {page: targetPage, params: {action: 'accept'}} as any,
      fixture.response as any,
      {} as never,
    );

    assert.equal(cleared, true);
    const content = fixture.content as {
      success: boolean;
      data?: {alreadyDismissed?: boolean; action?: string};
    };
    assert.equal(content.success, true);
    assert.equal(content.data?.alreadyDismissed, true);
    assert.equal(content.data?.action, 'accept');
  });
});
