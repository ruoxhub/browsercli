# Repository Guidelines

Daemon + CLI reverse-engineering and browser automation toolchain (ADR-0006). Edit source files directly. Regenerate `build/` through npm scripts. Update configuration and documentation when the task requires it. Record approved architecture decisions in `docs/adr/`.

## Navigation Pointers

- **Domain language**: Read `GLOSSARY.md` before naming symbols, files, or tests; read relevant ADRs in `docs/adr/` before changing runtime, config, tool registration, or hook ownership. See `docs/agents/domain.md`.
- **Code review standards**: Read `CODING_STANDARDS.md` when reviewing diffs or structuring new modules and tests.
- **GitHub Issues & triage**: `ruoxhub/browsercli` via `gh` CLI. See `docs/agents/issue-tracker.md` and `docs/agents/triage-labels.md`.
- **Public cases & private artifacts**: Keep real cookies, credentials, and task evidence inside `artifacts/tasks/<task-id>/` (untracked); maintain anonymized public examples in `scripts/cases/README.md`.

## Environment & Build Gotchas

- Run `npm run hooks:install` once per clone to enable the versioned type and architecture checks. This sets the repository's `core.hooksPath` to `.githooks`.
- For worktrees, check `npm run check-arch` in the source checkout before fan-out to catch ignored TypeScript files. Install dependencies in a fresh worktree or reuse compatible dependencies. Keep Windows-installed `node_modules` intact in WSL.

## Final Verification Gate

Run the narrowest relevant tests and `npm run verify` on the final diff. In WSL use `npm run verify:wsl` for the TSC build. Both run `verify:checks`. If WSL reports a missing Linux resolver, run `npm run check-format` on the host. For browser changes see `tests/AGENTS.md`.

Prettier checks source, scripts and changed paths against `origin/main` (override with `VERIFY_BASE`). ESLint enforces the per-file rule counts in `eslint-suppressions.json`. After fixing legacy errors, run `npx eslint . --prune-suppressions` and review the reductions.

After pushing, check the Actions run for the exact commit. Report blockers and skipped checks explicitly.
