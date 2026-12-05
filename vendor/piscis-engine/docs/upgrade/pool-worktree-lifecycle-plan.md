# Pool worktree lifecycle and attempt ledger: change plan and upgrade guide

Status: step 1 (worktree lifecycle) IMPLEMENTED in v0.8.84. Steps 2 and 3 (attempt ledger, setup hooks) are still planned. Design deviations: the per-todo base ref lives in a new side table `todo_worktrees` (KoiTodo is built by struct literal in hosts, so it was not changed), and the options are held by `PoolStore` (`with_worktree_options`) instead of a new parameter, so `execute_todo_turn` keeps its signature.
assessment that has to be accepted before any `piscis-kernel` change is made. When the work lands,
replace "planned" with the real tag and add measured results.

Requested by: AgentZ (BotZ). Target release: `v0.8.84` (additive, opt-in, see "Compatibility rules").

## Why the engine has to change

AgentZ reviewed how `piscis-kernel/src/pool` handles git worktrees against the open-source Orca
IDE (`stablyai/orca`) and found these defects in the current code. They were found by reading the
code; the first one has not been reproduced by a test yet. Writing that test is the first step of
the work.

| # | Where | Finding |
|---|---|---|
| 1 | `pool/coordinator.rs` `execute_todo_turn_inner`, `pool/git.rs` `setup_worktree` / `cleanup_worktree` | A worktree is created at the start of every turn and removed at its end. The branch `koi/<name>-<todo8>` survives. A second turn for the same todo (retry, review "changes requested") runs `git worktree add <dir> -b <same branch>`, which git refuses because the branch exists. `setup_worktree` returns `None` and the coordinator silently runs in `project_dir`. Isolation is lost without any signal. |
| 2 | `pool/git.rs` `setup_worktree` | Worktrees live in `<project_dir>/../.koi-worktrees/`, outside the project. There is no base ref: the branch starts at whatever HEAD the user has checked out. |
| 3 | `pool/git.rs` `merge_koi_branches` | Runs `git checkout main` (then `master`) inside the user's own checkout and merges there. Base branch is hard-coded. |
| 4 | `pool/git.rs` | No dependency sharing, no copy of ignored files such as `.env`, no setup or archive hook. |
| 5 | `store/db.rs` `koi_todos` | A retry or a re-run has no identity of its own. A late report from an old run cannot be told apart from the current run. |

## Change inventory: which repository owns what

### In piscis-engine (shared by every host)

| ID | Change | Files | Default behaviour for hosts that change nothing |
|---|---|---|---|
| E1 | Reuse an existing branch: if `koi/...` already exists, attach the worktree to it (`git worktree add <dir> <branch>`) instead of `-b`. Pure bug fix. | `pool/git.rs` | Fixed for everyone. Same branch name, same directory rule. |
| E2 | `setup_worktree` returns a reason on failure; the coordinator records it on the todo and posts a pool message. Silent fallback to `project_dir` stays available through a config switch. | `pool/git.rs`, `pool/coordinator.rs` | Fallback stays on, so behaviour is unchanged. The new message is the only visible difference. |
| E3 | `CoordinatorConfig.worktree_lifetime`: `PerTurn` (today) or `PerTodo` (keep the worktree until the todo is merged or discarded). | `pool/coordinator.rs` | `PerTurn`. |
| E4 | `CoordinatorConfig.worktree_root` (optional path) and per-todo `base_ref`. | `pool/git.rs`, `pool/coordinator.rs`, `store/db.rs` | Today's location and HEAD. |
| E5 | Integration merge in a dedicated worktree instead of `checkout main` in the user's checkout. Old `merge_koi_branches` keeps its signature and behaviour. A new function is added next to it. | `pool/git.rs`, `pool/services.rs` | Old function is still what existing callers get. |
| E6 | Attempt ledger: new table `todo_attempts` and optional `attempt_id` on `complete_todo` and heartbeat. A report with an `attempt_id` that is not the current attempt is rejected. A report without one is accepted exactly as today. | `store/db.rs`, `pool/model.rs`, `tools/pool_org.rs` | Not enforced when the caller sends no `attempt_id`. |
| E7 | Optional stale-base gate before dispatch (threshold, off by default). | `pool/coordinator.rs` | Off. |
| E8 | Optional worktree setup: shared directories, files to copy, setup and archive hooks. The engine exposes a `WorktreeSetup` value and a hook trait; the host decides whether and how a script may run. The engine never executes a script on its own. | `pool/git.rs` | No setup, no hooks. |
| E9 | New pool tool action `ask` (blocking question, optional options list) and optional `summary` / `files_modified` fields on `complete_todo`. | `tools/pool_org.rs`, `tools/pool_chat.rs` | Tools gain optional fields only. |

### In the AgentZ repository (host only, never goes upstream)

