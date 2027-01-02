# 领域文档（Domain Docs）

工程 skill 在探索代码库时，应当如何消费本仓库的领域文档。

## 探索之前，先读这些

- 仓库根目录的 **`GLOSSARY.md`**，或
- 仓库根目录的 **`GLOSSARY-MAP.md`**（如果存在）：它指向每个上下文一个 `GLOSSARY.md`。读取与主题相关的每一个。
- **`docs/adr/`**：读取触及你即将工作区域的 ADR。在多上下文仓库中，还要检查 `src/<context>/docs/adr/` 里的上下文范围决策。

如果这些文件中有任何不存在，**静默继续**。不要标记它们的缺失；不要建议预先创建它们。`/domain-modeling` skill（通过 `/grill-with-docs` 和 `/improve-codebase-architecture` 抵达）会在术语或决策真正被解决时惰性创建它们。

## SessionConfig

调整启动参数、连接补丁或连接复用时，先读 [ADR-0004](../adr/0004-browser-connection-config-precedence.md)，再沿两条路径核对生效值。

- 启动参数经 `src/cli/startOptions.ts` 的 `serializeStartFlags` 进入 `SessionConfig.fromDaemonPlan`。纯配置启动和隐式启动时，`src/worker/daemonMain.ts` 在 IPC 就绪后自动连接远程目标。
- `start` 在重启前通过 `buildBrowserConnectOptions` 校验显式参数。存在连接补丁时，内部标记 `--browser-connect-via-ipc` 让 daemon 等待 CLI 的 `browser.connect` 请求，由 `src/ipc/daemonSessionHost.ts` 合入补丁并连接。`--viewport` 和 `--force` 仅走 IPC。

用 `tests/unit/worker/SessionContext.connection.test.ts` 验证并发复用，用 `tests/e2e/tier1/cli-lifecycle-config.test.ts` 验证浏览器实际尺寸。

## 工具调用链与验证入口

运行时路径相对 `src/`，测试路径相对 `tests/`。修改工具定义后运行 `npm run build` 刷新 CLI 的 ToolManifest（ADR-0009）。

| 变更目标                     | 调用链与职责                                                                                                                                                       | 定向验证                                                                                                      |
| ---------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------- |
| CLI 参数、别名和 `call`      | `cli/cli.ts` 用 `cli/cliCommands.ts` 解析位置参数，交给 `cli/toolInvoke.ts` 发出 `tool.invoke`                                                                     | `unit/cli/cli.test.ts`、`unit/cli/toolInvoke.test.ts`                                                         |
| IPC、取消与超时              | `cli/daemonClient.ts` 管通信超时，`ipc/daemonSessionHost.ts` 的 `runJob` 将取消信号传入 `worker/ToolExecutor.ts`，由 `worker/JobStore.ts` 保留首次终态（ADR-0012） | `unit/ipc/daemonSessionHost.test.ts`、`integration/daemonSocket.integration.test.ts`                          |
| ToolScope 与目标选择         | `tools/ToolDefinition.ts` 声明作用域。`worker/ToolExecutor.ts` 解析 `pageId` 或 `serviceWorkerId`，再检查前置条件和调度队列（ADR-0008）                            | `unit/worker/PageIdRouting.test.ts`                                                                           |
| 页面请求采集与导出           | `worker/collectors.ts` 关联页面与 CDP 事件。`tools/network.ts` 经 `worker/BrowserPage.ts` 的 `getNetworkModule` 调用 `modules/network/NetworkModule.ts`            | `unit/worker/NetworkRequestCollector.test.ts`、`unit/tools/network/mockNetwork.test.ts`                       |
| 跨页 Service Worker 生命周期 | `worker/SessionContext.ts` 按上下文管理 `modules/browser/ServiceWorkerMonitor.ts`，查询和淘汰由 `modules/browser/ServiceWorkerHistory.ts` 负责                     | `integration/browserTargetInspector.integration.test.ts`、`unit/modules/browser/ServiceWorkerHistory.test.ts` |
| 工具结果与 CLI 输出          | `worker/ToolResponse.ts` 物化 DeclarativeResponse，`cli/formatResponse.ts` 渲染结果（ADR-0010）                                                                    | `unit/worker/ToolResponseProcessor.test.ts`、`unit/cli/formatResponse.test.ts`                                |

## 文件结构

单上下文仓库（大多数仓库）：

```
/
├── GLOSSARY.md
├── docs/adr/
│   ├── 0001-event-sourced-orders.md
│   └── 0002-postgres-for-write-model.md
└── src/
```

多上下文仓库（根目录存在 `GLOSSARY-MAP.md`）：

```
/
├── GLOSSARY-MAP.md
├── docs/adr/                          ← 系统级决策
└── src/
    ├── ordering/
    │   ├── GLOSSARY.md
    │   └── docs/adr/                  ← 特定上下文的决策
    └── billing/
        ├── GLOSSARY.md
        └── docs/adr/
```

## 使用 glossary 的词汇

当你的输出点名某个领域概念时（在 issue 标题、重构提案、假设、测试名称里），使用 `GLOSSARY.md` 中定义的术语。不要漂移到 glossary 明确避免的同义词。

如果你需要的概念还不在 glossary 里，那是一个信号：要么你在发明项目不使用的语言（重新考虑），要么存在一个真实的缺口（为 `/domain-modeling` 记下来）。

## 标记 ADR 冲突

如果你的输出与某个既有 ADR 矛盾，明确地揭示它，而不是默默覆盖：

> _与 ADR-0007（事件溯源订单）冲突，但值得重新讨论，因为……_
