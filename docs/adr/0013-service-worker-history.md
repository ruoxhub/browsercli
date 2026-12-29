---
status: proposed
---

# Service Worker 的身份、所有权与释放

#36 要求页面关闭后仍可追溯网站和扩展 Worker。Chrome 147 的浏览器级 CDP 会话拒绝 ServiceWorker.enable。两个 BrowserContext 注册同一脚本时都返回 registrationId 0，停止事件会省略 targetId，重启还会复用原 Target。

SessionContext 持有按 BrowserContext 隔离的观察器，以及按会话共享预算的内存历史。每个上下文借一个页面会话观察注册和版本，观察页关闭后换用同上下文的其他页面。浏览器级 Target 事件通过已确认的 browserContextId 过滤。每个活动 Target 最多有一个采集订阅。释放观察器时先使路由失效，再分离 CDP 会话。销毁上下文只清除其历史，断连或重连时释放原观察器。

候选身份由上下文、注册及作用域确定。运行实例使用单调递增的 runId，记录保留 targetId 和可取得的 versionId。相同注册的多个版本可以并存。注册信息迟到时通过协议给出的 targetId 关联，身份无法确认或注销后重注册时分配新的随机 serviceWorkerId。单凭脚本 URL 无法确定注册身份。

四个静态页级查询工具声明可选的 Worker 查询处理器。显式 serviceWorkerId 与 pageId 互斥。只读历史查询沿用 ToolExecutor 的浏览器前置条件、无状态并发模式和 DeclarativeResponse 物化，允许当前无选中页。普通查询由 BrowserPage 负责。

候选预算按注册跨运行实例计数，每类 1000 条，全会话按记录 JSON 字节数淘汰最早记录，合计 64 MiB。每个上下文超过 256 个注册时优先回收已停止的注册。记录编号在 SessionContext 内单调增加，过期查询返回 NOT_FOUND。内存测量和仍待确认的 Q42、Q43、Q45 见 #36 验收记录。
