# AgentZ 1.0.86 release notes

Release date: 2026-12-06. See the 1.0.86 entry in `CHANGELOG.md`.

## Added

- Model, skills and tools pickers in a BotZ member's composer, saved to the agent; "Edit agent" shortcut.
- Model and skills pickers for the coordinator.

## Upgrade notes

- No engine change (still `v0.8.88`), no schema change.
- The tools picker edits enabled tools, not the sub-agent `tool_allowlist`.
- Not verified by running the app: the pickers were checked by type checking and unit tests only.