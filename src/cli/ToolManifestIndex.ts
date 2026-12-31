/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */
import type {ToolMeta} from '../types/tool-manifest.js';

import {getToolArgSpec, type CommandArgSpec} from './cliCommands.js';
import {resolveDeprecatedHint} from './deprecatedHints.js';
import {loadStaticToolsManifest} from './tools-manifest-loader.js';
export type ToolResolveResult =
  | {kind: 'deprecated'; toolName: string; replacement: string}
  | {kind: 'matched'; tool: ToolMeta}
  | {kind: 'not_found'; suggestions: string[]};
const names = (t: ToolMeta) => [
  t.name,
  t.name.replaceAll('_', '-'),
  ...(t.aliases ?? []),
  ...(t.aliases ?? []).map(a => a.replaceAll('_', '-')),
];
export class ToolManifestIndex {
  private readonly commandSpecs = new Map<string, CommandArgSpec>();
  constructor(private readonly tools: readonly ToolMeta[]) {
    for (const t of tools) {
      const spec = getToolArgSpec(t.name, t.argSpecs);
      for (const n of names(t)) this.commandSpecs.set(n, spec);
    }
  }
  static fromDepsOrStatic(tools?: readonly ToolMeta[]): ToolManifestIndex {
    return new ToolManifestIndex(
      tools ?? loadStaticToolsManifest()?.tools ?? [],
    );
  }
  list(): readonly ToolMeta[] {
    return this.tools;
  }
  getCommandArgSpec(name: string): CommandArgSpec | undefined {
    return (
      this.commandSpecs.get(name) ??
      this.commandSpecs.get(name.replaceAll('-', '_'))
    );
  }
  resolve(
    requestedName: string,
    _rawFlags: Record<string, unknown>,
  ): ToolResolveResult {
    const replacement = resolveDeprecatedHint(requestedName);
    if (replacement)
      return {kind: 'deprecated', toolName: requestedName, replacement};
    const normalized = requestedName.replaceAll('-', '_');
    const tool = this.tools.find(
      t => names(t).includes(requestedName) || names(t).includes(normalized),
    );
    if (tool) return {kind: 'matched', tool};
    const candidates = this.tools.filter(t => t.name.includes(normalized));
    return {
      kind: 'not_found',
      suggestions: candidates.slice(0, 5).map(t => t.name),
    };
  }
}
