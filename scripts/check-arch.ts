/**
 * @license
 * Copyright 2026 Browser-CLI
 * SPDX-License-Identifier: Apache-2.0
 */

import {execFileSync} from 'node:child_process';
import {existsSync, readdirSync, readFileSync} from 'node:fs';
import path from 'node:path';

import ts from 'typescript';

// Layer definitions matching §3 of 2026-09-04-architecture-master-spec.md
const Layer = {
  L0: 0,
  L1: 1,
  L2: 2,
  L3: 3,
} as const;

type Layer = (typeof Layer)[keyof typeof Layer];

function getLayer(filePath: string): Layer {
  const norm = filePath.replace(/\\/g, '/');
  if (
    norm.startsWith('src/utils/') ||
    norm.startsWith('src/config/') ||
    norm === 'src/config.ts' ||
    norm.startsWith('src/types/') ||
    norm.startsWith('src/third_party/')
  ) {
    return Layer.L0;
  }
  if (
    norm.startsWith('src/modules/') ||
    norm.startsWith('src/services/') ||
    norm.startsWith('src/formatters/') ||
    norm.startsWith('src/diagnostics/')
  ) {
    return Layer.L1;
  }
  if (
    norm.startsWith('src/worker/') ||
    norm.startsWith('src/reverse/') ||
    norm.startsWith('src/runtime/') ||
    norm === 'src/runtime.ts' ||
    norm === 'src/index.ts'
  ) {
    return Layer.L2;
  }
  if (
    norm.startsWith('src/tools/') ||
    norm.startsWith('src/ipc/') ||
    norm.startsWith('src/cli/')
  ) {
    return Layer.L3;
  }
  return Layer.L1;
}

function getAllSourceFiles(dir: string): string[] {
  const results: string[] = [];
  const entries = readdirSync(dir, {withFileTypes: true});
  for (const entry of entries) {
    const full = path.join(dir, entry.name);
    const rel = full.replace(/\\/g, '/');
    if (entry.isDirectory()) {
      results.push(...getAllSourceFiles(full));
    } else if (entry.name.endsWith('.ts') && !entry.name.endsWith('.d.ts')) {
      results.push(rel);
    }
  }
  return results;
}

interface ImportEdge {
  from: string;
  to: string;
  isTypeOnly: boolean;
  line: number;
}

function resolveRelativeTs(filePath: string, specifier: string): string {
  const fileDir = path.dirname(filePath);
  let resolved = path
    .normalize(path.join(fileDir, specifier))
    .replace(/\\/g, '/');
  if (resolved.endsWith('.js')) {
    resolved = resolved.slice(0, -3) + '.ts';
  } else if (!resolved.endsWith('.ts')) {
    resolved = resolved + '.ts';
  }
  if (!existsSync(resolved)) {
    const indexCandidate = resolved.replace(/\.ts$/, '/index.ts');
    if (existsSync(indexCandidate)) return indexCandidate;
  }
  return resolved;
}

function parseImports(filePath: string): ImportEdge[] {
  const content = readFileSync(filePath, 'utf8');
  const sf = ts.createSourceFile(
    filePath,
    content,
    ts.ScriptTarget.Latest,
    false,
    ts.ScriptKind.TS,
  );
  const edges: ImportEdge[] = [];

  for (const stmt of sf.statements) {
    let specifier: string | undefined;
    let isTypeOnly = false;

    if (
      ts.isImportDeclaration(stmt) &&
      ts.isStringLiteral(stmt.moduleSpecifier)
    ) {
      specifier = stmt.moduleSpecifier.text;
      const clause = stmt.importClause;
      if (clause?.isTypeOnly) {
        isTypeOnly = true;
      } else if (
        clause &&
        !clause.name &&
        clause.namedBindings &&
        ts.isNamedImports(clause.namedBindings) &&
        clause.namedBindings.elements.length > 0 &&
        clause.namedBindings.elements.every(el => el.isTypeOnly)
      ) {
        isTypeOnly = true;
      }
    } else if (
      ts.isExportDeclaration(stmt) &&
      stmt.moduleSpecifier &&
      ts.isStringLiteral(stmt.moduleSpecifier)
    ) {
      specifier = stmt.moduleSpecifier.text;
      if (stmt.isTypeOnly) {
        isTypeOnly = true;
      } else if (
        stmt.exportClause &&
        ts.isNamedExports(stmt.exportClause) &&
        stmt.exportClause.elements.length > 0 &&
        stmt.exportClause.elements.every(el => el.isTypeOnly)
      ) {
        isTypeOnly = true;
      }
    }

    if (!specifier || !specifier.startsWith('.')) continue;

    const line = sf.getLineAndCharacterOfPosition(stmt.getStart(sf)).line + 1;
    edges.push({
      from: filePath,
      to: resolveRelativeTs(filePath, specifier),
      isTypeOnly,
      line,
    });
  }

  return edges;
}

