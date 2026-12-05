# AgentZ 1.0.85 release notes

Release date: 2026-12-06. See the 1.0.85 entry in `CHANGELOG.md`.

## Added

- `.agentz.yaml` `botz:` section: shared directories, copied files, `setup` and `archive` scripts for member worktrees.
- Approval of those scripts in the room's Worktrees panel, bound to the script text.
- Pending-branch list with explicit Merge and Discard.

## Changed

- Worktree removal detaches shared-directory links first.
- Engine `v0.8.88`.

## Upgrade notes

- Nothing changes for a project without a `botz:` section. No schema change.
- Scripts run through the platform shell (`cmd /C` or `sh -c`) in the worktree with `AGENTZ_PROJECT_DIR`, `AGENTZ_WORKTREE`, `AGENTZ_BRANCH`, `AGENTZ_MEMBER`, `AGENTZ_TODO_ID` set and a 10 minute limit. They run with your user rights, outside the agent tool sandbox, which is why they need your approval; the approval layer used for agent shell calls is not involved.
- Other hosts of the engine (openpiscis, agent-workbench) were not compiled here; hooks are opt-in, so they are unaffected until they call `set_worktree_hooks`. `WorktreeOptions` and `MemorySaveExtras` struct literals from earlier engine releases still need `..Default::default()`.
- Not verified end to end in this release: a real two-member room run (see the checklist).