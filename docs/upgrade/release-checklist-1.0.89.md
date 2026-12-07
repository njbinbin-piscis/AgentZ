# AgentZ 1.0.89 release checklist

2026-12-07. Based on 1.0.88: CodeZ file tree root create, drag-and-drop move/copy, cut/paste, `.gitignore` menu, and extension toast/showTextDocument fix (engine v0.8.88).

## Release gate

- [x] Version labels are 1.0.89 across `package.json`, `package-lock.json`, `src-tauri/tauri.conf.json`, `src-tauri/Cargo.toml`, `Cargo.lock`, `README.md`, `README.zh-CN.md`, `RELEASE.md`.
- [x] `CHANGELOG.md`, `docs/upgrade/release-notes-1.0.89.md`, and this checklist updated.
- [x] `node scripts/upgrade-version-check.mjs`, `node scripts/upgrade-plan.mjs validate`, `GITHUB_REF=refs/tags/v1.0.89 node scripts/upgrade-release-gate.mjs` pass; `npm test -- --run` (578 tests), `npx tsc --noEmit`, `cargo test --lib file_tree_ops_tests` (3 tests), `cargo test --lib path_filter` (9 tests), and `cargo clippy --lib --tests -- -D warnings` pass. Not exercised: the running packaged app.
- [ ] Release workflow for `v1.0.89` (pending tag push).
