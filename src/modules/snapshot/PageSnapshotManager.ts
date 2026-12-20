/**
 * @license
 * Copyright 2026 Browser-CLI
 * SPDX-License-Identifier: Apache-2.0
 */
import type {Locator, Page} from 'patchright';

import {withCdpSession} from '../browser/cdpUtils.js';
import {renderVom, type VomNode} from '../dom/vom.js';

export interface AXNode {
  role: string;
  name?: string;
  value?: string | number;
  description?: string;
  keyshortcuts?: string;
  roledescription?: string;
  valuemin?: number;
  valuemax?: number;
  valuetext?: string;
  checked?: boolean | 'mixed';
  pressed?: boolean | 'mixed';
  level?: number;
  disabled?: boolean;
  expanded?: boolean;
  focused?: boolean;
  modal?: boolean;
  multiline?: boolean;
  multiselectable?: boolean;
  readonly?: boolean;
  required?: boolean;
  selected?: boolean;
  children?: AXNode[];
}
export interface SnapshotNode extends AXNode {
  id: string;
  children?: SnapshotNode[];
}
export interface TextSnapshotResult {
  snapshotId: string;
  root: SnapshotNode;
  idToNode: Map<string, SnapshotNode>;
  formattedText: string;
  nodeCount: number;
}
export interface SnapshotOptions {
  interestingOnly?: boolean;
  verbose?: boolean;
  maxDepth?: number;
}
export type SnapshotMode = 'ax' | 'vom';
export interface ExtendedSnapshotOptions extends SnapshotOptions {
  mode?: SnapshotMode;
}

export interface InPageVomRawNode {
  id: number;
  parentId: number | null;
  tag: string;
  role?: string;
  name?: string;
  value?: string;
  text?: string;
  placeholder?: string;
  rect: {x: number; y: number; w: number; h: number} | null;
  paintOrder: number;
  position: string;
  pointerEvents: string;
  clickable: boolean;
  modal?: boolean;
  disabled?: boolean;
  focused?: boolean;
  referenceable?: boolean;
  selector?: string;
}

interface CdpAXValue {
  type?: string;
  value?: unknown;
}
interface CdpAXNode {
  nodeId: string;
  ignored?: boolean;
  role?: CdpAXValue;
  name?: CdpAXValue;
  description?: CdpAXValue;
  value?: CdpAXValue;
  properties?: Array<{name: string; value?: CdpAXValue}>;
  parentId?: string;
  childIds?: string[];
}

const UNINTERESTING_ROLES = new Set([
  'none',
  'Ignored',
  'InlineTextBox',
  'LineBreak',
  'LayoutTable',
  'LayoutTableRow',
  'LayoutTableCell',
  'SectionFooter',
  'SectionHeader',
]);
const STRUCTURAL_ROLES = new Set([
  'generic',
  'GenericContainer',
  'presentation',
]);
const VALID_ROLES = new Set(
  'alert alertdialog application article banner blockquote button caption cell checkbox code columnheader combobox complementary contentinfo definition deletion dialog directory document emphasis feed figure form generic grid gridcell group heading img insertion link list listbox listitem log main marquee math menu menubar menuitem menuitemcheckbox menuitemradio meter navigation none note option paragraph progressbar radio radiogroup region row rowgroup rowheader scrollbar search searchbox separator slider spinbutton status strong subscript superscript switch tab table tablist tabpanel term textbox time timer toolbar tooltip tree treegrid treeitem'.split(
    ' ',
  ),
);
const TRUE_FLAGS = new Set([
  'disabled',
  'focused',
  'modal',
  'multiline',
  'multiselectable',
  'readonly',
  'required',
  'selected',
]);
const NUM_PROPS = new Set(['level', 'valuemin', 'valuemax']);
const STR_PROPS = new Set(['keyshortcuts', 'roledescription', 'valuetext']);

const cdpStr = (v?: CdpAXValue) =>
  v?.value !== undefined && v.value !== null && String(v.value).length > 0
    ? String(v.value)
    : undefined;
const triState = (v: unknown): boolean | 'mixed' | undefined =>
  v === 'mixed'
    ? 'mixed'
    : v === 'true' || v === true
      ? true
      : v === 'false' || v === false
        ? false
        : undefined;

