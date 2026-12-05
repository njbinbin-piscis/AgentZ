# AgentZ 1.0.85 release checklist

2026-12-06. Based on 1.0.84: BotZ worktree setup, approved scripts, pending-branch list (engine v0.8.88).

## Release gate

- [x] Version labels are 1.0.85 across `package.json`, `package-lock.json`, `src-tauri/tauri.conf.json`, `src-tauri/Cargo.toml`, `Cargo.lock`, `README.md`, `README.zh-CN.md`, `RELEASE.md`.
- [x] `CHANGELOG.md`, `docs/upgrade/release-notes-1.0.85.md`, and this checklist updated.
- [x] Vendored engine synced to `v0.8.88` and recorded in `vendor/piscis-engine/AGENTZ-BASELINE.md`.
- [x] `node scripts/upgrade-version-check.mjs`, `node scripts/upgrade-plan.mjs validate`, `GITHUB_REF=refs/tags/v1.0.85 node scripts/upgrade-release-gate.mjs` pass; `npm test -- --run` (567 tests), `npm run build`, `cargo clippy --lib --tests -- -D warnings`, `cargo test --lib` (517 tests) pass; engine `piscis-kernel` tests (560 lib, `pool_worktree` 5 including the hook test, `pool::setup` 4) pass. Not exercised: a real two-member room run with live models; running a real setup script from the app UI.
- [ ] Release workflow for `v1.0.85` (pending tag push).