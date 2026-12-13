# AgentZ 1.1.0 release checklist

2026-12-14. Based on 1.0.89: AgentZ Native Plugin Framework (v1), Linux/macOS `shell` & `code_run` runner/sandbox, and unified 3-tier command & browser permission policy.

## Release gate

- [x] Version labels are 1.1.0 across `package.json`, `package-lock.json`, `src-tauri/tauri.conf.json`, `src-tauri/Cargo.toml`, `Cargo.lock`, `README.md`, `README.zh-CN.md`, `RELEASE.md`.
- [x] `CHANGELOG.md`, `docs/upgrade/release-notes-1.1.0.md`, and this checklist updated.
- [x] `node scripts/upgrade-version-check.mjs`, `node scripts/upgrade-plan.mjs validate`, `GITHUB_REF=refs/tags/v1.1.0 node scripts/upgrade-release-gate.mjs`, `npm run typecheck`, `npm run test:e2e`, `npx vitest run src/i18n/i18n.test.ts src/plugins/nativePlugins.test.tsx`, `piscis-kernel` (`proc::unix_sandbox`, `policy::gate`, `tools::shell`, `tools::code_run`), and `src-tauri` (`runtime::approval`, `commands::agents`, `commands::system_prompt`) unit tests pass.
- [ ] Release workflow for `v1.1.0` (pending tag push).