function mapCdpProperties(raw: CdpAXNode): Partial<AXNode> {
  const out: Partial<AXNode> = {};
  for (const p of raw.properties ?? []) {
    const v = p.value?.value;
    if (v === undefined || v === null) continue;
    if (TRUE_FLAGS.has(p.name) && v === true)
      (out as Record<string, unknown>)[p.name] = true;
    else if (p.name === 'expanded' && typeof v === 'boolean') out.expanded = v;
    else if (NUM_PROPS.has(p.name) && typeof v === 'number')
      (out as Record<string, unknown>)[p.name] = v;
    else if (STR_PROPS.has(p.name) && typeof v === 'string' && v)
      (out as Record<string, unknown>)[p.name] = v;
    else if (p.name === 'checked' || p.name === 'pressed') {
      const t = triState(v);
      if (t !== undefined) out[p.name] = t;
    }
  }
  return out;
}

export function buildAxTreeFromCdpNodes(
  nodes: readonly CdpAXNode[],
  interestingOnly: boolean,
  maxDepth = 30,
): AXNode | null {
  if (!Array.isArray(nodes) || nodes.length === 0) return null;
  const byId = new Map(nodes.map(n => [n.nodeId, n]));
  const rootRaw = nodes.find(n => !n.parentId) ?? nodes[0];
  if (!rootRaw) return null;
  const visited = new Set<string>();
  const convert = (
    raw: CdpAXNode,
    depth: number,
    parentName?: string,
  ): AXNode[] => {
    if (visited.has(raw.nodeId) || depth > maxDepth) return [];
    visited.add(raw.nodeId);
    const role = cdpStr(raw.role) ?? 'generic',
      name = cdpStr(raw.name),
      description = cdpStr(raw.description);
    const vr = raw.value?.value,
      value = typeof vr === 'string' || typeof vr === 'number' ? vr : undefined;
    const props = mapCdpProperties(raw);
    const children: AXNode[] = [];
    if (Array.isArray(raw.childIds) && depth < maxDepth) {
      for (const cid of raw.childIds) {
        const c = byId.get(cid);
        if (c) children.push(...convert(c, depth + 1, name ?? parentName));
      }
    }
    if (interestingOnly && raw !== rootRaw) {
      if (raw.ignored || UNINTERESTING_ROLES.has(role)) return children;
      if (role === 'StaticText' && name && parentName && name === parentName)
        return children;
      if (
        STRUCTURAL_ROLES.has(role) &&
        name === undefined &&
        value === undefined &&
        description === undefined &&
        Object.keys(props).length === 0
      )
        return children;
    }
    return [
      {
        role,
        ...(name !== undefined ? {name} : {}),
        ...(value !== undefined ? {value} : {}),
        ...(description !== undefined ? {description} : {}),
        ...props,
        ...(children.length ? {children} : {}),
      },
    ];
  };
  return convert(rootRaw, 0)[0] ?? null;
}

export class PageSnapshotManager {
  private nextSnapshotId = 1;
  private readonly pageSnapshots = new WeakMap<object, TextSnapshotResult>();
  private readonly nodeLocators = new WeakMap<
    object,
    Map<string, {selector?: string}>
  >();

  async capture(
    page: Page,
    options: ExtendedSnapshotOptions = {},
  ): Promise<TextSnapshotResult> {
    return (options.mode ?? 'ax') === 'vom'
      ? this.captureVom(page, options)
      : this.captureAx(page, options);
  }

