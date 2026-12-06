# AgentZ 1.0.86 release checklist

2026-12-06. Based on 1.0.85: BotZ composer pickers and agent quick edit (engine v0.8.88).

## Release gate

- [x] Version labels are 1.0.86 across `package.json`, `package-lock.json`, `src-tauri/tauri.conf.json`, `src-tauri/Cargo.toml`, `Cargo.lock`, `README.md`, `README.zh-CN.md`, `RELEASE.md`.
- [x] `CHANGELOG.md`, `docs/upgrade/release-notes-1.0.86.md`, and this checklist updated.
- [x] `node scripts/upgrade-version-check.mjs`, `node scripts/upgrade-plan.mjs validate`, `GITHUB_REF=refs/tags/v1.0.86 node scripts/upgrade-release-gate.mjs` pass; `npm test -- --run` (568 tests) and `cargo clippy --lib --tests -- -D warnings` pass. No Rust source changed since 1.0.85 (its `cargo test --lib` and `npm run build` results carry over; the release workflow builds again). Not exercised: the pickers in the running app.
- [ ] Release workflow for `v1.0.86` (pending tag push).