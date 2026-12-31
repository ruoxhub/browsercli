import {
  GENERATED_DOMAIN_MANIFESTS,
  STATIC_TOOL_HANDLERS,
} from './generated-tools-index.js';
import type {AnyToolDefinition} from './ToolDefinition.js';
import {
  extractArgSpecsFromSchema,
  extractSchemaTypeMap,
} from './zod-introspect.js';
import type {
  DomainManifest,
  ToolMeta,
  ToolProfile,
  ToolRegistryEntry,
  ToolRuntimeRequirements,
} from '../types/tool-manifest.js';
export type {ToolMeta, ToolRegistryEntry};
const PROFILE_ORDER: Record<ToolProfile, number> = {workflow: 0, full: 1};
export function resolveConfiguredToolProfile(): ToolProfile {
  return process.env.JS_REVERSE_TOOL_PROFILE === 'workflow'
    ? 'workflow'
    : 'full';
}
export function areRequirementsEqual(
  a?: ToolRuntimeRequirements,
  b?: ToolRuntimeRequirements,
): boolean {
  if (a === b) return true;
  if (
    !a ||
    !b ||
    a.browser !== b.browser ||
    a.page !== b.page ||
    a.frame !== b.frame ||
    a.debugger !== b.debugger ||
    a.recovery !== b.recovery
  )
    return false;
  return (
    [...(a.nativeTools ?? [])].sort().join('\0') ===
    [...(b.nativeTools ?? [])].sort().join('\0')
  );
}
export function listRegisteredTools(
  manifests: readonly DomainManifest[],
  profile: ToolProfile = 'full',
): ToolRegistryEntry[] {
  return manifests.flatMap(manifest =>
    manifest.tools
      .filter(
        tool =>
          PROFILE_ORDER[tool.profile ?? manifest.profile ?? 'workflow'] <=
          PROFILE_ORDER[profile],
      )
      .map(tool => ({
        domain: manifest.name,
        modulePath: tool.modulePath,
        handlerName: tool.handlerName,
        profile: tool.profile ?? manifest.profile ?? 'workflow',
        dependencies: manifest.dependencies,
        ...(tool.requirements ? {requirements: tool.requirements} : {}),
        ...(manifest.prerequisites?.[tool.handlerName]
          ? {prerequisites: manifest.prerequisites[tool.handlerName]}
          : {}),
        ...(manifest.toolDependencies
          ? {toolDependencies: manifest.toolDependencies}
          : {}),
        ...(manifest.sceneKeywords?.[tool.handlerName]
          ? {sceneKeywords: manifest.sceneKeywords[tool.handlerName]}
          : {}),
        ...(manifest.workflowRule ? {workflowRule: manifest.workflowRule} : {}),
      })),
  );
}
function freeze<T>(value: T): T {
  if (value && typeof value === 'object' && !Object.isFrozen(value)) {
    Object.freeze(value);
    for (const child of Object.values(value as Record<string, unknown>))
      freeze(child);
  }
  return value;
}
export class ToolManifest {
  private constructor(
    private readonly metas: readonly ToolMeta[],
    private readonly index: ReadonlyMap<string, ToolMeta>,
  ) {}
  static fromManifests(
    manifests: readonly DomainManifest[],
    handlers: Readonly<Record<string, AnyToolDefinition>>,
    profile: ToolProfile = 'full',
  ): ToolManifest {
    const metas: ToolMeta[] = [];
    for (const entry of listRegisteredTools(manifests, profile)) {
      const handler = handlers[entry.modulePath + ':' + entry.handlerName];
      if (
        !handler ||
        typeof handler !== 'object' ||
        typeof handler.handler !== 'function'
      )
        continue;
      const def = handler as AnyToolDefinition;
      if (
        entry.requirements &&
        def.annotations?.requirements &&
        !areRequirementsEqual(entry.requirements, def.annotations.requirements)
      )
        throw new Error('requirements conflict for ' + entry.handlerName);
      metas.push(
        freeze({
          name: def.name,
          ...(def.aliases?.length ? {aliases: [...def.aliases]} : {}),
          description: def.description,
          schema: extractSchemaTypeMap(def.schema),
          argSpecs: extractArgSpecsFromSchema(def.schema),
          modulePath: entry.modulePath,
          handlerName: entry.handlerName,
          domain: entry.domain,
          profile: entry.profile,
          dependencies: entry.dependencies,
          prerequisites: entry.prerequisites,
          toolDependencies: entry.toolDependencies,
          sceneKeywords: entry.sceneKeywords,
          workflowRule: entry.workflowRule,
          ...((entry.requirements ?? def.annotations?.requirements)
            ? {
                requirements:
                  entry.requirements ?? def.annotations?.requirements,
              }
            : {}),
        }),
      );
    }
    const index = new Map<string, ToolMeta>();
    for (const meta of metas) {
      index.set(meta.name, meta);
      for (const alias of meta.aliases ?? [])
        if (!index.has(alias)) index.set(alias, meta);
    }
    return new ToolManifest(freeze(metas), index);
  }
  static fromStatic(
    profile: ToolProfile = resolveConfiguredToolProfile(),
  ): ToolManifest {
    return ToolManifest.fromManifests(
      GENERATED_DOMAIN_MANIFESTS,
      STATIC_TOOL_HANDLERS,
      profile,
    );
  }
  static default(): ToolManifest {
    return ToolManifest.fromStatic('full');
  }
  list(): readonly ToolMeta[] {
    return this.metas;
  }
  get(nameOrAlias: string): ToolMeta | undefined {
    return this.index.get(nameOrAlias);
  }
  has(nameOrAlias: string): boolean {
    return this.index.has(nameOrAlias);
  }
  get size(): number {
    return this.metas.length;
  }
}
const defaultManifest = ToolManifest.default();
export function ensureManifest(): void {}
export function getManifestMeta(name: string): ToolMeta | undefined {
  return defaultManifest.get(name);
}
export async function getManifestMetaAsync(
  name: string,
): Promise<ToolMeta | undefined> {
  return defaultManifest.get(name);
}
export function listManifestMeta(): readonly ToolMeta[] {
  return defaultManifest.list();
}
export async function loadManifestMeta(
  entry: ToolRegistryEntry,
): Promise<ToolMeta | null> {
  const meta = defaultManifest
    .list()
    .find(
      item =>
        item.modulePath === entry.modulePath &&
        item.handlerName === entry.handlerName,
    );
  if (!meta) return null;
  if (
    entry.requirements &&
    meta.requirements &&
    !areRequirementsEqual(entry.requirements, meta.requirements)
  )
    return null;
  return meta;
}
