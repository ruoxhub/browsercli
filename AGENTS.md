# Repository Guidelines

Daemon + CLI reverse-engineering and browser automation toolchain (ADR-0006; no MCP stdio or HTTP server). `build/` is generated output; edit `src/`, `tests/`, and `scripts/` only.

## Navigation Pointers

- **Domain language**: Read `GLOSSARY.md` before naming symbols, files, or tests; read relevant ADRs in `docs/adr/` before changing runtime, config, tool registration, or hook ownership. See `docs/agents/domain.md`.
- **Code review standards**: Read `CODING_STANDARDS.md` when reviewing diffs or structuring new modules and tests.
- **GitHub Issues & triage**: `ruoxhub/browsercli` via `gh` CLI. See `docs/agents/issue-tracker.md` and `docs/agents/triage-labels.md`.
- **Public cases & private artifacts**: Keep real cookies, credentials, and task evidence inside `artifacts/tasks/<task-id>/` (untracked); maintain anonymized public examples in `scripts/cases/README.md`.

## Environment & Build Gotchas

- **WSL over Windows `node_modules`**: When working in WSL on a Windows-installed `node_modules`, `@swc/core` and `eslint` (`unrs-resolver`) lack Linux native bindings. Use `npm run build:tsc` + `npm run test:unit:no-build` and `npx prettier --check`, and keep `node_modules` untouched (run full `npm run verify` on the host OS).
- **Architecture invariants**: `npm run check-arch` enforces L0/L1 purity, zero runtime cycles, ADR-0008 singleton bans, one-way `cli -> ipc`, and no cross-tool imports.

## Final Verification Gate

Before reporting a code change complete, verify the final diff with the narrowest relevant tests plus:
- `npm run typecheck`
- `npm run check-arch`
- `npm run test:unit` (or `npm run build:tsc && npm run test:unit:no-build` in WSL)
- `npm run check-format` (or `npx prettier --check` in WSL, noting any host-only ESLint check)

Re-run the same check after the last edit; report blockers explicitly instead of citing pre-edit passes.
