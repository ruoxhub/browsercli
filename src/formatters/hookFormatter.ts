/**
 * @license
 * Copyright 2026 Browser-CLI
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Hook 领域响应格式化器（ADR-0010）：
 * 收拢视图整形（raw / summary / detail）、无记录诊断与统一信封输出。
 */

import {
  buildRequestBindings,
  filterHookStore,
  inferCandidateEnvNeeds,
  normalizeHookRecord,
  summarizeHookRecords,
  summarizeHookStore,
  toHookRecordArray,
  type HookStoreFilterParams,
} from '../modules/hook/HookRecordAnalyzer.js';

import {
  buildToolEnvelope,
  type ToolEnvelope,
  type ToolEnvelopeInput,
} from './envelopeFormatter.js';

export interface HookDiagnostic {
  hookId: string;
  type: string;
  issue: 'hook_installed_no_records';
  likelyCauses: string[];
  nextSteps: string[];
}

export type HookDataView = 'raw' | 'summary' | 'detail';

export function getHookViewLabel(view: string | undefined): string {
  if (view === 'summary') return '摘要';
  if (view === 'detail') return '详情';
  return '数据';
}

export function inferDiagnosticHookType(hookId: string): string {
  if (hookId.includes('fetch')) return 'fetch';
  if (hookId.includes('xhr')) return 'xhr';
  if (hookId.includes('crypto')) return 'crypto';
  if (hookId.includes('storage')) return 'storage';
  if (hookId.includes('cookie')) return 'cookie';
  return 'unknown';
}

export function buildHookDiagnostics(
  storeSnapshot: Record<string, unknown[]>,
): HookDiagnostic[] {
  return Object.entries(storeSnapshot)
    .filter(([, records]) => records.length === 0)
    .map(([hookId]) => ({
      hookId,
      type: inferDiagnosticHookType(hookId),
      issue: 'hook_installed_no_records' as const,
      likelyCauses: [
        '目标业务动作尚未触发',
        'Hook 注入晚于页面签名逻辑初始化',
        '当前选中的 Frame 与请求所在 Frame 不一致',
        '目标请求未经过该 Hook 类型',
      ],
      nextSteps: [
        '触发登录、下单、分页等目标业务动作后重新读取 get_hook_data',
        '在页面加载前安装 Hook',
        '用 list_frames / select_frame 确认 Hook 注入到正确 Frame',
        '升级到 break_on_xhr、get_paused_info、evaluate_on_callframe 调试链路',
      ],
    }));
}

export function buildHookDetailedView(
  storeSnapshot: Record<string, unknown[]>,
  maxRecords?: number,
) {
  const normalizedRecords = Object.entries(storeSnapshot).flatMap(
    ([currentHookId, records]) =>
      toHookRecordArray(records).map(record =>
        normalizeHookRecord({
          ...record,
          hookId: record.hookId ?? currentHookId,
        }),
      ),
  );

  const diagnostics = buildHookDiagnostics(storeSnapshot);

  return {
    view: 'detail' as const,
    totalHooks: Object.keys(storeSnapshot).length,
    totalRecords: normalizedRecords.length,
    normalizedRecords:
      typeof maxRecords === 'number' && maxRecords > 0
        ? normalizedRecords.slice(-Math.floor(maxRecords))
        : normalizedRecords,
    ...(diagnostics.length > 0 ? {diagnostics} : {}),
    summary: summarizeHookRecords(normalizedRecords, maxRecords ?? 20),
    candidateEnvNeeds: inferCandidateEnvNeeds(normalizedRecords),
    requestBindings: buildRequestBindings(normalizedRecords),
  };
}

export interface HookDataIntentPayload {
  storeSnapshot: Record<string, unknown[]>;
  filters: HookStoreFilterParams;
  view?: HookDataView;
  maxRecords?: number;
  hookId?: string;
}

export function formatHookDataEnvelope(
  payload: HookDataIntentPayload,
): ToolEnvelope {
  const {storeSnapshot, filters, view, maxRecords, hookId} = payload;
  let data: unknown;
  if (view === 'summary') {
    data = {
      view: 'summary' as const,
      ...summarizeHookStore(storeSnapshot, filters, maxRecords),
    };
  } else if (view === 'detail') {
    data = buildHookDetailedView(
      filterHookStore(storeSnapshot, filters, maxRecords),
      maxRecords,
    );
  } else {
    data = filterHookStore(storeSnapshot, filters, maxRecords);
  }

  const viewLabel = getHookViewLabel(view);
  const scopeLabel = hookId ? ` Hook ${hookId} 的` : '全部 Hook';
  return buildToolEnvelope({
    success: true,
    message: `已获取${scopeLabel}${viewLabel}`,
    tooltype: 'get_hook_data',
    data,
  });
}

export function formatHookEnvelope(input: ToolEnvelopeInput): ToolEnvelope {
  return buildToolEnvelope(input);
}
