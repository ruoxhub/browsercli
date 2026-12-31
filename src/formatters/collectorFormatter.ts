/**
 * @license
 * Copyright 2026 Browser-CLI
 * SPDX-License-Identifier: Apache-2.0
 */

import {buildToolEnvelope} from './envelopeFormatter.js';

export function formatCollectorEnvelope(intent: {
  tooltype: string;
  success: boolean;
  message: string;
  data?: unknown;
}) {
  return buildToolEnvelope(intent);
}
