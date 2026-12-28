---
status: accepted
---

# Settle each DaemonSession Job once

A client can disconnect or force a browser disconnect while a tool is still running. Previously a forced disconnect could overwrite the cancellation reason after the tool invocation had already settled.

Both disconnect paths signal cancellation to the running Job. The DaemonSession settles the invocation on the first outcome. JobStore preserves the first terminal state (`done`, `failed`, `timed_out` or `cancelled`), completion time, result or error, including the original code, reason, retryability, recovery and details. Later completion, failure or repeated cancellation has no effect on that outcome.

## Consequences

`cancelled` means the caller has stopped waiting and will no longer accept the tool result. A browser action or third-party operation may continue and produce side effects after cancellation. Forced browser disconnect waits for Job settlement and then disconnects the browser.
