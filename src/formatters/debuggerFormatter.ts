/**
 * @license
 * Copyright 2026 Browser-CLI
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Debugger 领域响应格式化器（ADR-0010）
 */

import {
  buildToolEnvelope,
  type ToolEnvelope,
  type ToolEnvelopeInput,
} from './envelopeFormatter.js';

export function formatDebuggerEnvelope(input: ToolEnvelopeInput): ToolEnvelope {
  return buildToolEnvelope(input);
}
