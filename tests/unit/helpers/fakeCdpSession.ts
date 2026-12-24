/**
 * @license
 * Copyright 2026 Browser-CLI
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * 伪 CDP 会话夹具：让快照管理器与 uid 解析在无浏览器环境下可测。
 *
 * 模拟的协议方法：
 * - `Accessibility.getFullAXTree` → 配置的 AX 节点（含 backendDOMNodeId）
 * - `Page.getFrameTree` → 主 frame id / loaderId 与子 frame 列表
 * - `DOM.describeNode` → 节点所属 frameId
 * - `Page.createIsolatedWorld` → 固定隔离 world 上下文
 * - `DOM.resolveNode` → 每个 backendNodeId 对应的 objectId
 * - `Runtime.callFunctionOn` → 按配置返回唯一选择器
 * - `Runtime.evaluate` → 返回选择器匹配计数
 * - `Accessibility.queryAXTree` → 按 role/name 返回候选 backendNodeId
 */

export interface FakeCdpAxNode {
  nodeId: string;
  parentId?: string;
  ignored?: boolean;
  role?: string;
  name?: string;
  value?: string;
  backendDOMNodeId?: number;
  frameId?: string;
  childIds?: string[];
}

export interface FakeCdpSessionOptions {
  /** 当前文档的 AX 节点（`Accessibility.getFullAXTree` 返回）。 */
  axNodes?: FakeCdpAxNode[];
  /** 主 frame id，默认 'main-frame'。 */
  mainFrameId?: string;
  /** 主 frame loaderId，变化代表文档替换。 */
  loaderId?: string;
  /** 子 frame（同进程）id → url。 */
  childFrames?: Array<{id: string; url: string}>;
  /** backendNodeId → 隔离 world 唯一选择器；缺失表示节点已失效/不唯一。 */
  selectors?: Record<number, string>;
  /** backendNodeId → 所属 frameId；缺省为主 frame。 */
  nodeFrames?: Record<number, string>;
  /** `Accessibility.queryAXTree` 候选：按 role/name 过滤的节点。 */
  axCandidates?: Array<{
    role?: string;
    name?: string;
    backendDOMNodeId: number;
    ignored?: boolean;
  }>;
  /**
   * `DOM.getDocument` 返回的光 DOM 树（前序 = `querySelectorAll('*')` 顺序）。
   * 只用于 VOM 序号 → backendNodeId 映射。
   */
  domTree?: Array<{backendNodeId: number; children?: unknown[]}>;
  /** iframe backendNodeId → src 属性值（OOPIF 占位 url）。 */
  iframeSrcs?: Record<number, string>;
  /** `DOMSnapshot.captureSnapshot` 返回的列式快照（hint 推导用）。 */
  domSnapshot?: unknown;
  /** 选择器 → 当前匹配数量（覆盖 locator.count 用的评估结果）。 */
  selectorCounts?: Record<string, number>;
}

export interface FakeCdpSession {
  send(method: string, params?: Record<string, unknown>): Promise<unknown>;
  detach(): Promise<void>;
  readonly calls: Array<{method: string; params?: Record<string, unknown>}>;
  readonly detached: boolean;
  /** 记录到的所有方法名。 */
  methods(): string[];
  /** 替换当前文档的 AX 节点。 */
  setAxNodes(nodes: FakeCdpAxNode[]): void;
  /** 替换 backendNodeId → 隔离 world 选择器映射。 */
  setSelectors(selectors: Record<number, string>): void;
  /** 替换 role+name 候选列表。 */
  setAxCandidates(
    candidates: Array<{
      role?: string;
      name?: string;
      backendDOMNodeId: number;
      ignored?: boolean;
    }>,
  ): void;
  /** 替换主 frame loaderId（模拟文档替换）。 */
  setLoaderId(loaderId: string): void;
  /** 清空调用记录。 */
  clearCalls(): void;
}

/** 把测试友好的简写节点转换成 CDP `AXNode` 形状（AXValue 包装）。 */
function toCdpAxNode(node: FakeCdpAxNode): Record<string, unknown> {
  const out: Record<string, unknown> = {
    nodeId: node.nodeId,
    ignored: node.ignored ?? false,
  };
  if (node.parentId) out.parentId = node.parentId;
  if (node.role !== undefined) out.role = {type: 'role', value: node.role};
  if (node.name !== undefined)
    out.name = {type: 'computedString', value: node.name};
  if (node.value !== undefined) out.value = {type: 'string', value: node.value};
  if (node.backendDOMNodeId !== undefined)
    out.backendDOMNodeId = node.backendDOMNodeId;
  if (node.frameId !== undefined) out.frameId = node.frameId;
  if (node.childIds !== undefined) out.childIds = node.childIds;
  return out;
}

