# Repository Guidelines

Daemon + CLI reverse-engineering and browser automation toolchain (ADR-0006; no MCP stdio or HTTP server). `build/` is generated output; edit `src/`, `tests/`, and `scripts/` only.

## Navigation Pointers

- **Domain language**: Read `GLOSSARY.md` before naming symbols, files, or tests; read relevant ADRs in `docs/adr/` before changing runtime, config, tool registration, or hook ownership. See `docs/agents/domain.md`.
- **Code review standards**: Read `CODING_STANDARDS.md` when reviewing diffs or structuring new modules and tests.
- **GitHub Issues & triage**: `ruoxhub/browsercli` via `gh` CLI. See `docs/agents/issue-tracker.md` and `docs/agents/triage-labels.md`.
- **Public cases & private artifacts**: Keep real cookies, credentials, and task evidence inside `artifacts/tasks/<task-id>/` (untracked); maintain anonymized public examples in `scripts/cases/README.md`.

## Environment & Build Gotchas

- **WSL over Windows `node_modules`**: `@swc/core` and `eslint` (`unrs-resolver`) lack Linux native bindings on a Windows-installed `node_modules`. Run `npm run verify:wsl` instead of `npm run verify`, leave `node_modules` untouched, and run host-only ESLint via `npm run verify` on the host OS.
- **Architecture invariants**: `npm run check-arch` enforces all layer/boundary rules and zero runtime cycles; see `scripts/check-arch.ts` as the single source of truth.

## Final Verification Gate

Before reporting a code change complete, verify the final diff with the narrowest relevant tests plus:

- `npm run typecheck`
- `npm run check-arch`
- `npm run test:unit` (or `npm run test:unit:dot` for compact output; `npm run verify:wsl` in WSL)
- `npm run check-format` (note host-only ESLint in WSL)

Re-run the same check after the last edit; report blockers explicitly instead of citing pre-edit passes.
