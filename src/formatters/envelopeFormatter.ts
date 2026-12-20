/**
 * @license
 * Copyright 2026 Browser-CLI
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * 统一工具响应信封构造函数（ADR-0010）：
 * `{ success, message, tooltype, logFormat?, data? }`
 */
export interface ToolEnvelopeInput {
  tooltype: string;
  success: boolean;
  message: string;
  data?: unknown;
  logFormat?: string;
  result?: string;
}

export interface ToolEnvelope {
  success: boolean;
  message: string;
  tooltype: string;
  logFormat?: string;
  result?: string;
  data?: unknown;
}

export function buildToolEnvelope(input: ToolEnvelopeInput): ToolEnvelope {
  const envelope: ToolEnvelope = {
    success: input.success,
    message: input.message,
    tooltype: input.tooltype,
  };
  if (input.logFormat !== undefined) {
    envelope.logFormat = input.logFormat;
  }
  if (input.result !== undefined) {
    envelope.result = input.result;
  }
  if (input.data !== undefined) {
    envelope.data = input.data;
  }
  return envelope;
}
