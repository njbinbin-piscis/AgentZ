# AgentZ 1.0.87 release checklist

2026-12-06. Based on 1.0.86: BotZ bot home and panel polish, bot list order (engine v0.8.88).

## Release gate

- [x] Version labels are 1.0.87 across `package.json`, `package-lock.json`, `src-tauri/tauri.conf.json`, `src-tauri/Cargo.toml`, `Cargo.lock`, `README.md`, `README.zh-CN.md`, `RELEASE.md`.
- [x] `CHANGELOG.md`, `docs/upgrade/release-notes-1.0.87.md`, and this checklist updated.
- [x] `node scripts/upgrade-version-check.mjs`, `node scripts/upgrade-plan.mjs validate`, `GITHUB_REF=refs/tags/v1.0.87 node scripts/upgrade-release-gate.mjs` pass; `npm test -- --run` (570 tests) and `npx tsc --noEmit` pass. No Rust source changed since 1.0.85. Not exercised: the restyled screens in the running app.
- [ ] Release workflow for `v1.0.87` (pending tag push).