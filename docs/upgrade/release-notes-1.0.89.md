# AgentZ 1.0.89 release notes

Release date: 2026-12-07. See the 1.0.89 entry in `CHANGELOG.md`.

## Added

- CodeZ file tree: click empty space (or `Esc`) to deselect and create files/folders at project root; root empty-space context menu.
- CodeZ file tree: `Shift` range multi-select; drag-and-drop move and `Ctrl`+drag recursive copy (disabled when multi-selection spans multiple directories).
- CodeZ file tree: Cut (`Ctrl+X`), Copy (`Ctrl+C`), Paste (`Ctrl+V`), and **Add to .gitignore** when `git` is installed; localized in English and Chinese.

## Fixed

- Extension host `showTextDocument` now returns an editor object instead of `undefined` (prevents false "Could not open file" warnings from extensions such as PyDev); long text in extension toasts now wraps inside the bubble.
- `DropdownMultiSelect` reports 0 when no options are listed.

## Upgrade notes

- Engine stays at `v0.8.88`, no schema change.
- Includes Rust backend commands (`ide_git_is_installed`, `ide_git_add_to_gitignore`, and `move`/`copy` actions in `ide_file_action`).
- Not verified by running the packaged app: type checking, unit tests (frontend + Rust), and clippy only.
