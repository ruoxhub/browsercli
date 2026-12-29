# Coding Standards (Review Reference)

Consult this file during code review and module design. Deterministic syntactic, formatting, and import-graph rules are enforced automatically by Prettier, ESLint, TypeScript, and `scripts/check-arch.ts`; this document covers judgement calls those checks cannot make.

## Domain & Architecture Alignment

- **Use `GLOSSARY.md` vocabulary**: New modules, types, tests, and docs use canonical terms (`DaemonSession`, `SessionConfig`, `SessionContext`, `BrowserPage`, `PageHook`, `PersistentHook`, `ToolScope`, `ToolManifest`, `DeclarativeResponse`) rather than retired synonyms.
- **Respect accepted ADRs (`docs/adr/`)**: Flag any diff that silently contradicts an accepted ADR (for example, re-introducing `env > CLI` precedence against ADR-0004 or global singletons against ADR-0008). If friction is genuine, propose reopening the ADR explicitly instead of bypassing it.
- **Keep `src/tools/` thin (ADR-0010)**: Tool files define Zod schemas, scope (`definePageTool` / `defineBrowserTool` / `defineStatelessTool`), and delegation to domain modules under `src/modules/` or `src/worker/`. Push protocol orchestration, raw CDP sequences, and browser-injected JS helpers down into deep domain modules instead of inline tool handlers.
- **Preserve high-fan-in interfaces**: `defineTool` (`src/tools/ToolDefinition.ts`) and `safeStringify` (`src/utils/safeJson.ts`) have wide blast radius; extend with optional fields rather than changing required parameters.

## Testing & Evidence

- **Test at the module interface**: Assert observable outcomes through the module's public interface so tests survive internal refactors. When deepening shallow modules into a deep one, replace the deleted shallow unit tests with interface-level behavior tests rather than layering redundant mocks.
- **Prefer real seams over global state**: Inject dependencies (`SessionConfig`, `SessionContext`, `BrowserPage`, narrow CDP/frame adapters) instead of mutating process-wide singletons in tests.
- **Review shared browser state**: Run dependent steps in one test. Use `withTemporaryPage` in serial suites for page-scoped dialogs and debugger state. Check that failures still restore the selected page and release owned resources. Give session-wide settings an isolated session or restore them in `finally`.
- **Exercise asynchronous event order**: For correlated streams, cover both arrival orders and overlapping requests with the same key. After disposal or reconnection, verify late events cannot change previously returned data or the new session.
- **Identify pre-existing formatting issues**: Run `npm run check-format -- --diagnose-baseline` to check modified files at the merge base of `HEAD` and `VERIFY_BASE` (default `origin/main`) against current Prettier rules. Keep broad formatting fixes in a separate commit. Normal format and lint checks still apply.
- **Keep private data out of Git**: Verify diffs contain no real cookies, storage dumps, production target hosts/URLs, or contents from `artifacts/tasks/`.

## Commits & PRs

- Use Conventional Commits (`feat(scope): ...`, `fix(scope): ...`, `refactor: ...`, `docs: ...`) explaining scope and intent.
- PR descriptions state background, summary of changes, and the exact verification commands run on the final diff.