| ID | Change | Files |
|---|---|---|
| A1 | Choose `PerTodo`, `worktree_root`, stale-base threshold and the isolation-failure policy when it builds `CoordinatorConfig` | `src-tauri/src/runtime/patrol.rs`, `runtime/workflow.rs` |
| A2 | Review, merge, PR, "open workspace" and user-takeover commands; send review feedback as a follow-up attempt | `src-tauri/src/commands/botz.rs`, `src/services/tauri/botz.ts` |
| A3 | `.agentz.yaml` parsing and the approval-layer implementation of the setup hook | `src-tauri/src/commands/botz.rs`, `src-tauri/src/runtime/approval.rs` |
| A4 | Add the worktree root to the protected-path allow list | `src-tauri/src/path_filter.rs`, `commands/ide.rs` |
| A5 | UI: attempt history, blocked-on-question card, workspace comment and unread marker, pending-branch list | `src/workspaces/botz/*` |
| A6 | Coordinator hints for `ask` and the report contract | `src-tauri/src/commands/system_prompt.rs` |

AgentZ keeps its own local overlays in `vendor/piscis-engine` (see `AGENTZ-BASELINE.md`). The E-items
above are meant to be upstreamed, so they must not depend on those overlays.

## Compatibility assessment for other hosts

Known consumers of `piscis-kernel` according to the pin comments in `RobotZ/Cargo.toml` and
`AgentZ/CHANGELOG.md`: `openpiscis`, `AgentZ`, `agent-workbench` and, through its optional
`piscis-kernel` feature, `RobotZ`. Only `AgentZ` and `RobotZ` are checked out on this machine, so the
other hosts have NOT been compiled against the change. Their owners must run the checklist below.

| Surface | Risk | Mitigation in the change |
|---|---|---|
| Database | `koi_todos` gains columns and `todo_attempts` is a new table. Existing migration style is `ALTER TABLE ... ADD COLUMN` and `CREATE TABLE IF NOT EXISTS` in `store/db.rs` `migrate_with`. An older engine opening the same file ignores the new columns and table. | Additive only. No rename, no drop, no type change, no NOT NULL without default. A downgrade keeps working but loses attempt data. |
| Public Rust API | `CoordinatorConfig` gains fields. A host that builds it with a struct literal stops compiling. | Hosts in this workspace use `CoordinatorConfig::default()` (AgentZ does in `patrol.rs` and `workflow.rs`). Before the release, check whether the struct is `#[non_exhaustive]`; if not, either add it in this release and document the break, or add the fields through a builder. Do not ship until this is decided. |
| `pool::git` functions | `setup_worktree` and `merge_koi_branches` are `pub`. | Existing signatures stay. New behaviour goes into new functions. |
| Events | New `PoolEvent` variants break a host that matches exhaustively, and break frontends that deserialize a tagged enum strictly. | List every new variant in the release notes. If any are needed, add them last in the enum and tell hosts to add a wildcard arm. Prefer reusing `MessageAppended` for the first release. |
| Tool schema | `complete_todo` and `pool_org` get new optional fields and a new `ask` action. Every host's models see the new schema. | Optional fields only. `ask` is registered only when the host enables it, so other hosts keep their current tool list. |
| Behaviour | E1 changes what happens on a second turn for the same todo (isolated instead of silently shared). | This is a fix, but call it out. A host that relied on the silent fallback must set the fallback switch. |

## Upgrade steps for another host

1. Read this document and the `CHANGELOG.md` entry for the release.
2. Bump the pin to the new tag. Run your own build. Fix any `CoordinatorConfig` literal.
3. If you match on `PoolEvent` exhaustively, add a wildcard arm.
4. Run the existing pool flow once on a copy of a real project database. Confirm the file still
   opens in the previous engine version (downgrade check).
5. Decide per feature whether to opt in: `worktree_lifetime = PerTodo`, `worktree_root`,
   stale-base threshold, `ask`. Defaults keep today's behaviour except E1 and the new failure message.
6. If you need the old silent fallback, set the isolation-failure switch (E2).

## Release procedure on the engine side

1. Implement behind the defaults above, starting with a failing test for finding 1.
2. `cargo test -p piscis-core -p piscis-kernel -p piscis-cli --lib --bins`, plus
   `piscis-kernel/tests/pool_services.rs`, and the clippy command from `README.md`.
3. Add tests for: branch reuse on a second turn; worktree kept across turns under `PerTodo`;
   fallback off produces a blocked todo with a reason; stale `attempt_id` rejected and missing
   `attempt_id` accepted; migration on a database created by the previous tag.
4. Update `CHANGELOG.md`, replace this plan's status line, tag `v0.8.84`.
5. Sync the same change into `AgentZ/vendor/piscis-engine`, record it in `AGENTZ-BASELINE.md`,
   bump the AgentZ pin.

## Open questions

- `CoordinatorConfig` is NOT `#[non_exhaustive]` (checked in `pool/coordinator.rs`), so adding fields
  breaks any host that builds it with a struct literal. Decide between a builder / separate
  `WorktreeOptions` value passed alongside the config (no break) and a documented breaking release.
  The first is preferred.
- Which hosts besides AgentZ use the pool at all? Pool callers in this checkout:
  `AgentZ/src-tauri/src/runtime/patrol.rs`, `runtime/workflow.rs`, `commands/botz.rs`.
- Is the shared `todo_attempts` table acceptable for hosts that never write attempts?

## Status of step 2 (attempt ledger)

Implemented in v0.8.87: see the 0.8.87 entry in CHANGELOG.md for the table, the `attempt_id` check, the circuit breaker, `ask` and the stale-base guard. Hosts opt in to `ask` with `builtin_tool_enabled["pool_org_ask"]`; everything else is on by default and only adds rows and prompt lines.