  private async captureAx(
    page: Page,
    options: SnapshotOptions = {},
  ): Promise<TextSnapshotResult> {
    const interestingOnly = options.interestingOnly ?? !options.verbose,
      maxDepth = options.maxDepth ?? 30;
    const acc = (
      page as Page & {
        accessibility?: {
          snapshot(o?: {interestingOnly?: boolean}): Promise<AXNode | null>;
        };
      }
    ).accessibility;
    let axRoot: AXNode | null = null;
    if (typeof acc?.snapshot === 'function') {
      axRoot = await acc.snapshot({interestingOnly});
    } else if (
      typeof page.context === 'function' &&
      typeof page.context()?.newCDPSession === 'function'
    ) {
      axRoot = await withCdpSession(page, async client =>
        buildAxTreeFromCdpNodes(
          (
            (await client.send('Accessibility.getFullAXTree')) as {
              nodes?: CdpAXNode[];
            }
          )?.nodes ?? [],
          interestingOnly,
          maxDepth,
        ),
      );
    }
    const snapshotId = String(this.nextSnapshotId++),
      idToNode = new Map<string, SnapshotNode>();
    let idCounter = 0;
    const assign = (node: AXNode, depth: number): SnapshotNode => {
      const uid = `${snapshotId}_${idCounter++}`;
      const {children: _c, ...rest} = node;
      const snap: SnapshotNode = {...rest, id: uid};
      idToNode.set(uid, snap);
      snap.children =
        node.children && depth < maxDepth
          ? node.children.map(c => assign(c, depth + 1))
          : [];
      return snap;
    };
    const root = assign(
      axRoot ?? {role: 'WebArea', name: 'Empty Document', children: []},
      0,
    );
    const result: TextSnapshotResult = {
      snapshotId,
      root,
      idToNode,
      formattedText: this.formatTree(root, options.verbose ?? false),
      nodeCount: idToNode.size,
    };
    if (page && typeof page === 'object') this.pageSnapshots.set(page, result);
    return result;
  }

  private async captureVom(
    page: Page,
    options: SnapshotOptions = {},
  ): Promise<TextSnapshotResult> {
    const snapshotId = String(this.nextSnapshotId++);
    const evaluated = await page.evaluate(
      (): {
        viewport: {width: number; height: number};
        nodes: InPageVomRawNode[];
      } => {
        const els = Array.from(document.querySelectorAll('*')),
          elToId = new Map<Element, number>(),
          rawNodes: InPageVomRawNode[] = [];
        els.forEach((el, i) => elToId.set(el, i + 1));
        for (const el of els) {
          const style = window.getComputedStyle(el);
          if (style.display === 'none' || style.visibility === 'hidden')
            continue;
          const bcr = el.getBoundingClientRect(),
            w = Math.round(bcr.width),
            h = Math.round(bcr.height);
          const tag = el.tagName.toLowerCase(),
            role = el.getAttribute('role') || undefined;
          const name =
            el.getAttribute('aria-label') ||
            el.getAttribute('title') ||
            el.getAttribute('placeholder') ||
            (el instanceof HTMLInputElement || el instanceof HTMLButtonElement
              ? el.value
              : undefined) ||
            undefined;
          const isInput =
            tag === 'input' || tag === 'textarea' || tag === 'select';
          const isButton =
            tag === 'button' ||
            role === 'button' ||
            (tag === 'input' &&
              (el.getAttribute('type') === 'button' ||
                el.getAttribute('type') === 'submit'));
          const isLink = tag === 'a' && el.hasAttribute('href');
          const clickable =
            isButton ||
            isLink ||
            isInput ||
            style.cursor === 'pointer' ||
            el.hasAttribute('onclick');
          const selector = el.id
            ? `#${CSS.escape(el.id)}`
            : name
              ? `[aria-label="${CSS.escape(name)}"]`
              : undefined;
          const id = elToId.get(el)!;
          rawNodes.push({
            id,
            parentId: el.parentElement
              ? (elToId.get(el.parentElement) ?? null)
              : null,
            tag,
            role: role ?? (isButton ? 'button' : isLink ? 'link' : undefined),
            name:
              name ??
              (el.childElementCount === 0
                ? el.textContent?.trim().slice(0, 80)
                : undefined),
            value:
              isInput && el instanceof HTMLInputElement ? el.value : undefined,
            text:
              el.childElementCount === 0 ? el.textContent?.trim() : undefined,
            rect:
              w > 0 && h > 0
                ? {x: Math.round(bcr.left), y: Math.round(bcr.top), w, h}
                : null,
            paintOrder: id,
            position: style.position || 'static',
            pointerEvents: style.pointerEvents || 'auto',
            clickable,
            modal:
              tag === 'dialog' ||
              role === 'dialog' ||
              role === 'alertdialog' ||
              el.getAttribute('aria-modal') === 'true',
            disabled:
              el.hasAttribute('disabled') ||
              el.getAttribute('aria-disabled') === 'true',
            focused: document.activeElement === el,
            referenceable: clickable || isInput,
            selector,
          });
        }
        return {
          viewport: {
            width:
              window.innerWidth || document.documentElement.clientWidth || 1280,
            height:
              window.innerHeight ||
              document.documentElement.clientHeight ||
              720,
          },
          nodes: rawNodes,
        };
      },
    );
    const rawById = new Map(evaluated.nodes.map(n => [n.id, n]));
    const vomResult = renderVom(
      {viewport: evaluated.viewport, nodes: evaluated.nodes as VomNode[]},
      {maxDepth: options.maxDepth},
    );
    const idToNode = new Map<string, SnapshotNode>(),
      locatorMap = new Map<string, {selector?: string}>();
    const root: SnapshotNode = {
      id: `${snapshotId}_0`,
      role: 'WebArea',
      name: 'VOM Scene',
      children: [],
    };
    idToNode.set(root.id, root);
    let uidCounter = 1;
    for (const ref of vomResult.refs) {
      const raw = rawById.get(ref.backendNodeId),
        uid = `${snapshotId}_${uidCounter++}`;
      const snap: SnapshotNode = {
        id: uid,
        role: raw?.role ?? ref.role,
        name: raw?.name ?? ref.name,
        value: raw?.value,
        description: raw?.text,
        disabled: raw?.disabled,
        focused: raw?.focused,
      };
      idToNode.set(uid, snap);
      root.children!.push(snap);
      locatorMap.set(uid, {selector: raw?.selector});
    }
    const result: TextSnapshotResult = {
      snapshotId,
      root,
      idToNode,
      formattedText: vomResult.text,
      nodeCount: idToNode.size,
    };
    if (page && typeof page === 'object') {
      this.pageSnapshots.set(page, result);
      this.nodeLocators.set(page, locatorMap);
    }
    return result;
  }

