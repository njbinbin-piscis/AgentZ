# AgentZ 1.1.4 release checklist

2026-12-14. Based on 1.1.3: hardens Anthropic/OpenAI SSE stream parsing, adds automatic empty-reply recovery without empty history pollution, fixes `Auto` `max_tokens` (`8192` vs `1024`) and silent-stop reporting across CodeZ, WorkZ, and BotZ (including headless Koi member turns).

## Release gate

- [x] Version labels are 1.1.4 across `package.json`, `package-lock.json`, `src-tauri/tauri.conf.json`, `src-tauri/Cargo.toml`, `Cargo.lock`, `README.md`, `README.zh-CN.md`, `RELEASE.md`.
- [x] `CHANGELOG.md`, `docs/upgrade/release-notes-1.1.4.md`, and this checklist updated.
- [x] `node scripts/upgrade-version-check.mjs`, `node scripts/upgrade-plan.mjs validate`, and `GITHUB_REF=refs/tags/v1.1.4 node scripts/upgrade-release-gate.mjs` pass.
- [ ] Release workflow for `v1.1.4` (pending tag push).