// Tarjan's strongly connected components algorithm
function findSCCs(edges: ImportEdge[]): string[][] {
  const adj = new Map<string, string[]>();
  for (const edge of edges) {
    if (edge.isTypeOnly) continue; // value edges only
    if (!adj.has(edge.from)) adj.set(edge.from, []);
    adj.get(edge.from)!.push(edge.to);
  }

  const indexMap = new Map<string, number>();
  const lowlinkMap = new Map<string, number>();
  const onStack = new Set<string>();
  const stack: string[] = [];
  let currentIndex = 0;
  const sccs: string[][] = [];

  function strongConnect(node: string) {
    indexMap.set(node, currentIndex);
    lowlinkMap.set(node, currentIndex);
    currentIndex++;
    stack.push(node);
    onStack.add(node);

    const neighbors = adj.get(node) || [];
    for (const neighbor of neighbors) {
      if (!indexMap.has(neighbor)) {
        strongConnect(neighbor);
        lowlinkMap.set(
          node,
          Math.min(lowlinkMap.get(node)!, lowlinkMap.get(neighbor)!),
        );
      } else if (onStack.has(neighbor)) {
        lowlinkMap.set(
          node,
          Math.min(lowlinkMap.get(node)!, indexMap.get(neighbor)!),
        );
      }
    }

    if (lowlinkMap.get(node) === indexMap.get(node)) {
      const scc: string[] = [];
      let w: string;
      do {
        w = stack.pop()!;
        onStack.delete(w);
        scc.push(w);
      } while (w !== node);
      if (scc.length > 1) {
        sccs.push(scc);
      }
    }
  }

  for (const node of adj.keys()) {
    if (!indexMap.has(node)) {
      strongConnect(node);
    }
  }

  return sccs;
}

