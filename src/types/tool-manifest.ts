/**
 * @license
 * Copyright 2026 Browser-CLI
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * 共享工具清单类型（L0 零依赖）。
 *
 * 守护进程（ToolManifest / zod-introspect / ToolExecutor）与远程 CLI 共同引用此模块，
 * 避免 CLI 侧维护漂移的类型镜像。本文件只能包含纯类型声明，不得 import 任何模块。
 */

export type ToolProfile = 'workflow' | 'full';

export type ToolArgType =
  | 'string'
  | 'number'
  | 'boolean'
  | 'string[]'
  | 'object'
  // 'json'：任意 JSON 值（对象或数组），CLI 以 JSON 字符串传入；
  // 校验层负责 JSON.parse。用于 array<object> 等复杂参数（如 variants）。
  | 'json';

export interface NumberRange {
  int?: boolean;
  min?: {value: number; inclusive: boolean};
  max?: {value: number; inclusive: boolean};
}

export interface ToolArgSpec {
  type: ToolArgType;
  required: boolean;
  defaultValue?: unknown;
  enum?: string[];
  /** zod number 约束（.int()/.min()/.max()），由校验层强制执行 */
  range?: NumberRange;
  description: string;
}

export type ToolArgSpecMap = Record<string, ToolArgSpec>;

export interface ToolRuntimeRequirements {
  browser?: 'connected';
  page?: 'selected';
  frame?: 'selected';
  debugger?: 'available' | 'paused' | 'running';
  nativeTools?: string[];
  recovery?: boolean;
}

export interface ToolPrerequisite {
  condition: 'requiresPage' | 'requiresDebugger' | 'requiresHookStore' | string;
  fix: string;
}

export interface ToolDependency {
  from: string;
  to: string;
  relation: 'requires' | 'precedes' | 'suggests' | 'uses' | 'extends';
  weight?: number;
}

export interface WorkflowRule {
  patterns: readonly RegExp[];
  priority: number;
  tools: readonly string[];
  hint: string;
}

export interface ToolEntry {
  /**
   * Path relative to src/tools/, using the emitted .js extension.
   */
  modulePath: string;
  /**
   * Named export containing the ToolDefinition.
   */
  handlerName: string;
  profile?: ToolProfile;
  requirements?: ToolRuntimeRequirements;
}

export interface DomainManifest {
  name: string;
  description: string;
  version?: 1;
  profile?: ToolProfile;
  dependencies?: string[];
  prerequisites?: Record<string, ToolPrerequisite[]>;
  toolDependencies?: ToolDependency[];
  sceneKeywords?: Record<string, string[]>;
  workflowRule?: WorkflowRule;
  tools: ToolEntry[];
}

/**
 * 工具注册条目 — 仅声明模块路径与导出名，其余从 defineTool 自动提取
 */
export interface ToolRegistryEntry {
  modulePath: string;
  handlerName: string;
  domain: string;
  profile: ToolProfile;
  dependencies?: string[];
  prerequisites?: ToolPrerequisite[];
  toolDependencies?: ToolDependency[];
  sceneKeywords?: string[];
  workflowRule?: WorkflowRule;
  requirements?: ToolRuntimeRequirements;
}

/**
 * 完整工具元信息 — CLI 与守护进程共享
 */
export interface ToolMeta {
  name: string;
  aliases?: string[];
  description: string;
  /** 简化类型映射 (key → 'string'|'number'|'boolean'|'string[]') */
  schema: Record<string, string>;
  /** 丰富的参数规格（含 required / enum / defaultValue / description） */
  argSpecs: ToolArgSpecMap;
  modulePath: string;
  handlerName: string;
  domain: string;
  profile: ToolProfile;
  dependencies?: string[];
  prerequisites?: ToolPrerequisite[];
  toolDependencies?: ToolDependency[];
  sceneKeywords?: string[];
  workflowRule?: WorkflowRule;
  requirements?: ToolRuntimeRequirements;
}
