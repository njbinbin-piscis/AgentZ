# AgentZ 1.1.3 release checklist

2026-12-14. Based on 1.1.2: fixes platform-specific Open VSX `.vsix` selection (`rust-analyzer` on Linux/macOS/Windows), restores Unix executable permissions on `.vsix` extraction, and fixes workspace CI lint/clippy checks.

## Release gate

- [x] Version labels are 1.1.3 across `package.json`, `package-lock.json`, `src-tauri/tauri.conf.json`, `src-tauri/Cargo.toml`, `Cargo.lock`, `README.md`, `README.zh-CN.md`, `RELEASE.md`.
- [x] `CHANGELOG.md`, `docs/upgrade/release-notes-1.1.3.md`, and this checklist updated.
- [x] `node scripts/upgrade-version-check.mjs`, `node scripts/upgrade-plan.mjs validate`, and `GITHUB_REF=refs/tags/v1.1.3 node scripts/upgrade-release-gate.mjs` pass.
- [ ] Release workflow for `v1.1.3` (pending tag push).