function main() {
  const ignoredSources = execFileSync(
    'git',
    [
      'ls-files',
      '--others',
      '--ignored',
      '--exclude-standard',
      '-z',
      '--',
      'src/*.ts',
      'tests/*.ts',
      'scripts/*.ts',
    ],
    {encoding: 'utf8'},
  )
    .split('\0')
    .filter(Boolean);
  if (ignoredSources.length) {
    console.error(
      'Git ignores TypeScript files needed by clean checkouts:',
      ignoredSources,
    );
    process.exit(1);
  }

  console.log('--- Checking Architecture Layering & Cycles (Phase 1) ---');
  const files = getAllSourceFiles('src');
  console.log(`Scanned ${files.length} source files`);

  const allEdges: ImportEdge[] = [];
  for (const file of files) {
    allEdges.push(...parseImports(file));
  }
  console.log(`Parsed ${allEdges.length} relative import edges`);

  // 1. Check Layer Violations (Rule D1: Downward Only for L0 and L1)
  const l0Violations: ImportEdge[] = [];
  const l1Violations: ImportEdge[] = [];

  for (const edge of allEdges) {
    const sourceLayer = getLayer(edge.from);
    const targetLayer = getLayer(edge.to);

    // Rule D1 for Level 0: L0 cannot import from L1, L2, L3
    if (sourceLayer === Layer.L0 && targetLayer > Layer.L0) {
      l0Violations.push(edge);
    }

    // Rule D1 for Level 1: L1 cannot import from L2, L3
    if (sourceLayer === Layer.L1 && targetLayer > Layer.L1) {
      l1Violations.push(edge);
    }
  }

  let hasError = false;

  console.log('\n[Rule D1: Level 0 Layering Purity]');
  if (l0Violations.length === 0) {
    console.log(
      '  PASS: 0 violations (Level 0 does not import from Level 1, 2, or 3)',
    );
  } else {
    hasError = true;
    console.error(`  FAIL: ${l0Violations.length} violations found:`);
    for (const v of l0Violations) {
      console.error(
        `    ${v.from}:${v.line} -> ${v.to} [${v.isTypeOnly ? 'type' : 'VALUE'}]`,
      );
    }
  }

  console.log('\n[Rule D1: Level 1 Layering Purity]');
  if (l1Violations.length === 0) {
    console.log(
      '  PASS: 0 violations (Level 1 does not import from Level 2 or 3)',
    );
  } else {
    hasError = true;
    console.error(`  FAIL: ${l1Violations.length} violations found:`);
    for (const v of l1Violations) {
      console.error(
        `    ${v.from}:${v.line} -> ${v.to} [${v.isTypeOnly ? 'type' : 'VALUE'}]`,
      );
    }
  }

  // 1b. Check Rule D2 (ADR-0008): runtime layers must NOT bypass SessionContext
  // via retired global singletons. Scan tools, worker, and domain modules so a
  // newly introduced backdoor cannot hide outside the original tool-only scope.
  const RETIRED_SINGLETON_PATTERNS: ReadonlyArray<{
    name: string;
    regex: RegExp;
  }> = [
    {name: 'src/runtime.ts', regex: /from\s+['"][^'"]*\/runtime\.js['"]/},
    {name: 'globalPageSnapshotManager', regex: /\bglobalPageSnapshotManager\b/},
    {name: 'globalPageHealthTracker', regex: /\bglobalPageHealthTracker\b/},
    {
      name: 'BrowserManager.getInstance',
      regex: /\bBrowserManager\.getInstance\b/,
    },
  ];
  // Legacy ADR-0008 debt ratchet: remove entries as each migration finishes; new bypasses fail immediately.
  const LEGACY_SINGLETON_ALLOWLIST = new Set<string>();

  const singletonViolations: Array<{file: string; symbol: string}> = [];
  const hitSingletonAllowlist = new Set<string>();
  for (const file of files) {
    const norm = file.replace(/\\/g, '/');
    if (!norm.startsWith('src/')) continue;
    const content = readFileSync(file, 'utf8');
    for (const pat of RETIRED_SINGLETON_PATTERNS) {
      if (!pat.regex.test(content)) continue;
      const key = `${norm}::${pat.name}`;
      if (LEGACY_SINGLETON_ALLOWLIST.has(key)) {
        hitSingletonAllowlist.add(key);
      } else {
        singletonViolations.push({file: norm, symbol: pat.name});
      }
    }
  }
  const activitySingletonRegex = /\bworkerActivityCoordinator\b/;
  for (const file of files) {
    const norm = file.replace(/\\/g, '/');
    if (!norm.startsWith('src/')) continue;
    const content = readFileSync(file, 'utf8');
    if (activitySingletonRegex.test(content)) {
      singletonViolations.push({
        file: norm,
        symbol: 'workerActivityCoordinator',
      });
    }
  }
  const staleSingletonAllowlist = [...LEGACY_SINGLETON_ALLOWLIST].filter(
    k => !hitSingletonAllowlist.has(k),
  );

  console.log(
    '\n[Rule D2: No Retired Global Singletons in runtime layers (ADR-0008)]',
  );
  if (
    singletonViolations.length === 0 &&
    staleSingletonAllowlist.length === 0
  ) {
    console.log(
      `  PASS: 0 new violations (${hitSingletonAllowlist.size} tracked legacy entries remaining)`,
    );
  } else {
    hasError = true;
    for (const v of singletonViolations) {
      console.error(
        `  FAIL: ${v.file} references retired singleton ${v.symbol}`,
      );
    }
    for (const stale of staleSingletonAllowlist) {
      console.error(
        `  FAIL: stale LEGACY_SINGLETON_ALLOWLIST entry (remove to tighten ratchet): ${stale}`,
      );
    }
  }

  // 1c. Check Rule D3: one-way cli -> ipc (src/ipc/ must not import src/cli/)
  const LEGACY_IPC_TO_CLI_ALLOWLIST = new Set<string>([]);
  const ipcToCliViolations: ImportEdge[] = [];
  const hitIpcAllowlist = new Set<string>();
  for (const edge of allEdges) {
    const fromNorm = edge.from.replace(/\\/g, '/');
    const toNorm = edge.to.replace(/\\/g, '/');
    if (fromNorm.startsWith('src/ipc/') && toNorm.startsWith('src/cli/')) {
      const key = `${fromNorm} -> ${toNorm}`;
      if (LEGACY_IPC_TO_CLI_ALLOWLIST.has(key)) {
        hitIpcAllowlist.add(key);
      } else {
        ipcToCliViolations.push(edge);
      }
    }
  }
  const staleIpcAllowlist = [...LEGACY_IPC_TO_CLI_ALLOWLIST].filter(
    k => !hitIpcAllowlist.has(k),
  );

  console.log('\n[Rule D3: One-Way CLI -> IPC Direction]');
  if (ipcToCliViolations.length === 0 && staleIpcAllowlist.length === 0) {
    console.log(
      `  PASS: 0 new violations (${hitIpcAllowlist.size} tracked legacy entry remaining)`,
    );
  } else {
    hasError = true;
    for (const v of ipcToCliViolations) {
      console.error(
        `  FAIL: ${v.from}:${v.line} -> ${v.to} (src/ipc/ must not import src/cli/)`,
      );
    }
    for (const stale of staleIpcAllowlist) {
      console.error(
        `  FAIL: stale LEGACY_IPC_TO_CLI_ALLOWLIST entry (remove to tighten ratchet): ${stale}`,
      );
    }
  }

  // 1d. Check Rule D4: no cross-tool imports between domain tool files under src/tools/*.ts
  const TOOL_INFRA_FILES = new Set<string>([
    'src/tools/index.ts',
    'src/tools/generated-tools-index.ts',
    'src/tools/ToolManifest.ts',
    'src/tools/ToolDefinition.ts',
    'src/tools/categories.ts',
    'src/tools/manifest.ts',
    'src/tools/tool-arg-validator.ts',
    'src/tools/zod-introspect.ts',
  ]);
  const isDomainToolFile = (norm: string): boolean =>
    norm.startsWith('src/tools/') &&
    norm.split('/').length === 3 &&
    !TOOL_INFRA_FILES.has(norm);

  const LEGACY_CROSS_TOOL_ALLOWLIST = new Set<string>([]);
  const crossToolViolations: ImportEdge[] = [];
  const hitCrossToolAllowlist = new Set<string>();
  for (const edge of allEdges) {
    const fromNorm = edge.from.replace(/\\/g, '/');
    const toNorm = edge.to.replace(/\\/g, '/');
    if (
      fromNorm !== toNorm &&
      isDomainToolFile(fromNorm) &&
      isDomainToolFile(toNorm)
    ) {
      const key = `${fromNorm} -> ${toNorm}`;
      if (LEGACY_CROSS_TOOL_ALLOWLIST.has(key)) {
        hitCrossToolAllowlist.add(key);
      } else {
        crossToolViolations.push(edge);
      }
    }
  }
  const staleCrossToolAllowlist = [...LEGACY_CROSS_TOOL_ALLOWLIST].filter(
    k => !hitCrossToolAllowlist.has(k),
  );

  console.log('\n[Rule D4: No Cross-Tool Imports Between Domain Tool Files]');
  if (
    crossToolViolations.length === 0 &&
    staleCrossToolAllowlist.length === 0
  ) {
    console.log(
      `  PASS: 0 new violations (${hitCrossToolAllowlist.size} tracked legacy entries remaining)`,
    );
  } else {
    hasError = true;
    for (const v of crossToolViolations) {
      console.error(
        `  FAIL: ${v.from}:${v.line} -> ${v.to} (move shared logic into src/modules/ or src/tools/shared/)`,
      );
    }
    for (const stale of staleCrossToolAllowlist) {
      console.error(
        `  FAIL: stale LEGACY_CROSS_TOOL_ALLOWLIST entry (remove to tighten ratchet): ${stale}`,
      );
    }
  }

  // 1e. Check Rule D5: no src/modules/ -> src/formatters/ reverse dependency
  const LEGACY_MODULES_TO_FORMATTERS_ALLOWLIST = new Set<string>();
  const modToFmtViolations: ImportEdge[] = [];
  const hitModToFmtAllowlist = new Set<string>();
  for (const edge of allEdges) {
    const fromNorm = edge.from.replace(/\\/g, '/');
    const toNorm = edge.to.replace(/\\/g, '/');
    if (
      fromNorm.startsWith('src/modules/') &&
      toNorm.startsWith('src/formatters/')
    ) {
      const key = `${fromNorm} -> ${toNorm}`;
      if (LEGACY_MODULES_TO_FORMATTERS_ALLOWLIST.has(key)) {
        hitModToFmtAllowlist.add(key);
      } else {
        modToFmtViolations.push(edge);
      }
    }
  }
  const staleModToFmtAllowlist = [
    ...LEGACY_MODULES_TO_FORMATTERS_ALLOWLIST,
  ].filter(k => !hitModToFmtAllowlist.has(k));

  console.log(
    '\n[Rule D5: No src/modules/ -> src/formatters/ Reverse Imports]',
  );
  if (modToFmtViolations.length === 0 && staleModToFmtAllowlist.length === 0) {
    console.log(
      `  PASS: 0 new violations (${hitModToFmtAllowlist.size} tracked legacy entry remaining)`,
    );
  } else {
    hasError = true;
    for (const v of modToFmtViolations) {
      console.error(
        `  FAIL: ${v.from}:${v.line} -> ${v.to} (modules must return data; formatters render it)`,
      );
    }
    for (const stale of staleModToFmtAllowlist) {
      console.error(
        `  FAIL: stale LEGACY_MODULES_TO_FORMATTERS_ALLOWLIST entry: ${stale}`,
      );
    }
  }

  // 1f. Check Rule D6: no direct setStructuredContent in migrated core tool files (ADR-0010)
  const DECLARATIVE_CORE_TOOLS = [
    'src/tools/debugger.ts',
    'src/tools/hook.ts',
    'src/tools/network.ts',
    'src/tools/console.ts',
    'src/tools/wasm.ts',
    'src/tools/navigation.ts',
    'src/tools/script.ts',
    'src/tools/screencast.ts',
  ];
  const directStructuredViolations: string[] = [];
  for (const relPath of DECLARATIVE_CORE_TOOLS) {
    const absPath = path.join(process.cwd(), relPath);
    if (!existsSync(absPath)) continue;
    const content = readFileSync(absPath, 'utf-8');
    const lines = content.split('\n');
    lines.forEach((line, idx) => {
      if (/\bsetStructuredContent\s*\(/.test(line)) {
        directStructuredViolations.push(`${relPath}:${idx + 1}`);
      }
    });
  }

  console.log('\n[Rule D6: DeclarativeResponse Only in Core 7 Tool Files]');
  if (directStructuredViolations.length === 0) {
    console.log(
      `  PASS: 0 direct setStructuredContent calls across ${DECLARATIVE_CORE_TOOLS.length} core tool files`,
    );
  } else {
    hasError = true;
    for (const v of directStructuredViolations) {
      console.error(
        `  FAIL: ${v} (use response.emit(...) instead of setStructuredContent)`,
      );
    }
  }

  // 1g. Check Rule D7: CLI must not runtime-import daemon-side tools/worker
  const cliDaemonViolations: ImportEdge[] = [];
  for (const edge of allEdges) {
    if (edge.isTypeOnly) continue;
    const fromNorm = edge.from.replace(/\\/g, '/');
    const toNorm = edge.to.replace(/\\/g, '/');
    if (
      fromNorm.startsWith('src/cli/') &&
      (toNorm.startsWith('src/tools/') || toNorm.startsWith('src/worker/'))
    ) {
      cliDaemonViolations.push(edge);
    }
  }

  console.log('\n[Rule D7: No CLI Runtime Imports of Daemon Tools/Worker]');
  if (cliDaemonViolations.length === 0) {
    console.log('  PASS: 0 violations');
  } else {
    hasError = true;
    for (const v of cliDaemonViolations) {
      console.error(
        `  FAIL: ${v.from}:${v.line} -> ${v.to} (CLI may only type-import shared contracts)`,
      );
    }
  }

  // 1h. Check Rule D8: ToolMeta / ToolArgSpec must be declared only in shared contract
  const SHARED_CONTRACT_PATH = 'src/types/tool-manifest.ts';
  const duplicateContractViolations: string[] = [];
  for (const relPath of files) {
    const norm = relPath.replace(/\\/g, '/');
    if (norm === SHARED_CONTRACT_PATH) continue;
    const content = readFileSync(path.join(process.cwd(), relPath), 'utf-8');
    const lines = content.split('\n');
    lines.forEach((line, idx) => {
      if (/\b(?:interface|type)\s+(ToolMeta|ToolArgSpec)\b/.test(line)) {
        duplicateContractViolations.push(`${norm}:${idx + 1}`);
      }
    });
  }

  console.log('\n[Rule D8: Single Source for ToolMeta/ToolArgSpec]');
  if (duplicateContractViolations.length === 0) {
    console.log(
      `  PASS: 0 duplicate declarations outside ${SHARED_CONTRACT_PATH}`,
    );
  } else {
    hasError = true;
    for (const v of duplicateContractViolations) {
      console.error(
        `  FAIL: ${v} (import from ${SHARED_CONTRACT_PATH} instead of redeclaring)`,
      );
    }
  }

  // 1i. Check Rule D9: src/config/ must remain framework-free (no yargs / YargsOptions imports)
  const configYargsViolations: string[] = [];
  for (const relPath of files) {
    const norm = relPath.replace(/\\/g, '/');
    if (!norm.startsWith('src/config/')) continue;
    const content = readFileSync(path.join(process.cwd(), relPath), 'utf-8');
    const sf = ts.createSourceFile(
      relPath,
      content,
      ts.ScriptTarget.Latest,
      false,
      ts.ScriptKind.TS,
    );
    for (const stmt of sf.statements) {
      if (
        !ts.isImportDeclaration(stmt) ||
        !ts.isStringLiteral(stmt.moduleSpecifier)
      ) {
        continue;
      }
      const spec = stmt.moduleSpecifier.text;
      const line = sf.getLineAndCharacterOfPosition(stmt.getStart(sf)).line + 1;
      if (spec === 'yargs' || spec.startsWith('yargs/')) {
        configYargsViolations.push(`${norm}:${line} imports "${spec}"`);
        continue;
      }
      if (spec.endsWith('/third_party/index.js')) {
        const clause = stmt.importClause;
        const bindings = clause?.namedBindings;
        if (bindings && ts.isNamedImports(bindings)) {
          for (const el of bindings.elements) {
            const imported = el.propertyName?.text ?? el.name.text;
            if (imported === 'yargs' || imported === 'YargsOptions') {
              configYargsViolations.push(
                `${norm}:${line} imports "${imported}" from "${spec}"`,
              );
            }
          }
        }
      }
    }
  }

  console.log('\n[Rule D9: Framework-Free L0 src/config/ (No yargs)]');
  if (configYargsViolations.length === 0) {
    console.log('  PASS: 0 yargs imports inside src/config/');
  } else {
    hasError = true;
    for (const v of configYargsViolations) {
      console.error(
        `  FAIL: ${v} (keep L0 src/config/ framework-free; project yargs in src/cli/startOptions.ts)`,
      );
    }
  }

  // 1j. Check Rule D10: no retired GLOSSARY.md _Avoid_ identifiers in src/ top-level declarations & re-exports
  // Skipped overly generic single words: "Session", "Runtime".
  // Multi-word prose "MCP Server" is normalized to "McpServer".
  const RETIRED_GLOSSARY_TERMS: ReadonlyArray<string> = [
    'WorkerSession',
    'McpServer',
    'GlobalConfig',
    'SystemConfig',
    'CliConfig',
    'ServerConfig',
    'ResolvedConfig',
    'ToolContextProvider',
    'ServiceLocator',
    'GlobalContext',
    'PageContext',
    'ActivePage',
    'SelectedPage',
    'FunctionHook',
    'McpHook',
    'RuntimeHook',
    'GlobalHook',
    'ContextHook',
    'CallMode',
    'ToolType',
    'ExecutionMode',
    'ToolsMeta',
    'GeneratedIndex',
    'Accumulator',
    'RawResult',
  ];
  const matchesGlossaryAvoidTerm = (name: string): string | undefined => {
    for (const term of RETIRED_GLOSSARY_TERMS) {
      const camel = term[0].toLowerCase() + term.slice(1);
      if (name.includes(term) || name.startsWith(camel)) {
        return term;
      }
    }
    return undefined;
  };
  // Legacy GLOSSARY.md debt ratchet: remove entries as each symbol is renamed; new uses fail immediately.
  const LEGACY_GLOSSARY_ALLOWLIST = new Set<string>([
    'src/cli/commands.ts::writeCliConfig',
    'src/config/SessionConfig.ts::cliConfigPath',
    'src/config/SessionConfig.ts::CliConfig',
    'src/config/SessionConfig.ts::loadCliConfig',
    'src/worker/ToolResponse.ts::ToolResponseAccumulator',
  ]);
  const glossaryViolations: Array<{
    file: string;
    line: number;
    name: string;
    term: string;
  }> = [];
  const hitGlossaryAllowlist = new Set<string>();
  const checkGlossarySymbol = (
    norm: string,
    line: number,
    name: string,
  ): void => {
    const term = matchesGlossaryAvoidTerm(name);
    if (!term) return;
    const key = `${norm}::${name}`;
    if (LEGACY_GLOSSARY_ALLOWLIST.has(key)) {
      hitGlossaryAllowlist.add(key);
    } else {
      glossaryViolations.push({file: norm, line, name, term});
    }
  };
  for (const relPath of files) {
    const norm = relPath.replace(/\\/g, '/');
    const content = readFileSync(path.join(process.cwd(), relPath), 'utf-8');
    const sf = ts.createSourceFile(
      relPath,
      content,
      ts.ScriptTarget.Latest,
      false,
      ts.ScriptKind.TS,
    );
    for (const stmt of sf.statements) {
      const line = sf.getLineAndCharacterOfPosition(stmt.getStart(sf)).line + 1;
      if (ts.isClassDeclaration(stmt) && stmt.name) {
        checkGlossarySymbol(norm, line, stmt.name.text);
      } else if (
        ts.isInterfaceDeclaration(stmt) ||
        ts.isTypeAliasDeclaration(stmt) ||
        ts.isEnumDeclaration(stmt)
      ) {
        checkGlossarySymbol(norm, line, stmt.name.text);
      } else if (ts.isFunctionDeclaration(stmt) && stmt.name) {
        checkGlossarySymbol(norm, line, stmt.name.text);
      } else if (ts.isVariableStatement(stmt)) {
        for (const decl of stmt.declarationList.declarations) {
          if (ts.isIdentifier(decl.name)) {
            checkGlossarySymbol(norm, line, decl.name.text);
          }
        }
      } else if (
        ts.isExportDeclaration(stmt) &&
        stmt.exportClause &&
        ts.isNamedExports(stmt.exportClause)
      ) {
        for (const el of stmt.exportClause.elements) {
          checkGlossarySymbol(norm, line, el.name.text);
        }
      }
    }
  }
  const staleGlossaryAllowlist = [...LEGACY_GLOSSARY_ALLOWLIST].filter(
    k => !hitGlossaryAllowlist.has(k),
  );

  console.log(
    '\n[Rule D10: No Retired Glossary _Avoid_ Identifiers in src/ Declarations]',
  );
  if (glossaryViolations.length === 0 && staleGlossaryAllowlist.length === 0) {
    console.log(
      `  PASS: 0 new violations (${hitGlossaryAllowlist.size} tracked legacy entries remaining)`,
    );
  } else {
    hasError = true;
    for (const v of glossaryViolations) {
      console.error(
        `  FAIL: ${v.file}:${v.line} declares "${v.name}" matching retired GLOSSARY.md _Avoid_ term "${v.term}"`,
      );
    }
    for (const stale of staleGlossaryAllowlist) {
      console.error(
        `  FAIL: stale LEGACY_GLOSSARY_ALLOWLIST entry (remove to tighten ratchet): ${stale}`,
      );
    }
  }

  console.log('\n[Rule D11: Keep execution gates in src/worker/]');
  const gateImports = allEdges.filter(
    ({from, to}) =>
      from.startsWith('src/worker/') &&
      (to.startsWith('src/tools/prerequisites/') ||
        /^src\/tools\/(.*\/)?(ToolPrerequisite\w*|ToolExecutionGate)\.ts$/.test(
          to,
        )),
  );
  if (gateImports.length === 0) {
    console.log('  PASS: 0 L3 gate imports');
  } else {
    hasError = true;
    for (const {from, line, to} of gateImports) {
      console.error(`  FAIL D11: ${from}:${line} -> ${to}`);
    }
  }

  // 2. Check Value-only SCCs (Runtime cycles)
  console.log('\n[Rule no-circular: Runtime Value-only Cycles]');
  const unexpectedSCCs = findSCCs(allEdges);

  if (unexpectedSCCs.length === 0) {
    console.log('  PASS: 0 unexpected runtime value cycles');
  } else {
    hasError = true;
    console.error(`  FAIL: ${unexpectedSCCs.length} unexpected SCCs found:`);
    for (const scc of unexpectedSCCs) {
      console.error(`    Cycle (${scc.length} files): ${scc.join(' <-> ')}`);
    }
  }

  console.log('\n---------------------------------------------------------');
  if (hasError) {
    console.error('Architecture Check: FAILED');
    process.exit(1);
  } else {
    console.log(
      'Architecture Check: PASSED (All Phase 1 invariants satisfied)',
    );
  }
}

main();
