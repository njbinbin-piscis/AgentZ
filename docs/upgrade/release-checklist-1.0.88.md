# AgentZ 1.0.88 release checklist

2026-12-07. Based on 1.0.87: BotZ composer completion and history, CodeZ skill count fix (engine v0.8.88).

## Release gate

- [x] Version labels are 1.0.88 across `package.json`, `package-lock.json`, `src-tauri/tauri.conf.json`, `src-tauri/Cargo.toml`, `Cargo.lock`, `README.md`, `README.zh-CN.md`, `RELEASE.md`.
- [x] `CHANGELOG.md`, `docs/upgrade/release-notes-1.0.88.md`, and this checklist updated.
- [x] `node scripts/upgrade-version-check.mjs`, `node scripts/upgrade-plan.mjs validate`, `GITHUB_REF=refs/tags/v1.0.88 node scripts/upgrade-release-gate.mjs` pass; `npm test -- --run` (572 tests) and `npx tsc --noEmit` pass. No Rust source changed since 1.0.85. Not exercised: the composer and skill menu in the running app.
- [ ] Release workflow for `v1.0.88` (pending tag push).