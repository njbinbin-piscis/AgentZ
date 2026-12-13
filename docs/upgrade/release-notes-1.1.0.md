# AgentZ 1.1.0 release notes

Release date: 2026-12-14. See the 1.1.0 entry in `CHANGELOG.md`.

## Added

- **AgentZ Native Plugin Framework (v1):** `.azpkg` plugin installation/lifecycle commands, scoped permission proxy, worker job runner, Declarative `ViewSpec` renderer & validator, isolated `acquireAgentZPluginApi()` Webview host, dual Canvas/Declarative/Monaco editor support in CodeZ, plugin SDK typings (`packages/agentz-plugin-sdk`), `scripts/pack-azpkg.mjs`, and `examples/plugins/dep-mapper`.
- **Linux and macOS command execution & OS sandbox:** `shell` and `code_run` now execute foreground and background commands on Linux and macOS via `proc_unix_sandbox`:
  - `strict`: Linux `bubblewrap (bwrap)` or macOS Seatbelt (`sandbox-exec`) with no network and workspace-only writes (fails closed if unavailable).
  - `balanced`: current user with network access, `cwd` pinned to `workspace_root`, `setsid`/`killpg` process-group management, and timeout-to-background handoff.
  - `dev`: no OS sandbox, unrestricted `cwd`, full local execution.
- **Tiered browser permission policy:** Shared `BrowserActionRisk` (`ReadOnly` / `Interactive` / `HighRisk`) across `PolicyGate`, `GuardedBrowserTool`, and `ApprovalHooks`. Read-only observations auto-approve in `balanced`, while `eval_js`, cookie operations, and `download_file` require explicit approval (denied in `strict`, auto-allowed in `dev`).

## Fixed

- Removed the unconditional non-Windows foreground refusal in `shell` and `code_run`.
- Routed `code_run` through `PolicyGate::check_command` and the `confirm_shell` flag.
- Unified `eval_js`, cookie operations, `download_file`, and out-of-workspace path handling across `strict`, `balanced`, and `dev` modes.
- Updated cross-platform tool descriptions, system prompt security guidance, catalog hints, and `en`/`zh` Settings strings.

## Upgrade notes

- Minor version bump (`1.0.89` → `1.1.0`) for the Native Plugin Framework v1 and cross-platform command/permission architecture.
- On Linux, `strict` mode requires `bubblewrap` (`bwrap`) installed on `PATH`; `balanced` and `dev` modes work out of the box without `bwrap`.
- Local verification covers release gate scripts, frontend Vitest/e2e & TypeScript checks, and Rust unit tests on Windows; Linux/macOS packaging runs in GitHub Actions release workflow.
