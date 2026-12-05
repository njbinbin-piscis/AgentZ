# AgentZ 1.0.83 release notes

Release date: 2026-12-06. See the 1.0.83 entry in `CHANGELOG.md`.

## Fixed

- A BotZ member's later turns on the same todo (review feedback, retry, restart) stay in the member's own git workspace and keep the earlier work. Previously the turn silently ran in the room's checkout.
- Removing a finished workspace works, and a turn that had no workspace never commits your uncommitted changes.

## Changed

- Member workspaces live for the whole todo in `<project>/.agentz-worktrees/botz/` (ignored by git through `.git/info/exclude`).
- A todo that cannot get a workspace is blocked with the reason, not run in your checkout.
- Approve merges into the room's checked-out branch without switching it; conflicts are aborted and reported; the workspace and branch are removed after a merge.
- Review diffs start at the member branch's base commit.

## Added

- Review panel buttons "Open workspace" and "Discard work".

## Upgrade notes

- Engine `v0.8.86`. Hosts that build `MemorySaveExtras` with a struct literal must add `..Default::default()` (documented in the engine `CHANGELOG.md`).
- Existing todos without a recorded base commit fall back to the old `HEAD...branch` diff.
- Worktrees from older versions under `<project>/../.koi-worktrees` are not migrated; they can be removed with `git worktree remove`.