# AgentZ 1.1.2 release checklist

2026-12-14. Based on 1.1.1: adds provider-grouped multi-model LLM management, `/models` auto-discovery & multi-select, and custom Anthropic-compatible API endpoint support (`anthropic_custom`).

## Release gate

- [x] Version labels are 1.1.2 across `package.json`, `package-lock.json`, `src-tauri/tauri.conf.json`, `src-tauri/Cargo.toml`, `Cargo.lock`, `README.md`, `README.zh-CN.md`, `RELEASE.md`.
- [x] `CHANGELOG.md`, `docs/upgrade/release-notes-1.1.2.md`, and this checklist updated.
- [x] `node scripts/upgrade-version-check.mjs`, `node scripts/upgrade-plan.mjs validate`, and `GITHUB_REF=refs/tags/v1.1.2 node scripts/upgrade-release-gate.mjs` pass.
- [ ] Release workflow for `v1.1.2` (pending tag push).
