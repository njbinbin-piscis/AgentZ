# AgentZ 1.0.84 release checklist

2026-12-06. Based on 1.0.83: BotZ attempt ledger, ask cards, follow-up attempts (engine v0.8.87).

## Release gate

- [x] Version labels are 1.0.84 across `package.json`, `package-lock.json`, `src-tauri/tauri.conf.json`, `src-tauri/Cargo.toml`, `Cargo.lock`, `README.md`, `README.zh-CN.md`, `RELEASE.md`.
- [x] `CHANGELOG.md`, `docs/upgrade/release-notes-1.0.84.md`, and this checklist updated.
- [x] Vendored engine synced to `v0.8.87` and recorded in `vendor/piscis-engine/AGENTZ-BASELINE.md`.
- [x] `node scripts/upgrade-version-check.mjs`, `node scripts/upgrade-plan.mjs validate`, `GITHUB_REF=refs/tags/v1.0.84 node scripts/upgrade-release-gate.mjs` pass; `npm test -- --run` (567 tests), `npm run build`, `cargo clippy --lib --tests -- -D warnings`, `cargo test --lib` (514 tests) pass; engine `piscis-kernel` tests (556 lib, `pool_attempts` 6, `pool_worktree` 4, `pool_services` 8) pass. Not exercised: a real two-member room run with live models.
- [ ] Release workflow for `v1.0.84` (pending tag push).