  getSnapshot(page: Page): TextSnapshotResult | undefined {
    return page && typeof page === 'object'
      ? this.pageSnapshots.get(page)
      : undefined;
  }

  getLocatorByUid(page: Page, uid: string): Locator {
    const snapshot = this.getSnapshot(page);
    if (!snapshot)
      throw new Error(
        'No snapshot found for the page. Please run take_snapshot first to capture page elements.',
      );
    const node = snapshot.idToNode.get(uid);
    if (!node)
      throw new Error(
        `Element uid "${uid}" not found in page snapshot. The page content may have changed. Please run take_snapshot to refresh.`,
      );
    const selector = this.nodeLocators.get(page)?.get(uid)?.selector;
    if (selector) return page.locator(selector);
    const lower = node.role?.toLowerCase() as
      | Parameters<Page['getByRole']>[0]
      | undefined;
    const role = lower && VALID_ROLES.has(lower) ? lower : undefined;
    const name = node.name ? String(node.name).trim() : undefined;
    if (role && name) return page.getByRole(role, {name, exact: false});
    if (role) return page.getByRole(role);
    if (name) return page.getByText(name, {exact: false});
    return page.locator(`[aria-label="${name ?? ''}"]`);
  }

  clear(page?: Page): void {
    if (page && typeof page === 'object') {
      this.pageSnapshots.delete(page);
      this.nodeLocators.delete(page);
    }
  }

  private formatTree(node: SnapshotNode, verbose: boolean, depth = 0): string {
    const parts = [`uid=${node.id}`];
    if (node.role) parts.push(node.role);
    if (node.name) parts.push(`"${node.name.replace(/\n+/g, ' ')}"`);
    if (node.value !== undefined) parts.push(`value="${String(node.value)}"`);
    if (node.level !== undefined) parts.push(`(level=${node.level})`);
    if (node.focused) parts.push('(focused)');
    if (node.disabled) parts.push('(disabled)');
    if (node.checked !== undefined)
      parts.push(`(checked=${String(node.checked)})`);
    if (verbose && node.description)
      parts.push(`description="${node.description}"`);
    const lines = [`${'  '.repeat(depth)}${parts.join(' ')}`];
    for (const child of node.children ?? [])
      lines.push(this.formatTree(child, verbose, depth + 1));
    return lines.join('\n');
  }
}
