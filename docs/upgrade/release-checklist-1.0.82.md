# AgentZ 1.0.82 release checklist

2026-11-30. Based on 1.0.81: VS Code extension ecosystem compatibility (soft-compat, TextMate/languages/icon themes, custom editors, extended language/editor/workspace APIs, OS keychain secrets).

## Release gate

- [x] Version labels are 1.0.82 across `package.json`, `package-lock.json`, `src-tauri/tauri.conf.json`, `src-tauri/Cargo.toml`, `Cargo.lock`, `README.md`, `README.zh-CN.md`, `RELEASE.md`.
- [x] `CHANGELOG.md`, `docs/upgrade/release-notes-1.0.82.md`, and this checklist updated.
- [x] `node scripts/upgrade-version-check.mjs`, `node scripts/upgrade-plan.mjs validate`, and `GITHUB_REF=refs/tags/v1.0.82 node scripts/upgrade-release-gate.mjs` pass.
- [x] `npm test -- --run` (566 tests), `npm run build`, `npm --prefix extension-host run smoke` (66 assertions), and `cargo check --manifest-path src-tauri/Cargo.toml --lib --tests` pass.
- [ ] Release workflow for `v1.0.82` (pending tag push).
