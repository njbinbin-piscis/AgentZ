# AgentZ 1.0.83 release checklist

2026-12-06. Based on 1.0.82: BotZ worktree lifecycle (engine v0.8.86), merge without switching the user's branch, review panel workspace actions.

## Release gate

- [x] Version labels are 1.0.83 across `package.json`, `package-lock.json`, `src-tauri/tauri.conf.json`, `src-tauri/Cargo.toml`, `Cargo.lock`, `README.md`, `README.zh-CN.md`, `RELEASE.md`.
- [x] `CHANGELOG.md`, `docs/upgrade/release-notes-1.0.83.md`, and this checklist updated.
- [x] Vendored engine synced to `v0.8.86` and recorded in `vendor/piscis-engine/AGENTZ-BASELINE.md`.
- [x] `node scripts/upgrade-version-check.mjs`, `node scripts/upgrade-plan.mjs validate`, `GITHUB_REF=refs/tags/v1.0.83 node scripts/upgrade-release-gate.mjs` pass; `npm test -- --run` (566 tests), `npm run build`, `cargo clippy --lib --tests -- -D warnings`, `cargo test --lib` (514 + 3 new tests) pass; engine suite (`piscis-kernel` 553 lib tests, `pool_worktree` 4, `pool_services` 8) passes.
- [ ] Release workflow for `v1.0.83` (pending tag push).