export function createFakeCdpSession(
  options: FakeCdpSessionOptions = {},
): FakeCdpSession {
  const calls: Array<{method: string; params?: Record<string, unknown>}> = [];
  let detached = false;
  const mainFrameId = options.mainFrameId ?? 'main-frame';
  let loaderId = options.loaderId ?? 'loader-1';
  let axNodes = options.axNodes ?? [];
  let selectors = options.selectors ?? {};
  let axCandidates = options.axCandidates ?? [];
  const domTree = options.domTree ?? [];

  const session: FakeCdpSession = {
    calls,
    get detached() {
      return detached;
    },
    methods: () => calls.map(c => c.method),
    setAxNodes(nodes) {
      axNodes = nodes;
    },
    setSelectors(next) {
      selectors = next;
    },
    setAxCandidates(next) {
      axCandidates = next;
    },
    setLoaderId(next) {
      loaderId = next;
    },
    clearCalls() {
      calls.length = 0;
    },
    async send(method: string, params?: Record<string, unknown>) {
      calls.push({method, params});
      switch (method) {
        case 'Accessibility.getFullAXTree':
          return {nodes: axNodes.map(toCdpAxNode)};
        case 'DOMSnapshot.captureSnapshot':
          return options.domSnapshot ?? {strings: [], documents: []};
        case 'Page.getFrameTree':
          return {
            frameTree: {
              frame: {id: mainFrameId, loaderId, url: 'https://example.test/'},
              childFrames: (options.childFrames ?? []).map(child => ({
                frame: {id: child.id, url: child.url},
              })),
            },
          };
        case 'DOM.describeNode': {
          const describedNodeId = params?.nodeId as number | undefined;
          if (describedNodeId !== undefined) {
            // VOM 序号 → nodeId → backendNodeId 映射
            return {node: {backendNodeId: 500 + describedNodeId - 100}};
          }
          const backendNodeId = params?.backendNodeId as number | undefined;
          const frameId =
            backendNodeId !== undefined
              ? (options.nodeFrames?.[backendNodeId] ?? mainFrameId)
              : mainFrameId;
          const attrs: string[] = [];
          const src =
            backendNodeId !== undefined
              ? options.iframeSrcs?.[backendNodeId]
              : undefined;
          if (src) attrs.push('src', src);
          return {node: {frameId, attributes: attrs}};
        }
        case 'Page.createIsolatedWorld':
          return {executionContextId: 777};
        case 'DOM.resolveNode': {
          const backendNodeId = params?.backendNodeId as number;
          if (!(backendNodeId in selectors)) {
            throw new Error('No node with given id found');
          }
          return {object: {objectId: `obj-${backendNodeId}`}};
        }
        case 'Runtime.callFunctionOn': {
          const objectId = params?.objectId as string;
          const backendNodeId = Number(objectId.replace('obj-', ''));
          const selector = selectors[backendNodeId];
          return {result: {value: selector ?? null}};
        }
        case 'Runtime.releaseObject':
          return {};
        case 'Runtime.evaluate': {
          const expression = String(params?.expression ?? '');
          const indexMatch = expression.match(
            /querySelectorAll\('\*'\)\[(\d+)\]/,
          );
          if (indexMatch) {
            return {result: {objectId: `elem-index-${indexMatch[1]}`}};
          }
          const match = expression.match(/querySelectorAll\((".*?")\)/);
          const selector = match ? (JSON.parse(match[1]!) as string) : '';
          return {
            result: {value: options.selectorCounts?.[selector] ?? 0},
          };
        }
        case 'DOM.requestNode': {
          const objectId = String(params?.objectId ?? '');
          const match = objectId.match(/elem-index-(\d+)/);
          return {nodeId: match ? 100 + Number(match[1]) : 0};
        }
        case 'DOM.getDocument':
          return {
            root: {
              nodeId: 1,
              nodeType: 9,
              children: domTree.map(n => ({
                nodeType: 1,
                backendNodeId: n.backendNodeId,
                children: (n.children as unknown[]) ?? [],
              })),
            },
          };
        case 'Accessibility.queryAXTree': {
          const role = params?.role as string | undefined;
          const accessibleName = params?.accessibleName as string | undefined;
          const nodes = axCandidates
            .filter(c => {
              if (c.ignored) return false;
              if (role && c.role !== role) return false;
              if (accessibleName && c.name !== accessibleName) return false;
              return true;
            })
            .map(c => ({
              ignored: false,
              role: {value: c.role},
              name: {value: c.name},
              backendDOMNodeId: c.backendDOMNodeId,
            }));
          return {nodes};
        }
        default:
          return {};
      }
    },
    async detach() {
      detached = true;
    },
  };
  return session;
}

/**
 * 构造带 `context().newCDPSession()` 的最小假 Page。
 * `locator(selector)` 返回带 `count()` 的假 Locator，便于验证唯一性校验。
 */
export function createFakeCdpPage(
  session: FakeCdpSession,
  extras: Record<string, unknown> = {},
) {
  const locatorCalls: Array<{selector: string}> = [];
  const page: Record<string, unknown> = {
    context: () => ({newCDPSession: async () => session}),
    frames: () => [page],
    mainFrame: () => page,
    locator: (selector: string) => {
      locatorCalls.push({selector});
      return {
        selector,
        count: async () => 1,
        click: async () => undefined,
        fill: async () => undefined,
      };
    },
    getByRole: (role: string, opts?: {name?: string}) => ({
      role,
      opts,
      count: async () => 1,
    }),
    getByText: (text: string) => ({text, count: async () => 1}),
    locatorCalls,
    ...extras,
  };
  return page as any;
}
