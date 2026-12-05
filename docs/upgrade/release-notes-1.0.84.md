# AgentZ 1.0.84 release notes

Release date: 2026-12-06. See the 1.0.84 entry in `CHANGELOG.md`.

## Added

- Attempt history per todo in a member's desk.
- Question cards: a member can stop and ask you something; your answer resumes it with the answer.
- Review feedback and messages to a waiting member continue the same todo as a new attempt, in the same session and workspace.

## Changed

- Three crashes or timeouts in a row block the todo instead of retrying again.
- A completion from a replaced attempt is rejected.
- Engine `v0.8.87`.

## Upgrade notes

- Databases gain the `todo_attempts` table on first open; no migration step. A downgrade ignores it.
- Todos that were already `needs_review` before the upgrade have no attempt rows; their history starts with the next run.
- Not verified end to end in this release: a real two-member room run (see the checklist).