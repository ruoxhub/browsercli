# Runtime navigation

- For startup flags, connection patches or reconnects, follow the [SessionConfig startup path](../docs/agents/domain.md#sessionconfig) and ADR-0004.
- For page routing, start at `src/worker/ToolExecutor.ts` and ADR-0008. ToolScope definitions live in `src/tools/ToolDefinition.ts`.
- For tool output, follow ADR-0010 through `src/worker/ToolResponse.ts` and `src/cli/formatResponse.ts`.
- For changes spanning CLI, IPC, pages or Service Worker history, follow the [call paths and focused tests](../docs/agents/domain.md#工具调用链与验证入口).
