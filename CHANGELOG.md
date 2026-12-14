# Changelog

All notable changes to AgentZ are documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [1.1.4] - 2026-12-14

### Fixed

- **Hardened Anthropic & OpenAI SSE streaming parsers.** Rewrote `ClaudeClient` and `OpenAiClient` SSE parsing to buffer raw bytes split on `b'\n'` (UTF-8 chunk-split safe, supporting both `\r\n\r\n` and `\n\n`, `data:` with or without trailing space, and EOF line flush), detect inline SSE `"error"` payloads, fail on undrained tool-call buffers or premature empty EOF (classified as `UpstreamTransient` for automatic retry), and filter empty messages / merge consecutive same-role messages in Anthropic requests.
- **Automatic empty-reply recovery without polluting history.** `AgentLoop` now automatically retries up to 2 times when a model terminates a turn with empty text and no tool calls (clean retry first, then continuation nudge), emits localized `empty_reply_retry` / `empty_reply_exhausted` notices, and never persists empty `assistant: ""` messages into session history.
- **Auto `max_tokens` default & silent-stop UI visibility across WorkZ and BotZ.** Fixed `Auto` (`0`) `max_tokens` being clamped down to `1024` in both `resolve_llm_runtime` and headless BotZ Koi turns (`run_piscis_turn_cancellable`, now defaulting to `8192`), forwarded `ClientOptions` (`temperature`/`top_p`/`thinking`) to headless BotZ turns, stopped persisting empty tool-only rows into headless session history, fixed post-`tool_result` `empty_reply` detection and WorkZ `liveRef` toast race, and wired `agent_final` (`empty_reply` / `error`) and `agent_event` (`notice` / `error`) notifications into BotZ `RoomView` and `BotHomePage`.

## [1.1.3] - 2026-12-14

### Fixed

- **Platform-specific Open VSX extension downloads (`rust-analyzer`, etc.).** Added the `vsix_target_platform` backend command (`linux-x64`, `linux-arm64`, `linux-armhf`, `alpine-x64`, `alpine-arm64`, `darwin-x64`, `darwin-arm64`, `win32-x64`, `win32-arm64`) and updated `openVsxMeta`, `openVsxDownloadUrl`, `openVsxVersions`, and `openVsxPickCompatible` to prefer `downloads[targetPlatform]` (with platform-endpoint fallback) instead of downloading server-less `universal` `.vsix` bundles.
- **Unix `.vsix` executable permission preservation & clean reinstall.** `install_from_archive` now restores zip `unix_mode` permission bits on Linux/macOS (and marks extracted ELF, Mach-O, and `#!` binaries executable when mode metadata is missing) and removes prior installed versions of the same `publisher.name` extension before unpacking.
- **Workspace lint & clippy cleanliness.** Ignored nested `**/dist/**` plugin bundles in `eslint.config.js` and resolved `clippy::unnecessary_sort_by` and `clippy::derivable_impls` warnings across the workspace.

## [1.1.2] - 2026-12-14

### Added

- **Provider-grouped multi-model LLM management.** Settings now groups configured models into per-provider cards by `(provider, normalized base_url)` with one shared provider type, base URL, and API key per card, while remaining 100% backward-compatible with existing `llm_providers` configs and backend secret-reference isolation. Newly enabled sibling models automatically inherit the provider's saved API key on the backend without echoing secrets to the UI.
- **`/models` auto-discovery and multi-select picker.** Added the `llm_fetch_models` Tauri command supporting OpenAI-compatible (`GET <base>/models`), Anthropic-compatible (`GET <base>/v1/models`), and Ollama (`{ models: [...] }`) payloads, reusing saved backend secret references when available. Both provider cards and the main model form include an inline searchable `/models` picker with batch select/unselect and manual model ID fallback.
- **Custom Anthropic-compatible API endpoints (`anthropic_custom`).** Added a dedicated `anthropic_custom` provider preset and enabled custom `base_url` editing for both `anthropic` and `anthropic_custom` across desktop settings, key storage, and the remote LLM proxy (including `/v1/messages` URL normalization).

## [1.1.1] - 2026-12-14

### Fixed

- **Linux and macOS release compilation.** Wrapped the completed result in `UnixManagedResult::Completed(...)` inside `proc_unix_sandbox.rs` and gated `use std::path::PathBuf;` under `#[cfg(windows)]` in `code_run.rs` so Linux (x86_64/aarch64) and macOS (aarch64/Universal) release bundles build cleanly under `-D warnings`.

## [1.1.0] - 2026-12-14

### Added

- **AgentZ Native Plugin Framework (v1).** Added `.azpkg` package lifecycle (`native_plugin_install`, `list`, `set_enabled`, `uninstall`, permission proxy, and worker job runner), declarative `ViewSpec` schema + validator + renderer, isolated `acquireAgentZPluginApi()` Webview host with CSP/message verification, dual Canvas / Declarative / Monaco custom editor integration in CodeZ, SDK typings (`packages/agentz-plugin-sdk`), packager (`scripts/pack-azpkg.mjs`), and the `dep-mapper` sample plugin (`examples/plugins/dep-mapper`).
- **Linux and macOS command runner & OS sandbox (`proc_unix_sandbox`).** Enabled foreground and background `shell` (`/bin/sh`, `bash`, `zsh`) and `code_run` execution on Linux and macOS across all three security levels: `strict` runs under Linux `bubblewrap (bwrap)` or macOS Seatbelt (`/usr/bin/sandbox-exec`) with no network and workspace-only writes (failing closed if unavailable); `balanced` runs as the current user with `cwd` pinned to `workspace_root`, `setsid`/`killpg` process-group management, and timeout-to-background promotion; `dev` disables the OS sandbox completely with unrestricted `cwd`.
- **Browser action risk tiering.** Added shared `BrowserActionRisk` classification (`ReadOnly`, `Interactive`, `HighRisk`) across `PolicyGate`, `GuardedBrowserTool`, and `ApprovalHooks`. In `balanced` mode, read-only browser observations (`snapshot`, `screenshot`, `get_url`, etc.) auto-approve without prompt spam while high-risk actions (`eval_js`, cookie operations, `download_file`) require explicit confirmation (not silently bypassed by a broad `browser` allowlist entry).

### Fixed

- **Linux/macOS foreground `shell` and `code_run` refusal.** Removed the blanket non-Windows refusal that blocked foreground commands even in `balanced` and `dev` modes.
- **Unified permission policy consistency.** Routed `code_run` through `PolicyGate::check_command` and `confirm_shell`; aligned `eval_js`, browser cookie operations (`get_cookies`, `set_cookie`, `clear_cookies`), `download_file`, and out-of-workspace paths across `strict` (deny), `balanced` (warn/confirm), and `dev` (allow, no sandbox, retaining only irreversible destructive-command confirmation).
- **Cross-platform tool descriptions, system prompt, and Settings copy.** Updated `shell`/`code_run` schemas, `command_security_section`, builtin tool catalog hints, and `en`/`zh` i18n copy to accurately describe Windows AppContainer, Linux bubblewrap, macOS Seatbelt, browser `eval_js`/cookie rules, and unsandboxed `dev` mode.

## [1.0.89] - 2026-12-07

### Added

- **CodeZ file tree root creation and empty-space deselection.** Clicking empty space outside tree nodes (or pressing `Esc`) clears the selection; clicking New File or New Folder with no selection creates the entry at the project root. Right-clicking empty space opens a project-root context menu (New File, New Folder, Paste, Refresh).
- **CodeZ file tree multi-select and drag-and-drop.** Added `Shift` range multi-selection alongside `Ctrl/Cmd` multi-selection. Dragging files or folders moves them (recursively for directories); holding `Ctrl` copies them (recursively for directories, auto-renaming collisions). Drag-and-drop is disabled when a multi-selection spans multiple directories.
- **CodeZ file tree context menu and `.gitignore`.** Added Cut (`Ctrl+X`), Copy (`Ctrl+C`), and Paste (`Ctrl+V`) to the context menu and keyboard shortcuts. When `git` is detected as installed, added **Add to .gitignore** (supports single and multi-selected files and directories, deduplicates existing rules, and updates explorer ignore matching for nested directory rules). All new UI strings are internationalized (`en`, `zh`).

### Fixed

- **Extension host `showTextDocument` false warning and toast overflow.** `vscode.window.showTextDocument` now returns a wrapped text editor instead of `undefined`, eliminating spurious "Could not open file" warnings from extensions such as PyDev. Long paths in extension notification toasts now wrap within the bubble instead of overflowing.
- **Skill count edge case.** When no skills are listed yet, `DropdownMultiSelect` computes a count of 0 rather than displaying a remembered selection count.

## [1.0.88] - 2026-12-07

### Added

- **BotZ composer completion and history.** The BotZ input completes `@` (room members, plus `@codebase` and `@graph` for the coordinator and the bot home page) and `/` commands (coordinator and bot home page), with ↑/↓ and Enter/Tab, and recalls earlier messages with ↑/↓ at the start or end of the text, like CodeZ and WorkZ. History is kept per room coordinator, per room member desk and per bot. A message that starts with `/` is sent as typed so the command expands, which means that turn skips the coordinator preamble or the bot's memory preamble.

### Fixed

- **Skill count in CodeZ.** The skills menu counted remembered selections that are no longer installed (for example after a skill was removed or renamed, restored with a session), so it showed `· 1` with nothing checked and `· 2` with one checked. The menu now counts only listed skills, and CodeZ drops selections that are not installed.
## [1.0.87] - 2026-12-06

### Changed

- **Bot home page** uses the same composer as rooms (model, skills and tools pickers, edit-agent shortcut) and the same Markdown and tool-trace transcript, including while a reply is streaming.
- **Side panels** of the bot home and the room drawer were restyled: cards for memory, budget and routines, a budget meter, pill-style drawer tabs, bubble messages.
- **Bot list** is ordered by the latest conversation in each bot's home thread, newest first; bots that never talked keep their order after the others.
## [1.0.86] - 2026-12-06

### Added

- **BotZ composer pickers.** A member's desk now has model, skills and tools pickers in the composer, bound to the agent behind that member: changes are saved to the agent itself (the same manifest the resource panel edits) and apply from the member's next turn. An "Edit agent" button opens the agent editor in the resource library; the pickers refresh when it closes.
- The coordinator's composer has model and skills pickers, remembered for BotZ and sent with each coordinator turn.

### Notes

- The tools picker edits the agent's enabled tools (`tools`). The agent's `tool_allowlist` still only restricts the agent when it runs as a delegated sub-agent, not as a room member; it is edited in the agent editor.
## [1.0.85] - 2026-12-06

### Added

- **Project worktree setup.** A `botz:` section in `<project>/.agentz.yaml` lists `shared_dirs` (git-ignored directories such as `node_modules`, linked into each member worktree with a symlink or junction), `copy_files` (git-ignored files such as `.env`, copied) and optional `setup` and `archive` scripts. Absolute paths, `..`, paths inside `.git` and tracked files are refused.
- **Scripts need your approval.** The `setup` script runs once in a new worktree and `archive` runs before a kept worktree is removed, but only after you approve the exact text in the room's Worktrees panel. Editing a script revokes the approval. Approvals are stored in the app's own configuration, not in the project, so a member cannot approve its own script. A failing or unapproved setup removes the new worktree, blocks the todo with the reason and does not start the member.
- **Worktrees panel in the room.** Lists the setup (with the Approve button) and every branch that still holds unmerged work: commit count, last activity and subject, workspace size. Merge and Discard are explicit actions; nothing is deleted automatically.
- Engine `v0.8.88`.

### Changed

- Removing a worktree detaches shared-directory links first, so the project's own `node_modules` can never be deleted through a worktree.
## [1.0.84] - 2026-12-06

### Added

- **BotZ attempt history.** Selecting a todo in a member's desk lists every run of it (outcome, time, summary, files changed). Backed by the engine's attempt ledger (`v0.8.87`).
- **Members can ask you a question.** A member that cannot continue stops and asks (`pool_org` action `ask`); the room shows the question as a card with the member's answer choices and a free-text field. Your answer resumes the same member, in the same session and workspace, with the answer as input.
- **Follow-up attempts.** "Request changes" in the review panel and a message to a member whose todo is waiting (blocked or in review) now continue the same todo as a new attempt instead of rewriting the description and queueing a new run.

### Changed

- A member that crashes or times out three times in a row on a todo is blocked with a notice instead of being retried again. A member that finishes and reports a problem is not counted.
- `complete_todo` from a member names its attempt; a completion from an attempt that has been replaced is rejected and cannot close the todo.
- Engine pin advanced to `v0.8.87`.

### Not included

- The engine's stale-base guard (`stale_base_threshold`) is available but left off in AgentZ; a member working from an old base is not blocked.
## [1.0.83] - 2026-12-06

### Fixed

- **BotZ: a member's second turn on the same todo no longer loses its isolated workspace.** After a review round, a retry or a restart the member's git branch already existed, `git worktree add -b` refused it, and the turn silently ran inside the room's own checkout. Worktree removal also always failed (git ran from a directory that is not a repository), and when no worktree could be created the end-of-turn commit swept the user's uncommitted changes into a commit. Engine `v0.8.86` fixes all three.

### Changed

- **BotZ member workspaces live for the whole todo** under `<project>/.agentz-worktrees/botz/<member>-<todo>` and are listed in `.git/info/exclude`. "Request changes" keeps the same workspace and branch, so a member continues its earlier work instead of starting over.
- **A todo that cannot get an isolated workspace is blocked with the reason** instead of writing into the user's checkout. Repositories without a commit, and folders that are not repositories, keep working as before.
- **Approve merges without switching your branch.** The member branch is merged into the branch the room has checked out (in place, or in a temporary worktree when another branch is the target); conflicts are aborted and reported. After a successful merge the workspace and branch are removed.
- The review diff starts at the commit the member branch was created from, so it shows only the member's work after the room moved on.
- Engine pin advanced to `v0.8.86` (carries the earlier `fix/p0-collab-audit` work: dependency resolution, review gate, merge safety, crash recovery, memory tier schema).

### Added

- **Review panel: "Open workspace" and "Discard work".** Discard removes the workspace and branch and cancels the todo, after a confirmation.
## [1.0.82] - 2026-11-30

### Added

- **VS Code extension ecosystem compatibility (`1.105.0` host API surface).**
  - Soft-compatibility for `engines.vscode` mismatches (warns instead of hard-blocking; only unsupported proposed APIs hard-block), missing `vscode.*` API warning proxy reporting, and Open VSX compatible-version fallback on install.
  - Declarative `contributes.languages`, `contributes.grammars` (TextMate tokenization via `vscode-textmate` + bundled `vscode-oniguruma` WASM with Monaco theme scope mapping), and `contributes.iconThemes` (persisted file icon theme picker + reactive explorer icons).
  - Custom editors (`contributes.customEditors` + `registerCustomEditorProvider`) rendered inside `FileViewer` with binary-file tab opening, absolute path resolution, and webview disposal on unmount/close.
  - Broadened `vscode.*` APIs: `TypeDefinition`, `Implementation`, `Rename`, `FoldingRange`, `CodeLens`, `DocumentLink`, `DocumentRangeFormatting`, `DocumentSemanticTokens`, `InlayHints`, `ColorProvider`, `OnTypeFormatting`, `WorkspaceSymbol`, `setLanguageConfiguration`, `getLanguages` / `setTextDocumentLanguage`, `registerTextDocumentContentProvider`, `registerFileSystemProvider`, `workspace.applyEdit` (open models + disk fallback), file lifecycle events (`onDidSave/WillSave/Create/Delete/Rename`), `TextEditor.edit` / `insertSnippet` / `setDecorations` / `revealRange`, `window.tabGroups`, `registerWebviewViewProvider`, `showOpenDialog` / `showSaveDialog`, and OS keychain-backed `ExtensionContext.secrets` (`ext_secret_get`/`set`/`delete` via DPAPI / Keychain / Secret Service).

### Fixed

- **Extension host `window` namespace getters were frozen at load time.** Switched `windowNs` construction from object spread to `Object.defineProperties`, keeping `activeTextEditor`, `visibleTextEditors`, `terminals`, and `activeTerminal` live.
- **Tauri CSP allows WebAssembly instantiation (`'wasm-unsafe-eval'`).** Enables packaged builds to load `onig.wasm` for TextMate syntax highlighting without CSP errors.

## [1.0.81] - 2026-11-28

### Fixed

- **Built-in browser hung ~30s then showed `Navigation failed.`** `chromiumoxide`'s `Page::goto` waits for the main frame and every child iframe to fire `load`. A hanging image, iframe, or analytics beacon timed out the navigate. Navigation now uses `location.assign` plus a bounded interactive/complete poll (shared in `robotz-browser`), so slow subresources no longer fail the open. Chat link clicks open the browser panel immediately; Tauri errors keep the full cause chain.

### Changed

- **`robotz-browser` advanced to v0.1.15** (vendored): `navigate` / `new_tab` share `nav::navigate_until_interactive`.
## [1.0.80] - 2026-11-27

### Fixed

- **Dead loops were warned but never ended.** Identical unchanged tool calls now escalate before the next LLM request: warn (3rd), refuse that call (4th), end the turn with a handoff note (5th). A novel call or result resets the ladder. Poll/wait-like calls wait for eight unchanged results; rotating read-only re-reads stay with the read guard.
- **Loop reminders were never recognized.** `is_system_reminder_text` matched `[系统提示]` while the loop wrote `[系统提醒]`, so reminders stayed in the request and counted as user turns.
- **Repeated tool rounds reinforced the loop in the request view.** Consecutive identical calls collapse to one real result (with a repetition note); refusals and intervening reminders are dropped before the model sees them. Stored history is untouched.

### Changed

- **Kernel pin advanced to piscis-engine v0.8.80.**

## [1.0.79] - 2026-11-27

### Fixed

- **Git panel stayed dirty after the agent committed.** It only loaded status on open; it now reloads whenever the workspace republishes git status (turn end, watcher, commit).
- **Discard buttons looked like refresh.** The `↺` glyph on discard/discard-all is now a trash icon; the real refresh control remains the header `↻`.
- **Pending Changes drawer entries survived a commit.** When a reviewed file goes from dirty to clean in git, its pending journal entry is auto-kept so the drawer clears.

## [1.0.78] - 2026-11-26

### Added

- **Diff tab for pending agent changes.** Clicking a change in the Changes panel shows the pre-edit baseline from the file journal against the current disk content (no git needed); new/deleted files are shown as all-added/all-removed.
- **Chat edit card opens a diff.** Clicking the file name on a `+N -N` card opens that edit as a diff tab (falls back to opening the file where no diff tab exists).

### Changed

- **Kernel pin advanced to piscis-engine v0.8.79.**

## [1.0.77] - 2026-11-25

### Fixed

- **A stream cut mid tool call failed the whole turn.** "stream ended with N undrained tool call(s)" matched the generic `protocol_error` rule and was never retried. It is a dropped connection with nothing executed, so it is now classified as a transient upstream failure and retried on the same model with backoff.
- **Opening an unpreviewable file landed in the Documents folder (Windows).** The path was handed to `explorer` with mixed separators. `open_path` now normalizes the path and uses `ShellExecuteW`, so the file opens in its registered program; when no program is registered the file is revealed in its folder with the file selected (macOS: same fallback when `open` fails).

### Changed

- **Kernel pin advanced to piscis-engine v0.8.78.**
## [1.0.76] - 2026-11-23

### Fixed

- **Files dragged in from outside the project lost their path.** The composer reduced any path outside the project to a bare file name, so the agent could not find the file. Such files now keep their absolute path (also for files picked with the attach button); a sibling directory sharing the project path prefix is no longer mistaken for inside the project, and Windows drive paths compare case-insensitively.
- **"Open in file manager" opened the default folder (Windows).** The reveal command passed `/select,"path"` with manual quotes, which Rust escapes, so explorer ignored it. Folders are now opened directly and files are selected with an unquoted `/select,path`; macOS opens folders directly and reveals files with `open -R`.
## [1.0.75] - 2026-11-22

### Fixed

- **`file_search` grep with a file as `path` no longer fails.** The agent repeatedly passed a file path to a directory-only search and burned rounds on the error. Grep now searches that file directly (parent directory with `include` = its name) and says so in the result; glob still reports the error with usage help.

### Changed

- **Read-only streak reminders repeat and escalate.** Previously only the 25th and 50th consecutive read-only call drew a reminder, phrased as an open question the agent could acknowledge and ignore (or turn into a question to the user). Now a reminder comes every 25 calls: the first leaves room to keep exploring, later ones require one concrete action (run a draft, update the plan, or conclude) and tell the agent not to ask the user. Still advisory; nothing is blocked.
- **Kernel pin advanced to piscis-engine v0.8.77.**
## [1.0.74] - 2026-11-22

### Fixed

- **Agent could not finish long research tasks.** The 75-call explore-only hard pause added in 1.0.73 is removed: legitimate tasks read far more than 75 distinct files. The 25/50 read-only reminders stay, as do the identical-call and unchanged re-read guards.

### Changed

- **Resolved-turn noise no longer reaches the model.** Once the user sends a newer request, earlier turns' correctable failures, loop-detector / read-guard blocks and `[系统提醒]` nudges are dropped from the request view (stored history is unchanged). Reminders no longer count as turn boundaries.
- **Correctable tool errors carry detailed help.** `ToolResult::usage_err` / `correctable_err` mark call-shape errors; environment errors stay plain and are never pruned. After the same tool later succeeds, the failed round and its help are dropped. `file_search` has a minimal description with its detailed usage returned only on a malformed call; `file_read` and `file_edit` call errors are marked.
- **Per-tool call statistics.** `tool_stats` counts ok / correctable / blocked / environment outcomes, recovery after a correctable failure and each tool's minimal-definition size, persisted to `tool-stats.json` in the app data dir and readable through the `tool_stats_snapshot` command. Used to decide which tool descriptions can be shortened safely.
- **Kernel pin advanced to piscis-engine v0.8.76.**
## [1.0.73] - 2026-11-21

### Fixed

- **Agent no longer loops on `file_search` / `file_read` through warnings (#37).** The loop detector now blocks after one ignored warning (stale warnings clear when the agent changes approach), and an explore-only streak of 75 consecutive read-only calls pauses the run even when every read is new. The pause message is streak-specific.
- **`file_search` / `file_read` return actionable feedback.** Grep and glob report truncation and what was searched (files scanned, binary/oversize skips, definitive no-match); results are in deterministic order. `file_read` errors on an offset past EOF and caps large files read without `limit` at 400 lines with a continuation hint. Demoted tool receipts keep the line range and a search summary.
- **`code_run` shell-mismatch false positives.** Cmdlet markers inside quoted text and here-string detection no longer reject valid commands.

### Changed

- **Kernel pin advanced to piscis-engine v0.8.75** (carries the AgentZ overlay sync and the fixes above).
## [1.0.72] - 2026-11-20

### Fixed

- **Agent self-inspection of `.agentz/` no longer needs approval (#28).** Reading the repo's own memory/plans/screenshots under `.agentz/` was gated like an outside-workspace path while shell could reach it anyway — an inconsistent security posture. The approval whitelist now allows read-only agent self-inspection paths, with tests.
- **`code_run` fails fast on PowerShell syntax instead of a silent exit 255 (#29).** cmd.exe cannot parse PowerShell constructs or multi-line `python -c`; the tool now detects these before launch and returns an actionable hint (use the shell tool / a script file) instead of an unexplained instant failure.
- **`file_search` grep explains look-around regex errors (#30).** The regex crate does not support look-around; a bare engine error is now accompanied by a rewrite hint.
- **Browser stays observable and cancellable while a navigate holds the gate (#31).** Read-only panel polling falls back to the cached frame, `close` no longer depends on the page lock, and a busy error names the lock holder instead of a raw "browser is busy".
- **`memory_store search` finds notes on near-miss queries (#34).** Search falls back to shared-token matching when the exact phrase misses, so synonym mismatches ("提交方式" vs "推送方式") no longer return nothing.
- **`git stash drop/clear` gets an inspect-then-confirm path (#35).** The destructive-command warning now names the exact inspection commands (`git stash list`, `git stash show -p <stash>`) so the confirmation is an informed decision, and the headless refusal carries that guidance instead of a bare "no one is available to confirm". Confirmation remains mandatory in every mode.
- **Embedded browser recovers after a page closes itself (#36).** `window.close()`/crashed tabs left a dead Page handle cached in robotz; `url()` reads the frame cache and stayed Ok, so every later CDP action failed with "set viewport failed". `get_or_create_page` now probes tracked handles with a real CDP round-trip and recreates dead pages. Verified by live Chromium regression tests (red→green).

### Changed

- CI emits clippy/test failures as check-run annotations (private-repo job logs/artifacts need auth), and vendored robotz crates inherit the workspace lint policy again (`[lints] workspace = true` restored).

## [1.0.71] - 2026-11-18

### Fixed

- **Links in the built-in browser could not be clicked (#27).** The panel is a screenshot + CDP view; same-tab links worked, but `target="_blank"` links and `window.open` created a new Chromium target that nothing owned, so the panel kept showing the old page and every such link looked dead. RobotZ is now vendored (`vendor/robotz`, workspace patch) with `tracked_pages` / `live_pages` / `register_page`; after each forwarded click the host adopts unowned popup targets as `{session}#popup-{targetId}` tabs, switches to the newest one and applies the panel viewport. Chromium's own initial tab (`chrome://new-tab-page`, `about:blank`) is excluded. The panel retries adoption for ~2.4 s so slow-loading popups are picked up. Verified by a live Chromium regression test (red before the fix, green after).

### Changed

- Stop-flow test harness installs a complete in-memory `Storage` stub (a partial `localStorage` stub from an imported module lacked `clear()` and broke the test in isolation runs).

## [1.0.70] - 2026-11-16

### Fixed

- **"Install" in an extension's recommendation popup did nothing.** `workbench.extensions.search` / `workbench.extensions.installExtension` were not implemented, so extensions such as Python (PyDev) could not offer to install their debugger. Given an extension id, the host now installs it from Open VSX, reports progress or the error as a toast, and restarts the extension host.
- **Extension host sometimes not running after a restart.** A cold-start timeout left the host dead until an extension was toggled by hand. Local start now waits 30 s (was 15 s) and retries up to three times.
- **Linux: settings could not be saved with "Linux credential collection is locked".** The Secret Service adapter refused to show any prompt. A locked default collection is now unlocked through the desktop's own keyring dialog. Not yet verified on a real Linux desktop.

## [1.0.69] - 2026-11-16

### Fixed

- **App freezes and "Git approval identity timed out" in long sessions.** Every `Database::open` re-ran the legacy-data repair (O(memories x kois)) and several write-locking cleanup statements. The background-task panel polls every 5 s while a task runs, and session lists and per-turn state open the database too, so overlapping calls saturated the runtime and fought for the SQLite write lock (`database is locked`). That left the UI spinning, the typed message unsaved, background tasks impossible to stop, and the window slow to close. The repair now runs once per database file per process.
- **A network blip no longer ends a long turn.** Connect, TLS-handshake and DNS failures (`client error (Connect) | tls handshake eof`) were classified as unknown and not retried; they are now transient and retried with backoff.
- **Turn failures show the real cause.** `agent turn failed` now includes the full error chain (previously only `failed to append user message`) and is written to the log.

## [1.0.68] - 2026-11-16

### Fixed

- **chat_ui choices can be selected (#23).** Option lists are normalized on both sides (malformed options no longer render as dead rows), `options` is required in the schema, and switching wizard steps keeps values already entered.
- **Fork menu is no longer clipped (#24).** The menu renders in a portal with fixed positioning and flips when there is no room below.
- **Immediate Stop winds down cleanly (#25).** Read-only tools are abandoned without counting as failures, write tools get an 8 s grace, a checkpoint is written before cancelling, the session returns to idle, and the UI shows a "stopping" state and a `cancelled` tool state.
- **Context compaction no longer loops or loses the goal (#26).** The compaction target is tied to the trigger line, idle compaction is guarded with a cooldown, a failed summary falls back to a deterministic one that pins the user's request and the files already read, previews and summary limits are larger, repeated re-reads of unchanged files are detected and paused, and the host history budget subtracts the measured static overhead.
- **Todo panel "Clear" now sticks (#8).** It cancels the unfinished items in the stored plan (`cancel_open_items`; the plan stays writable), so they no longer return next turn. An `in_progress` item of a task that is not running shows "Not finished" without a spinner.
- **Kernel notices are shown.** `notice` events (static-overhead warning, fallback model, paused read loop, corrected tool call) were dropped by CodeZ and WorkZ; they now appear as a toast, localized by code.

### Changed

- Context ring can show above 100% and reports how the last compaction ended.

## [1.0.67] - 2026-11-13

### Added

- **Context-usage ring updates during tool execution.** The kernel now re-emits `ContextUsage` after each tool batch (shared `emit_context_usage` helper, post-compaction request view), so the ring tracks context growth inside a long tool run instead of freezing at the iteration-start snapshot until the next LLM call. Regression test: `context_usage_reemitted_after_tool_batch`.

### Fixed

- **Stop responds immediately.** Clicking Stop in CodeZ / WorkZ / BotZ now flips the UI out of the running state and drops unflushed stream deltas at once, instead of waiting seconds-to-tens-of-seconds for the backend to unwind; authoritative `agent_final` / send-resolution still reconciles state.
- **Stop during startup is honored before the first model call.** The kernel agent loop checks the cancel flag on entry, so a Stop clicked right after sending no longer triggers the first LLM request.
- **Cancel grace is tiered per tool.** New `Tool::observes_cancel()`: tools that tear themselves down (shell) keep the 8s cooperative grace; tools that ignore cancel are dropped after 1s, so a blocked tool can no longer hold a user Stop for the full 8s window.
- **Queued-message editing can remove image chips.** The chip remove button was gated on `!busy`, but editing a queued message happens exactly while a turn is running, so images could not be deleted (pasting replaced them instead). Chips belong to the next draft; removal now works while busy. Regression tests in `ChatComposer.test.tsx`.
- **Context ring label never exceeds 100%.** The stroke was capped at 100% but the label printed the uncapped estimate (e.g. 123%), desynchronizing ring and label. The label now uses the capped percentage; the true estimate stays in the tooltip. Regression tests in `ContextUsageRing.test.tsx`.
- **Opening or switching a conversation lands on the newest message.** `useStickToBottom` accepts a `resetKey` (session / task / pool / bot id) and re-pins on change; the CodeZ message list resets its lazy window per session; IM panel, collab board feed, pool activity feed and bot home adopt the same behavior. A bot without a home session no longer shows the previous bot's transcript.

---

## [1.0.66] - 2026-11-13

### Added

- **App-wide right-click menus; the browser context menu is suppressed.** Shared `ContextMenu` (viewport-clamped, keyboard navigation, danger styling) with semantic menus for chat messages (copy / fork / restore), code blocks (copy / copy-as-Markdown), tool calls & edit cards (copy / open file), session lists & project groups (open / copy / delete), collaboration board cards, terminal (copy / paste / select-all / send-to-chat / clear), and the embedded browser canvas (back / forward / reload / copy URL / screenshot). Inputs, links and images get cut/copy/paste/select-all, open/copy-link and copy-image (data-URI images copied as PNG). Monaco keeps its native menu. Menus build lazily at right-click time. Full audit: `docs/context-menu-audit.md`.

### Fixed

- **Changes-panel icon buttons showed literal "?"** — the toolbar refresh and per-file undo/keep glyphs had been corrupted to ASCII question marks; replaced with inline SVG icons (refresh / undo / keep-check) plus aria-labels and hover/disabled styling, with a regression test.
- **File-edit card "Open File" works** — the `agentz-open-file` event had no listener; now bridged to the editor's open-file path.
- **Terminal right-click without a selection** shows a proper menu instead of the browser menu.
- **Defensive theme storage** — localStorage absent/non-functional no longer crashes the render.

## [1.0.65] - 2026-11-12

### Fixed

- **Interactive forms keep selections while the agent streams** — the card no longer resets radio/text choices on every streaming chunk (options appeared unclickable). Regression tests added.
- **Koi team reliability.** Transient turn failures (timeout / connection / 5xx) auto-retry with backoff (default 2, configurable) instead of blocking the board; the classifier now recognizes "timed out". The patrol watchdog cancels live turns before resetting stale todos (no double dispatch), all dispatchers share one process-wide Koi runtime, and `wait_koi_turn` outcomes are re-readable. The board gains a Needs review column plus 15s reconciliation polling; stale busy member badges heal on read. Patrol now covers every team mode, restarts on pool resume and project restore, uses a real staleness threshold at startup (kernel refuses unconditional resets), and stays alive for paused pools. Workflow nodes default to a 600s task timeout.
- **Built-in browser recovers from a dead Chromium process** — page acquisition drops the stale handle and relaunches once instead of hanging until IDE restart.
- **Desktop User-Agent for agent-only browser sessions** — headless sessions no longer leak `HeadlessChrome` and get mobile/bot-gated layouts.

### Changed

- **Kernel pin advanced to piscis-engine v0.8.74** (authored by AgentZ); AgentZ added as a contributor (`.mailmap` + README).
- **Agent tooling hardening:** `shell` accepts `timeout_secs`/`timeout_ms` (Windows max 600s) and keeps real exit codes under PowerShell stderr; tool-output spill files are readable; `web_fetch` gains `raw` for long-line payloads; `file_edit` handles mixed-EOL files; `plan_write` aggregates validation errors and points to the Build panel; `file_diff` documents full-replacement semantics; LSP/devenv distinguish missing rustup components and probe npm global/project-local installs.

## [1.0.64] - 2026-11-11

### Added

- **Project hooks now run.** `beforeAgentTurn` (stdout goes into the system prompt), `beforeFileEdit` (non-zero exit blocks the edit and tells the model why), `afterFileEdit` and `afterAgentTurn` (side effects). 10 s timeout, fail open, `AGENTZ_*` environment variables. File-edit hooks cover `file_write` and `file_edit` only.
- **Built-in browser text selection:** live drag highlight, double-click word, triple-click paragraph, Ctrl/Cmd+A, Ctrl/Cmd+C.
- **Built-in browser tab close button.** Closing the active tab switches to another; closing the last one shuts the browser down.

### Changed

- **Bundled agents, skills, commands and project templates aligned with AgentZ.** Third-party wording replaced, descriptions are plain text, inapplicable entries removed (32 skills, 21 agents, 110 commands). Existing installs migrate once; only bundled items are touched and replaced ones go to `preinstall-retired/`.
- New `hook-development` skill and "Lifecycle Hooks" project template.

## [1.0.63] - 2026-11-08

## Changed

- **No more silent data loss.** Every action that destroys work now asks first, says what will be lost, and keeps a recoverable copy.
  - Undoing an agent turn or the review panel's pending changes backs the current files up to `.agentz/rollback-backups/` first. If the backup fails, nothing is changed.
  - Deleting a session saves the whole conversation to `.agentz/deleted-sessions/` first.
  - Restoring a checkpoint ("restore to here") saves the conversation first and asks separately whether to revert the latest turn's file edits.
  - Deleting a file or folder in the file tree moves it to `.agentz/trash/`; rename no longer overwrites an existing target and new files no longer overwrite existing ones.
  - Git discard keeps your changes under `refs/agentz/discard/<stamp>` (recover with `git stash apply`); untracked files go to trash.
  - Dangerous agent shell commands (for example `rm -rf`, `git reset --hard`) need confirmation, and are refused when there is no way to ask.
  - Clearing notifications, clearing IM history and rolling back app changes ask first. Clearing IM history now reports failures.
- **WorkZ: the "restore task snapshot" button is removed.** It replaced all files with the pre-task state in one click. WorkZ now has the same "fork" and "restore to here" per reply as CodeZ; restore always asks and backs up first.

## Fixed

- **Plan items no longer land between finished ones.** When the agent re-sent the whole plan, a new step could be placed in the middle of completed steps. New steps now always go after the last finished step; reordering unfinished steps still works.
- WorkZ interactive forms (`chat_ui`) were re-checked: each stays in its own message, and only a form with no message of its own appears at the bottom. Covered by tests.

## [1.0.62] - 2026-11-08

### Fixed

- **WorkZ no longer unlocks the input while a session is still running.** After a reload or switching tasks, WorkZ follows the backend's running state. Messages sent meanwhile wait in a queue list that can insert, steer, edit, or delete them, like CodeZ.
- **Stop works per session.** Cancel can target a session id, so stopping one session cannot hit another. BotZ chats and bot homes wait behind a held session gate instead of showing the raw lock error.
- **Steering a queued message no longer stalls.** If the turn ends while the steer is in flight, the message now starts as the next turn.
- **Answers that mention a `<think>` tag keep their text.** Only an unclosed tag at the very start counts as an unfinished thought.
- **A turn that ends with no answer says so.** The UI shows a notice when the model produced only reasoning.
- **A sub-agent always hands back something.** If the direct "write the report now" request fails, its last output is returned, labelled as unverified. Thinking and tool steps that never finished are settled instead of staying "running".
- **Browser tab switching is validated.** A session can only switch to tabs it opened, a failed switch keeps the old tab, closed sessions release their surface and URL records, and a panel lists only its own tabs.
- **Smaller fixes.** Queue re-keying merges instead of overwriting, a poisoned browser lock no longer panics every later call, and two tests left stale by earlier releases were corrected.
## [1.0.61] - 2026-11-07

### Fixed

- **A sub-agent that only thinks no longer ends the task.** A thinking-only reply is not the report. The loop continues and asks the model to call tools or write the conclusion.
- **The expanded sub-agent card shows the work in progress.** Each thinking round and tool call appears on the card while it runs, and the header names the current step.
- **Browser tabs stay on the surface that opened them.** CodeZ, WorkZ, and BotZ no longer share one Chromium page. The panel can list and switch its own tabs, and a screenshot poll no longer blocks navigation.
- **Command tools describe the security level that is actually on.** Strict, balanced, and dev are named in the prompt and in timeout or cancel messages. Dev mode no longer reports an AppContainer failure when the sandbox is off.
- **PowerShell scripts are written with a UTF-8 BOM.** `file_write` and `file_edit` add the BOM to `.ps1`, `.psm1`, and `.psd1`, so Windows PowerShell 5.1 does not read them as the system ANSI code page.

## [1.0.60] - 2026-11-07

### Fixed

- **A timed-out CodeZ form stays where it was asked.** `chat_ui` no longer remains pinned under the whole session after it expires. The form collapses into the reply at the question, and later text and tool calls render below it.

## [1.0.59] - 2026-11-07

### Fixed

- **Queued message buttons stay visible on hover.** Hover tints the background and the icon. Delete turns red. Interrupt, steer, and edit turn light blue, including on the light theme.

### Changed

- **More interface text follows the selected language.** Search toggles, code copy, inline edit, recovered drafts, test runs, permission cards, the debugger, notebooks, notifications, and extension empty states now have English and Chinese strings.

## [1.0.58] - 2026-11-06

### Fixed

- **macOS installers build again.** GitHub retired the `macos-14` runner, and the 1.0.55–1.0.57 macOS jobs were cancelled before any step ran. Release builds now use `macos-15`.

## [1.0.57] - 2026-11-06

### Fixed

- **Restored data of the wrong type no longer blanks the window.** Checkboxes, tags, assistant pickers, text fields, form blocks, options, and buttons are coerced before render. A saved boolean, number, or object is no longer passed to `includes`, `map`, or `trim`. Markdown class names and link URLs are treated as strings. Dropdowns, tag pickers, and team member lists use the same guards.

## [1.0.56] - 2026-11-06

### Fixed

- **Restoring an old project no longer blanks the window.** A file that was left in preview and cannot be rendered opens as source instead, with a short notice. If restore still crashes the window, a recovery screen can reopen the same project without the previously open files.

## [1.0.55] - 2026-11-06

### Changed

- **The repository wiki control lives in CodeZ.** The title-bar wiki icon moved to the right side of the CodeZ path bar. Code map, overview, deep wiki, memory, and the knowledge graph still run against the CodeZ project.

## [1.0.54] - 2026-11-05

### Added

- **The CodeZ folder lives in CodeZ.** The path, recent folders, close button, and local/remote badge moved from the main title bar to the top of CodeZ. WorkZ and BotZ keep their own directories.
- **Open another AgentZ window.** A title-bar button starts a second process. It does not reopen the project the current window already has.
- **A BotZ office can drop a member and change its directory.** Each bot card and each desk can remove that bot. The join-office control stays visible after two memberships. The office toolbar can pick a new working directory; the board then follows that folder.

## [1.0.53] - 2026-11-05

### Added

- **A queued CodeZ message can be edited and put back.** The pencil returns it to the composer. Enter inserts it next to the neighbors that are still waiting, so messages that already entered the iteration do not leave it behind newer ones.
- **The composer button can queue a follow-up without stopping.** While a turn is running and the composer is empty, the button stays Stop and keeps spinning. Once there is text or an attachment it becomes Send, the ring stays, and a click adds the draft to the queue. The composer then clears and the button is Stop again.

## [1.0.52] - 2026-11-05

### Added

- **Queued CodeZ messages can jump the line or steer the next iteration.** While a turn is running, each queued message has two actions besides delete: stop the current iteration and send that message now, or leave the iteration running and insert the text as guidance for the next iteration (`系统提示——用户给出以下引导请关注：…`). An image stays queued, because guidance is text only.
- **Remote processes can call the model through AgentZ.** The remote server exposes a loopback OpenAI-compatible endpoint and points `OPENAI_BASE_URL` / `ANTHROPIC_BASE_URL` at it when those variables are unset. The desktop attaches the configured API key and calls the provider. Keys stay on this machine. Proxied calls are non-streaming.

### Fixed

- **Agent turns no longer panic on a multi-byte character boundary.** Truncating a coding brief, evaluating a workflow comparison, or cutting a long tool-output line no longer slices inside a character such as `线` (`end byte index … is not a char boundary`).
- **A checkout change in the same directory no longer stalls the task.** A new tool call follows the current HEAD. A command already waiting for approval is not started against the new checkout; the error says to retry that tool. Switching the task to a different directory is still refused. A managed worktree remains usable when its branch name drifts, as long as the checkout is still a worktree of the same repository.

## [1.0.51] - 2026-11-04

### Added

- **BotZ is documented as a third mode.** The README describes bots, routines, offices and how a coordinator splits work onto the board.
- **The office layout can be resized.** The board collapses and its height can be dragged; cards scroll inside each column. Member desks scroll on their own when they overflow. The chat pane width can be dragged, and both sizes are remembered per office.
- **An observation tab for handoffs.** The chat pane has Chat and Watch tabs. Watch lists pool messages in time order and highlights `@mentions`. Typing `@` in the composer offers member names. The composer uses the same rounded input as CodeZ and WorkZ.

## [1.0.50] - 2026-11-04

### Fixed

- **Linux and macOS release builds compile again.** `code_run` diagnosis helpers were unused outside Windows, and `-D warnings` failed those jobs for 1.0.49, so GitHub only published the Windows installers. The helpers now compile for Windows and for tests.
- **Engine pin is piscis-engine `v0.8.73`.** The same tool-guidance changes are tagged upstream. The installer still builds the vendored copy.

## [1.0.49] - 2026-11-03

### Added

- **Remote preview through the built-in browser.** While a remote project is open, listening ports (already up, and ones that appear later) are forwarded to this machine. Opening `localhost` or `127.0.0.1` in the built-in browser uses that forward, including when the local port number differs.
- **Debug on a Linux remote.** Python uses the remote virtualenv. Delve and js-debug listen on the remote loopback and the IDE connects through a port forward. js-debug is uploaded to the remote and run with the remote Node.

### Fixed

- **Opening a file in a remote project.** An absolute `/home/...` path is kept on the remote machine instead of being appended to the workspace. A doubled workspace root is collapsed before the file is read, and a missing file reports which machine answered.
- **The plan Build card goes away when you keep talking.** Sending another message, or pressing Cancel, closes the card without starting the plan. Build still runs the plan.
- **Tool guidance matches what the tools accept.** `file_list` and `file_search` say their path is a directory. `code_run` no longer tells you to `pip install` when `python -m` was given a file path, and on Windows it points PowerShell syntax at the shell tool. Command examples are not written as if every platform were Windows. Skills are no longer described as files the agent should read outside the workspace.

### Changed

- **Remote targets.** Linux remotes are supported (a bundled Node is uploaded when the target has none). macOS remotes need Node 18 or newer already installed. A native Windows remote is refused, with a pointer to WSL or a Linux host. Extensions whose native binaries do not match the remote are left installed locally and are not copied.

## [1.0.48] - 2026-11-03

### Added

- **Debugging Python, Go and Node.js in CodeZ.** The debug panel now has a launch configuration picker and a start button. Configurations come from `.vscode/launch.json` (comments and trailing commas allowed) and from auto-detected templates: Flask, FastAPI, Django and the current file for Python; the main package, current file and package tests for Go; the package entry and current file for Node.js. Python uses the project virtualenv, Go uses Delve (`dlv`), and Node.js uses js-debug, downloaded once on first use.
- **A fuller debug session.** Breakpoints added or removed while running take effect immediately, stopping opens the file and highlights the line, variables expand, watch expressions re-evaluate on every stop, and the debug console evaluates expressions in the paused frame.
- **The agent can set up debugging.** Environment checks now report `debugpy` (probed with the project virtualenv) and `dlv` as optional tools, with install commands. When the user wants to debug and one is missing, the agent installs it with the user's confirmation. Node.js debugging needs only `node`; the IDE downloads its debugger.

### Fixed

- **Debug adapters that speak over TCP.** Delve and js-debug listen on a port instead of stdio. The debug channel now connects to such adapters and accepts the extra per-target connections js-debug opens, without weakening the existing session isolation.

## [1.0.47] - 2026-11-03

### Fixed

- **`call_fish` sub-agents no longer time out at 150 s.** `call_fish` did not declare its own timeout, so the engine's 150 s tool cap cut off any Fish run that took longer, while `delegate` and `task` were fine. It now uses the sub-agent's own deadline (default 900 s) and returns partial findings on expiry.

## [1.0.46] - 2026-11-03

### Fixed

- **Clicking a link no longer blanks the UI.** Links in agent output used to navigate the whole webview to the target page. They are now intercepted: web addresses open in the built-in browser, project files open in the previewer, and file types the previewer cannot show (Office, archives, installers, media, folders) open with the system default program. BotZ, which has no built-in browser, opens web links in the system browser and files with the system default program. Binary files opened from CodeZ now also fall back to the system program.

## [1.0.45] - 2026-11-02

### Added

- **Chat forms stay in the conversation.** A `chat_ui` form now sits where the agent asked it and scrolls with the messages. Once answered or timed out it turns gray and read-only, showing what was submitted (or that nobody answered). Restored history shows the same grayed forms instead of nothing, and they cannot trigger actions.

### Fixed

- **Timed-out forms are removed for real.** `chat_ui` and `chat_ui_listen` were cut off by the engine's 150 s tool limit although they wait up to 5 minutes, so the form lingered. They now own their deadline, and a failed call retires its form immediately.
- **Forms survive switching sessions.** Switching away from a running session and back no longer drops a form the agent is still waiting on; it is restored so you do not wait out the timeout.
- **No "settings saved" toast on window focus.** Regaining focus reloads settings silently; the toast only appears after a real save.

## [1.0.44] - 2026-11-02

### Fixed

- **Timed-out chat forms no longer stay pinned.** When `chat_ui` gave up waiting for an answer (5 minutes) and the agent continued with defaults, the form stayed at the bottom of the conversation. It is now retired at the deadline; a new listen request restarts the wait.

## [1.0.43] - 2026-11-02

### Added

- **Open HTML in the built-in browser.** The HTML file toolbar has an *Open in browser* button that loads the file over `file://` in the built-in browser tab, with full scripts, storage and network.

### Fixed

- **Sub-agents fall back to the parent model.** A sub-agent whose own model (agent setting or global flash model) cannot run, for example because its API key expired, is retried once on the model the parent turn is using. This only happens before it has used a tool or edited a file.

## [1.0.42] - 2026-11-02

### Fixed

- **Scripts run in HTML file previews.** The HTML preview in the editor and the agent file preview used a sandbox without `allow-scripts`, so page JavaScript never ran. Previews now run scripts in an isolated origin: no access to the app, no network requests, no form posts. `localStorage` and external CDN scripts are not available there.

## [1.0.41] - 2026-11-02

### Added

- **OpenCode Go provider.** Pick *OpenCode Go* in Settings → Models; the endpoint is built in, so only the API key is needed. Requests carry a stable `x-opencode-session` for the conversation and an AgentZ user agent, which OpenCode requires (it returned 400 `MissingSessionID` otherwise). A model set up earlier as a custom OpenAI-compatible endpoint must be switched to this provider.
- **Clear notifications.** The notifications dropdown has a Clear button next to Refresh.

### Fixed

- **One project per AgentZ window.** Opening a project that another running instance already has open is refused with a message, instead of two windows sharing one project's state.
- **Background tasks survive a second instance.** A second window no longer marks the first window's running background tasks as interrupted or takes over their continuations; each running task holds an OS-level lease.
- **Workspace state is not wiped by other windows.** `workspace.json` is written atomically, and a window without a project no longer erases the last-opened project unless the user explicitly closed it.
- **Concurrent settings saves.** `config.json` writes take a cross-process lock. Saving a form that another window changed in the meantime is refused, and the latest values are reloaded. Settings also refresh when the window regains focus.
- **SQLite busy errors across instances.** The kernel database and `index.db` wait up to 5 s for a lock instead of failing immediately (engine `Database::open` sets `busy_timeout`).
- **Duplicate notifications.** A run retried several times showed one notification per attempt. The dropdown now shows one row per task, the unread count counts tasks, and opening a row marks all of that task's notices read.
- **Notification strings are translated.** The dropdown title, the bell tooltip, the Refresh, Clear, loading and empty texts are localized.

## [1.0.40] - 2026-11-02

### Added

- **Setting: auto-continue while plan todos are open.** Settings → Agent has a new toggle, on by default. Off means the turn ends whenever the model stops, even with unfinished todos.
- **Fork from here offers two modes.** The checkpoint button opens a themed menu: *Copy context only* (the recent window the model still sees) or *Copy full history* (every message before the checkpoint).

### Fixed

- **The agent kept going after asking the user to decide.** The unfinished-todo reminder no longer fires when the reply asks a question or waits for approval. The reminder cap (2) now applies per turn; tool calls no longer reset it. The reminder itself tells the model to ask and stop when the next step needs the user.
- **Forked sessions lost history.** Forking read only the newest 1000 rows and copied text only. It now copies every message with tool calls, tool results, turn index and attachments. Forking the whole chat also carries over the rolling summary and state frame.

## [1.0.39] - 2026-11-01

### Fixed

- **`file_search` treated a file path as an empty search.** `path` must be a directory. Passing a file now returns `Path is not a directory` instead of `No matches` or `No files found`. The tool description says to pass the parent directory and set `include` to the file name, or use `file_read`.

## [1.0.38] - 2026-11-01

### Fixed

- **Popups used the same background as the panel behind them.** Menus, the session list, task and todo cards, and dialogs now share one slightly lighter popup background.
- **`file_list` with `dirs_only` reported a directory of files as empty.** A readable directory with no subdirectories now says there are no subdirectories and that the file count is unknown. A failed directory read is an error.
- **Closing AgentZ dropped the remote server without notice.** A connected remote agentz-server is asked to stop its own processes before the SSH session is closed.

### Changed

- **Background tasks are listed from both CodeZ and WorkZ.** The CodeZ chat header list is gone. The same popover opens upward from the CodeZ status bar and from the WorkZ task bar. Each row is labeled with the mode that started it (CodeZ, WorkZ, WorkZ team, or collaborator), and opening the owning session stays in that mode.
- **Remote `shell` and `code_run` accept `background=true`.** The process is started on the remote host and registered in the same task list, including output, readiness, and stop.

## [1.0.37] - 2026-11-01

### Fixed

- **Parallel sessions shared one browser page.** Each chat session now has its own Chromium tab. The CodeZ panel and that session's `browser` tool both drive it, so another session cannot navigate or click it. Closing the browser tab closes only that session's page. WorkZ can open the same browser in the right-hand preview; a task's agent uses that task's page, separate from CodeZ.
- **Task notifications did not say which chat they belonged to.** Each notice now includes the session title and the latest assistant reply.

### Changed

- **BotZ "join room" uses the in-app dropdown** instead of the native select, matching the other menus.

## [1.0.36] - 2026-10-31

### Fixed

- **Background-task notices showed up in the assistant's reply.** A task becoming ready or finishing mid-turn is injected as a user message, so the model narrated it ("this notice is a receipt for the service being ready"). The notice now says it is an automatic system notice: never acknowledge, quote or explain it, and ignore it when it is irrelevant to the current request.

## [1.0.35] - 2026-10-31

### Fixed

- **Background-task continuations always ran on the main model.** A continuation now uses the model, agent and skills the user last set in that session instead of the global default.
- **Model selection was shared across sessions.** Each Code session remembers its own model, agent and skills and restores them on switch; new sessions inherit the current selection. Changing the selection without sending is synced to the host too (`chat_set_session_profile`).

## [1.0.34] - 2026-10-29

### Fixed

- **Sub-agents (`delegate` / `task`) were killed after 150 s.** The agent loop's generic per-tool timeout fired long before the sub-agent's own deadline (240 s read-only, 900 s writable), discarding all partial findings. Tools that manage their own deadline are now only bounded by the absolute 1-hour cap.
- **Sub-agents returned "no findings" when they spent every step on tool calls.** The host now asks once more, with the sub-agent's own task brief and gathered tool results (trimmed to the model's budget), for a findings report.
- **Tool-call bubbles vanished after stopping a turn and sending a new message.** Live tool steps were only shown on the last message and were cleared when the next turn started; the interrupted bubble was never reloaded when a follow-up was queued. Steps are now pinned to their bubble and the history is always reloaded.

### Added

- **Sub-agent iteration and timeout settings** on the Agent tab. Iterations default to half of the main agent's limit (min 10); timeout defaults to 900 s (max 3600). Agent manifest values still take precedence.

## [1.0.33] - 2026-10-28

### Fixed

- **Turns crawled for minutes per step and the agent reported "empty tool output" when a model's max output tokens equaled its context window** (e.g. 256000/256000). The input budget became 0, so every iteration ran a full compaction (an extra summarization LLM call) and squashed history down to 3–4 messages, discarding the tool results just returned. The output reservation is now capped at 1/4 of the window, and a zero budget never triggers compaction.

### Changed

- **Per-model context window.** Each model entry has its own context window (0 = inherit the main model) and the runtime uses the selected model's value; previously all models shared one global window.
- **Settings reorganized.** New "Agent" tab holds policy mode, max iterations, shell/file-write confirmation, always-allowed tools, delegation and MCP servers; "Models" holds only model settings. The max output field now explains it is not the context window and warns when it exceeds 1/4 of the window. The panel opens on "General".

## [1.0.32] - 2026-10-28

### Fixed

- **The composer forgot its model on every restart.** Model providers load asynchronously; the "drop a removed model" cleanup ran against the still-empty list and wiped the saved choice. Cleanup now waits for settings to load (composer and status bar). Saved agent and skill selections are no longer cleared when their lists come back empty.
- **Markdown/HTML tabs reopened in source view after a restart.** The workspace snapshot now records which open tabs were in preview mode and restores them.

## [1.0.31] - 2026-10-28

### Fixed

- **Sends stuck on "thinking" forever when the message `@`-referenced a large non-ASCII file (e.g. Chinese docs over 12 KB).** Truncating the inlined file cut through a multi-byte character and panicked; the panic dropped the turn without a reply to the UI. Truncation now respects character boundaries, and a panic inside a turn is returned as an error instead of hanging.
- **MCP servers were relaunched on every turn**, and a failing server was retried every turn despite the backoff: the cache key serialized `env`/`headers` HashMaps in random order. The key is now stable.
- Background task output tails no longer risk the same multi-byte truncation panic.

## [1.0.30] - 2026-10-28

### Fixed

- **Sends stuck on "thinking" (Stop ineffective) when a stdio MCP server was slow or silent.** Turn setup waited forever for `initialize` / `tools/list`. Requests now time out (60 s setup, 300 s tool calls), replies are matched by request id, a failed server is skipped for 5 minutes instead of being relaunched every turn, and concurrent turns share one connection attempt.
- **Very large MCP tool catalogs overflowed the model context.** Each server's tool definitions are capped (~120 KB; descriptions trimmed to 1024 chars, single schemas over 16 KB skipped); dropped tools are logged.

## [1.0.29] - 2026-10-28

### Fixed

- **The app could freeze permanently: sends stuck on "thinking" and Stop did nothing (regression in 1.0.28).** Creating a background task and listing tasks took the registry's two locks in opposite orders and could deadlock; the background panel's polling then exhausted the async runtime. Both paths now use the same lock order.
- **Plan mode wrote plans to `.agentz/plans/`, but file tools refused to read them back.** `.agentz/plans/*.md` is now treated as ordinary agent files; the rest of `.agentz` stays protected.

## [1.0.28] - 2026-10-28

### Fixed

- **A background task finishing during a running turn no longer starts a second, hidden turn.** The notice is delivered into the running turn and the agent handles it before its next step; a separate continuation turn starts only when the session is idle. Unconsumed notices are re-routed, not lost.
- **Agent hangs while a background server was running.** Reading a finished process's output now stops after 5 s even if a child process still holds the pipe open (sandboxed and plain runners).
- **Shell commands could be cut off by the agent loop at exactly their own 120 s timeout** before moving to the background. The loop limit now follows the tool's requested timeout plus 30 s.
- Killed background tasks no longer trigger an automatic continuation; a job already reported as ready only reports its exit if it failed; restored notices no longer block live events.
- Browser tool actions are capped at 90 s and honour Stop.
- Background tasks are killed when the app exits; finished task records are capped at 64.

### Added

- `service: true` option for background `shell` / `code_run`: long-lived dev servers and watchers with no runtime cap, reported when ready and only on unexpected exit.

## [1.0.27] - 2026-10-27

### Fixed

- **User messages were rejected with `task queued/running or goal mutation active` while a background-task continuation turn was running.** That turn was invisible to the UI, so the session looked idle. The backend now announces it (`host_turn_started`); the session shows as running, sends queue behind it, and Stop targets it. A send that still hits a busy gate is retried instead of failing, and a continuation that loses the race to a user turn is re-parked rather than dropped.
- **Embedded browser panel could hang and ignore input.** A hung page operation held the browser lock indefinitely, blocking every later call; each phase is now time-bounded and navigation no longer waits forever for `load`. Clicks are real mouse events, typing/paste/keys are forwarded to the page, and Back/Forward buttons were added.
- **Model picker out of sync.** The status bar and composer now follow each other's model choice, and a model whose provider was removed is dropped.
- **Currency dropdown in model pricing settings was clipped and unthemed.**
- The busy error now reports the holder (`task_key`, phase, age) to make future occurrences diagnosable.

## [1.0.26] - 2026-10-26

### Fixed

- **BotZ members were forced read-only and had no pool tools.** Member turns went through the background read-only restriction, which removed `shell`, file writes, `pool_chat` and `pool_org` (so the 1.0.25 wiring fix did not take effect). Members now keep full tooling in their own worktree; only delegation tools (`delegate`, `call_fish`, `task`) stay off.
- **Searches failed as a whole on protected entries.** A `file_search` / `file_list` scope containing `.agentz`, `.codez`, `.piscis`, `.git`, `.env*` or `.secret_key` was rejected with `protected metadata or secrets`. Those entries are now skipped, and the search tool itself never descends into tool-state directories or reads `.env` / `.secret_key` contents.

## [1.0.25] - 2026-10-26

### Fixed

- **BotZ members had no `pool_chat` / `pool_org`.** The member tool registry never bound a pool event sink, so both tools were not registered and members could not post deliverables, hand off with `@!` or call `complete_todo`. Members now get the same wiring as the main agent.
- **1.0.24 could not build.** The release bump also rewrote the `ryu` entry in `Cargo.lock` to a nonexistent 1.0.24; it is restored to 1.0.23.

### Added

- **Per-room concurrency.** Each BotZ room can cap how many members work at once (0 = global default of 3).
- **Member token budgets.** Member turns count toward a bot's daily and new monthly token budget; 80% shows a warning and 100% pauses the bot (no new turns start).
- **Parent/child tasks.** A subtask whose description has a `Parent: <todo id>` line shows a `?` marker on the board; when all subtasks of an open parent finish, its owner is woken once to summarize and complete it.
- **Unread mentions.** Desks show a count of unread messages that `@` mention the member; opening the desk marks them read.
- **Open PR.** The review panel can push a todo's branch and open a pull request through `gh`.

## [1.0.24] - 2026-10-26

### Fixed

- **BotZ: sent messages vanished and tool calls showed only a name.** The room drawer kept the user's message locally until the transcript reloaded, then dropped it; it now stays until the backend returns it. Tool calls (history and live stream) render with the shared tool trace: icon, summary, expandable input/output, edit diffs and sub-agent cards, interleaved with text.

## [1.0.23] - 2026-10-26

### Fixed

- **400 errors from gateways that reject repeated tool calls.** Qwen on DashScope returns "Repetitive tool calls detected" when the same tool call (name and arguments) appears in several consecutive rounds. The request view now collapses such runs to the last round and notes the repeat count in its result; stored history is untouched, so sessions stuck on this error recover on the next send.

### Changed

- **Earlier, stronger loop protection.** The same call several rounds in a row now gets a nudge from the 3rd repeat (polling tools excluded). `code_run` producing an equivalent outcome again and again (digits such as timings and the internal operation id are ignored) warns from the 4th time and is blocked from the 8th, telling the model to report the blocker. A call whose warnings were ignored 3 times is blocked. The detector window is rebuilt from the saved session history, so a new turn no longer starts counting from zero.

## [1.0.22] - 2026-10-26

### Added

- **Show a background task in a terminal tab.** Each background task row has a "Show in terminal" button that opens a read-only "Background output" tab in the bottom panel. It replays the captured output and follows new output until the task ends, with colors, a status line and a truncation notice.

### Fixed

- **Chinese status bar labels.** The 1.0.21 session/project usage labels (and the 1.0.21 release docs) were written with corrupted characters and showed as question marks in the Chinese UI.

## [1.0.21] - 2026-10-26

### Added

- **Per-session and per-project usage in the status bar.** The status bar shows tokens and cost for the current session and for the whole project, e.g. `Session 12.0k tok ? $0.045 | Project 241.0k tok ? $0.900+`. The kernel now records usage per (session, model) in a new `model_usage` table, so the numbers survive restarts and project switches. New `chat_usage_summary` command.
- **Model prices in Settings.** A new "Model prices" section sets input/output price per million tokens and a currency (USD, CNY, EUR, JPY, GBP) for the default model and every provider entry. Cost is each model's usage times its own price, summed; a trailing `+` means some used models have no price. Without any price only tokens are shown. The hardcoded $3/$15 estimate is removed.

### Notes

- Usage made before this version is not broken down by model and is not included in the totals.

## [1.0.20] - 2026-10-26

### Changed

- **File edit diffs are process info.** Only the newest turn of the current run shows edit cards and the per-turn diff; they disappear when the next task is sent and are not shown when a session is restored. Earlier turns' edit tool calls no longer appear as cards or batch rows, and the stored turn diffs are released on send. Per-turn rollback is available for the newest turn only.
- **Diffs take at most five rows.** Expanded edit cards and turn diffs are a five-row scroll area instead of growing to 220–320 px.
- **Readable colors on the edit card.** Added lines are green on green, removed lines red on red, with a colored left bar and bold `+`/`-`, in dark and light themes (the 1.0.18 change had only covered the turn-diff card).

## [1.0.19] - 2026-10-26

### Fixed

- Sandbox loopback tests no longer fail intermittently on Windows. Their local responder now reads the request before closing the socket, so curl is not reset mid-response. This changes tests only; application behavior is the same as 1.0.18.

## [1.0.18] - 2026-10-26

### Changed

- **Readable file edit diffs in chat.** Added lines are green text on a green background and removed lines are red text on a red background, with a colored bar on the left edge and bold `+`/`-` markers, in both dark and light themes.
- **Redirected background output is pointed out.** When a background task has no captured output because its command writes to a file (`> out.log`, `2>> err.txt`, `| Tee-Object x`, …), *View output* names the file and opens it in the editor. The `shell` and `code_run` tool descriptions now suggest leaving background output unredirected, since it is captured automatically; redirection is still allowed.

## [1.0.17] - 2026-10-26

### Added

- **Sub-agent delegation.** The main agent can hand work to sub-agents through the `delegate`, `call_fish` and `task` tools. Settings has a new *Sub-agent delegation* section (Off / Research only / Auto, max concurrency 1–16); registered agents can opt in to being delegated to. Chat shows sub-agent cards with live activity. Write-capable tasks run in isolated worktrees and are reviewed before merging.
- **BotZ workspace (preview).** A new workspace for running routine bots with rooms, avatars and a review panel. See `docs/botz-design-2026-10-25.md`.
- **Rooms own their members.** A new room is created by picking bots directly; a team template only pre-fills the selection. Existing rooms add or remove members from the toolbar, and bot cards have a *Join room* action. Members who still own active todos stay until their work settles. Rooms created from a template take over its members and contract on first open and keep their pool.
- **Run location and remote boundary.** The title bar shows where the current project runs (💻 local, 🔌 SSH / container / WSL) with a capability table on hover. Remote projects support the editor, terminal, LSP, debugging, extensions and single-agent chat; WorkZ team pools and BotZ rooms are local-only for now. Those modes show a banner with *Open a local project* and *Back to CodeZ* for remote projects, and the backend rejects remote directories for pools and rooms.
- **Show hidden files in the explorer.** A toggle in the Explorer header lists dotfiles, `.agentz` and gitignored entries; `.git`, `node_modules`, `target` and similar stay hidden. The choice is remembered.
- **Browser tool for vision models (RobotZ 0.1.14).** Visual actions (navigate, click, type, scroll…) automatically attach a compressed viewport screenshot when the model supports images; identical consecutive frames are skipped. `screenshot` can capture a single element (`ref`/`selector`) or an `x,y,width,height` region, is downscaled to at most 1568 px (2000 px for full page, capped at 6000 CSS px tall), and is saved to `.agentz/screenshots/` by default.

### Changed

- `.agentz` is now always visible in the explorer (only its internal databases are hidden), even when `.gitignore` lists it.
- Vision-model detection is table-driven and provider-independent (GPT-5, Gemini, Grok, GLM-4.5V, Kimi K2.5/K3, Qwen3-VL, …). Extra patterns can be added with the `AGENTZ_VISION_MODELS` environment variable.
- Windows UI-automation `type_text` fails loudly instead of silently injecting nothing when the target cannot accept keyboard input.
- Kernel file tools print paths through one locale-independent helper (`path_text`), so Chinese paths stay intact on non-Chinese Windows locales and `\\?\` prefixes no longer leak into tool output.
- OpenAI-compatible streaming drops tool calls with an empty name, synthesizes missing call ids, and assembles streamed calls in a deterministic order.

## [1.0.16] - 2026-10-25

### Added

- **Session export and import.** The chat header has export (⇪) and import (⇩) buttons. Export writes the whole conversation, including tool calls and results, to `.agentz-sessions/<title>.agentz-session.json` in the project by default, so it can be committed with the project. Import creates a new session on another machine; absolute paths under the original project root are rewritten to the local root.
- **File edit cards in chat.** Agent `file_edit` and `file_write` calls are shown as cards with the file name, `+N −M` line counts and a collapsible colored diff. Clicking the file name opens it in the editor.

### Changed

- The editor tab bar's horizontal scrollbar is shown only while the pointer is over the tabs.

### Fixed

- **Agent turns stopped on tool arguments containing code.** Raw newlines, tabs, control characters and lone backslashes inside JSON strings are now repaired before parsing. If arguments still cannot be parsed, the model is told and asked to retry (twice, then to split large writes) instead of the tool being run with empty arguments.
- **Tool output with ANSI escapes or control characters** is cleaned before it is sent to the model; progress-bar redraws are collapsed to their final state.
- **Output mixing GBK and UTF-8 lines** on Chinese Windows is decoded per line.
- **Python scripts run from `code_run` and the shell print Chinese text**: `PYTHONUTF8=1` and `PYTHONIOENCODING=utf-8` are set unless the caller already set them. The tool descriptions now explain cmd.exe quoting and the Windows PowerShell 5.1 rule for passing quotes to native programs.

## [1.0.15] - 2026-10-25

### Changed

- **Remote workspaces run code features next to the files, like VS Code Remote.** Fast Wiki, DeepWiki, the repository-memory panel, the code map, symbol search and the call graph now accept `agentz-remote://` projects. Indexes are computed on the local source mirror, which is used as a cache, and generated documents (`.agentz/REPO_WIKI.md`, `WIKI_DEEP.md`, `AGENT_CODING_BRIEF.md`, `REPO_MEMORY.md`) are written back to the remote repository. Code-map churn is read with `git log` on the remote.
- **Agent `lsp`, `read_lints`, `code_run` and `file_diff` work in remote workspaces.** Language servers are started on the remote host, lints fall back to `cargo check` / `tsc --noEmit` there, commands run on the remote, and diffs read remote files. Previously these tools were removed from remote sessions.

### Fixed

- **Initialize Git repository** now works for remote workspaces.
- The title-bar chat button tooltip now says it shows or hides the chat panel; it no longer mentions a graph view.
- **Shell output on Windows kept only the last line.** Collapsing repeated lines dropped every line that differed from the next one, so multi-line PowerShell and cmd output looked truncated. Every line is now kept and only consecutive duplicates are folded.
- **Long command output keeps its ending.** The 200 KB capture now holds the first and last halves with a "bytes not captured" marker, so the final lines (where errors usually appear) are visible. A capture cut no longer leaves a broken character.
- **cmd prints Chinese and other non-ANSI text.** Built-ins such as `echo`, `cd` and `dir` ignored `chcp 65001` and wrote `?`. The command now runs in a nested cmd started after the code page switch, and quotes and `&` inside the command are passed through unchanged; previously quotes reached cmd as `\"`. Lines that are not UTF-8 are decoded with the system code page.
- **Grep finds matches in UTF-16 and GBK files.** Files that were not UTF-8 were skipped silently. Grep now decodes them the same way file reads do and strips a leading BOM from matched lines.
- **Git paths with Chinese characters** are shown as names instead of octal escapes (`core.quotepath=false`) in source control, agent task review, approvals and the code map.
- **Web fetch decodes GBK/GB2312 pages** using the charset from the response header or `<meta charset>`.

## [1.0.14] - 2026-10-24

### Added

- **Initialize a Git repository from Source Control.** When the open folder has no repository, the panel offers a button that runs `git init` there. If the folder is already inside a parent repository, initialization is refused and the parent path is shown.

### Fixed

- **Agent turns no longer stop with `run store: database is locked`.** Execution history, budgets, and reservations share `.agentz/runs.db`. Rollback-journal mode let a reader block a writer until the 5 second busy timeout aborted the turn. The database now uses WAL so readers and writers proceed together, and the busy wait is 15 seconds. Existing databases switch the next time they are opened.

## [1.0.13] - 2026-10-24

### Fixed

- **Editor tabs no longer shrink to a few letters.** Tabs size to the full filename instead of sharing a 72–200px slot. When they no longer fit, the tab strip scrolls horizontally with the mouse wheel and a thin scrollbar. The tooltip still shows the full path.

## [1.0.12] - 2026-10-24

### Changed

- **Changes panel is an agent-edit review, separate from git.** It lists journaled `file_write` / `file_edit` changes still awaiting Keep or Undo across the whole session, netted against the pre-edit baseline and reconciled with disk. A file the agent created and later deleted, or edited back to its original bytes, no longer appears. Git status stays in the source-control view.
- **Keep and Undo persist.** Per-file and keep-all / undo-all write a `kept` or `undone` mark in the file journal (older journal databases gain the column on open), so a refresh or restart does not bring accepted edits back.
- **Artifacts only come from write-type tools** (`file_write`, `file_edit`, and similarly named producers). Reads, listings, and searches no longer add a directory or file. Refresh drops paths that are no longer regular files, and deleted change entries cannot be opened.

### Fixed

- Reading a project subdirectory no longer lists that directory as an artifact.
- Temporary test files the agent wrote and then deleted stayed in both Changes and Artifacts, and Refresh did not clear them.
- Clicking a change whose file was already gone opened the editor and reported that the file could not be found.

## [1.0.11] - 2026-10-22

### Added

- **`wait` tool**: actively wait for long-running background tasks — one task by `bg_id`, or this session's tasks with `scope=any|all`, `until=exit|ready`; falls back to a bounded plain delay (`seconds`) when nothing is running. All waiting happens host-side in a single call, complementing `process_wait`.

### Changed

- **Balanced tool-output truncation** (`shell` / `code_run` / `process_control`): per-line cap of 1000 chars with middle elision (head/tail of the line kept), whole-line head/tail selection (55/45) instead of mid-line byte slicing, and — whenever output is truncated — the full output is spilled to `.agentz/logs/tool-output/` with its path named in the result so the agent can page through it with file_read/file_search instead of re-running. Presentation budgets are tightened (shell 24KB/12KB, code_run 16KB/8KB, process_control 24KB/12KB) while code_run's capture cap rises from 8KB to 64KB per stream.

### Fixed

- **Ctrl+S in the editor closed the file tab** (and could claim the file "was deleted on disk"): saves use temp-file + atomic rename, which the Windows watcher reported as a removal. The watcher backend now reclassifies Remove events for paths that still exist as modifications, and the frontend verifies a "deleted" event (debounced read-back) before closing anything; genuine deletions behave as before.
- **Project template dialog**: the radio button sat alone on a centered line; it now shares a left-aligned row with the template name, with the description indented beneath.

## [1.0.10] - 2026-10-22

### Added

- **Background long tasks**: `shell` / `code_run` accept `background=true` (plus `notify_on`, `ready_port`, `ready_log` readiness conditions). Tasks are hosted by a kernel `BackgroundProcessRegistry` (Windows keeps the existing sandbox strength and Job process-tree semantics), stream into a capped ring buffer plus `.agentz/logs/bg/<bg_id>.log`, and are driven with the new `process_wait` (host-side blocking wait for exit/readiness), `process_output` (cursor-based incremental reads) and `process_kill` (confirmed whole-tree termination) tools. When a task finishes or becomes ready, the host automatically resumes the originating session with the result (parked while busy, deduplicated, capped at 6 consecutive auto-resumes per session). CodeZ gains a background-task panel with output/kill/session-jump, session and WorkZ rows show background-running badges, the IDE status bar shows a project background count, and diagnostic exports include a background-task summary.
- **Real parallel sessions in CodeZ**: running state, send queues and stop are now tracked per session (`sessionTurnBookkeeping`), so multiple sessions can run at once without queue or stream cross-talk, and each session row shows a live status LED.

### Changed

- **Foreground `shell` / `code_run` timeout now detaches to the background instead of killing the process**; the tool returns a `bg_id` and the agent decides whether to wait (`process_wait`) or continue other work.
- **`process_control` background starts are now managed**: `start` with `wait=false` registers the process (output capture, session binding, whole-tree kill) instead of a bare untracked spawn.
- Background tasks do not survive app restarts (Job ownership); on startup previously running tasks are marked `interrupted` while parked continuations are re-dispatched once. Per-project background concurrency defaults to 4 (`AGENTZ_BG_MAX_PER_WORKSPACE`), single-task runtime cap defaults to 3600s (`AGENTZ_BG_MAX_RUNTIME_SECS`). On non-Windows platforms foreground commands remain refused without an OS sandbox, while `background=true` runs managed via `/bin/sh -c` (setsid process group).

### Fixed

- WorkZ: viewing a background-running session now clears its busy state and reloads history when that session's turn finishes elsewhere.

## [1.0.9] - 2026-10-21

### Changed

- **Sandbox strength now follows the security level**: `strict` keeps the zero-network AppContainer, `balanced` runs shell/code_run as the current user with network, loopback and toolchain caches while the working directory stays pinned to the project, and `dev` disables the sandbox entirely (working directory may leave the project). The sandbox mode comes only from Settings, never from tool input.
- **Settings reorganized**: a new first tab “General” holds language, the security level, the default WorkZ directory and project list, app change history, config status/path, and diagnostics export. The Models tab now only contains provider, model and MCP configuration.
- **Settings theme styling**: the diagnostics export section now sits inside the padded settings body like every other section, and a zero-specificity base theme layer styles every bare input/textarea/select/button across all settings tabs (rounded corners, theme background and borders in light and dark themes).

## [1.0.8] - 2026-10-21

### Fixed

- **Windows sandbox crash on Nutstore-synced workspaces when running `code_run` / `shell`**: Commands such as `node -v && echo OK` no longer walk the whole workspace (including `node_modules`) to rewrite DACLs, recurse on the default 1 MB thread stack, or dereference unaligned directory records from cloud filter drivers. Developer toolchains run in the pinned Job Object path before any ACL lease, large trees fail closed at 256 entries, and both tools execute on an 8 MB worker thread.
- **Typed terminal commands unreadable in light theme**: The xterm theme now ships a full ANSI palette. Light mode maps PowerShell `brightYellow` input to `#713f12` and `yellow` to `#854d0e`, and the terminal enforces a 4.5 minimum contrast ratio. Light theme `--warning`, `--success`, and `--error` tokens are set for the same backgrounds.

## [1.0.7] - 2026-10-21

### Fixed

- **Windows sandbox (`shell` tool) failing with `NTSTATUS 0xC0000022` on cloud-synced directories (Nutstore / OneDrive / Cloud Files API) and developer toolchain binaries (`node.exe`, `python.exe`, `cargo.exe`)**:
  - Added `FILE_OPEN_FOR_BACKUP_INTENT` (`0x00004000`) to `NtCreateFile` relative handle opens in `proc_windows_sandbox.rs`, and allowed `open_workspace_root_handle` to fall back to `FILE_SHARE_DELETE` when a cloud sync daemon holds a delete-shared handle on the workspace root.
  - Added `FileAttributeTagInfo` inspection (`is_benign_cloud_reparse_tag` / `ensure_not_redirection_reparse_point`) so benign cloud sync reparse tags (`IO_REPARSE_TAG_CLOUD*`, `IO_REPARSE_TAG_PROJFS`, `IO_REPARSE_TAG_DEDUP`, `IO_REPARSE_TAG_WOF`) and cloud minifilters denying `FILE_OPEN_REPARSE_POINT` are permitted while symlink and mount-point redirections continue to fail closed.
  - Added read-only DACL workspace pinning (`verify_and_pin_readonly_workspace`) and developer toolchain ACL detection (`command_requires_unprivileged_toolchain_fallback`) so workspaces where cloud-mapped folders deny `WRITE_DAC` (`0xC0000022`) or commands invoking `PATH` toolchains lacking `ALL APPLICATION PACKAGES` (`S-1-15-2-1`) execute inside a pinned, kill-on-close Windows Job Object after validating all workspace handle-chain, reparse-point, hard-link, and non-null DACL invariants.
- **Popups, context menus, titlebar popovers, and modals clipped or off-screen under UI font scaling (`zoom: var(--ui-font-scale, 1)`)**:
  - Unified viewport-aware positioning via `src/utils/popupPosition.ts` (`computeFixedPopupPosition` and `computeContextMenuPosition`), converting client coordinates into CSS zoom-normalized space and anchoring from `right` / `bottom` whenever a popup or context menu overflows the right or bottom window boundary.
  - Portaled and clamped `TagMultiSelect`, `NotificationInbox`, `ChatComposer` `@`/`/` mention popups, `Titlebar` `Aa` / Workspace / Quick Start popovers, and all right-click context menus (`FileTree`, `EditorTabs`, `Terminal`, `ExtensionsPanel`), and normalized `max-height` / `max-width` across all modal overlays under UI zoom.

## [1.0.6] - 2026-10-21

### Fixed

- **Composer dropdown menus in `WorkZ` and `CodeZ` clipped, rendered off-screen, or obscured by other UI**:
  - Portaled `DropdownSelect` and `DropdownMultiSelect` popups to `document.body` (`z-index: 100100`) so they escape parent `overflow: hidden` / `overflow: clip` containers and ancestor stacking contexts (`.agentz-composer-wrap`, `.agentz-workz-isolate-bar`).
  - Fixed `computeFixedPopupPosition` so upward-opening composer menus (`placement="up"`) anchor directly above the trigger via `bottom`, clamp `maxHeight` to the available viewport space instead of flipping off-screen below the bottom window edge, clamp `left` inside the right window edge for `CodeZ`'s right-hand chat panel, and normalize coordinates when `.agentz-app` uses CSS `zoom`.
  - Rendered skill hints inline (clamped to 2 lines) inside `DropdownMultiSelect` instead of spawning an overlapping toast at `bottom: 120px`.
- **Editor and terminal text unaffected by font size setting**:
  - `CodeEditor`, `DiffEditor`, `NotebookEditor`, `Terminal`, and `WorkZ`'s file preview/editor now scale their font sizes proportionally with `UI_FONT_SCALES` (`88%`–`150%`) and update live when the `Aa` font size setting changes.
  - Added an explicit Editor Font Size stepper (`−` / `px` reset / `+`, `10px`–`32px`) to the titlebar `Aa` popover, enabled `Ctrl + MouseWheel` zoom (`mouseWheelZoom: true`), and bound `Ctrl/Cmd + =`, `Ctrl/Cmd + -`, and `Ctrl/Cmd + 0` inside the editor.

## [1.0.5] - 2026-10-21

### Fixed

- **Editor language server stayed unavailable after opening a file**:
  - The Monaco WebSocket bridge now forwards `initialize` to the real language server and reads stdout with `Content-Length` frames, so rust-analyzer and typescript-language-server complete the handshake.
  - The bridge listener is bound before the port is returned, removing the race where the editor connected before the socket was listening.
  - LSP sessions start only for languages with a backend server (`rust`, `typescript`, `python`, `cpp`). JSON, Markdown, and other syntax-only files no longer show “Language service unavailable”.
  - Python falls back to the bundled Jedi language server inside an installed `ms-python.python` extension when `pyright-langserver` is not on `PATH`.

## [1.0.4] - 2026-10-21

### Fixed

- **Python (`ms-python.python`) & Python Debugger (`ms-python.debugpy`) VS Code Extension Compatibility**:
  - Implemented and whitelisted all 9 proposed APIs declared by `ms-python.python` (`contribEditorContentMenu`, `quickPickSortByLabel`, `testObserver`, `quickPickItemTooltip`, `terminalDataWriteEvent`, `terminalExecuteCommandEvent`, `codeActionAI`, `notebookReplDocument`, `notebookVariableProvider`) as well as `ms-python.debugpy`'s proposed APIs (`portsAttributes`, `debugVisualization`, `contribViewsWelcome`) and `terminalShellIntegration`.
  - Added full runtime support for `window.onDidWriteTerminalData`, `window.onDidExecuteTerminalCommand`, `window.onDidStartTerminalShellExecution`, `window.onDidEndTerminalShellExecution`, `window.onDidChangeTerminalShellIntegration`, `Terminal.shellIntegration`, `QuickPick.sortByLabel` / `buttons` / `onDidTriggerButton` / `onDidTriggerItemButton`, `QuickInputButtons.Back`, `tests.testResults` / `onDidChangeTestResults` / `createTestObserver`, `TestResultState`, `FileCoverage` / `StatementCoverage` / `BranchCoverage` / `DeclarationCoverage` / `TestCoverageCount`, `NotebookController.variableProvider`, `NotebookVariablesRequestKind`, `window.showNotebookDocument`, `workspace.openNotebookDocument`, `CodeAction.isAI`, `DebugConfigurationProviderTriggerKind`, `workspace.registerPortAttributesProvider`, `PortAutoForwardAction`, `PortAttributes`, `debug.registerDebugVisualizationProvider` / `registerDebugVisualizationTreeProvider`, `DebugVisualization`, `env.createTelemetryLogger`, and `vscode.lm` (`registerTool`, `invokeTool`, `LanguageModelTextPart`, `LanguageModelToolResult`, `LanguageModelChatMessage`).
  - Wired automatic `onLanguage:<langId>` extension activation when opening or switching editor models in `CodeZ`, and extended editor title action `when` evaluation (`editorLangId`, `resourceLangId`, `!virtualWorkspace`, `shellExecutionSupported`).

## [1.0.3] - 2026-10-21

### Fixed

- **Project templates (`superpowers` and all bundled templates)**: Fixed `.gitignore` unanchored `.agentz/` patterns that previously excluded template rule files from the repository, and added concrete `.agentz/rules/*.md` workflows for all 9 bundled project templates (`superpowers`, `agent-browser`, `atuin`, `cloudbase`, `hookify`, `plugin-finder`, `ralph-loop`, `security-guidance`, `tsmart`). Updated `project_apply_template` and `project_has_agentz`, added an "Apply template…" button in `Settings -> Project Rules`, removed external `CodeBuddy` wording from the template dialog and metadata, and aligned `using-superpowers/SKILL.md` with AgentZ's `file_read` + `plan_todo` workflow.
- **Coding tool self-healing & reliability (`file_edit`, `file_search`, `shell`, `terminal_read`)**:
  - `file_edit` now embeds numbered closest-matching file context in `MatchNotFound` errors and 1-based match line numbers in `MatchAmbiguous` errors so models can self-heal without an extra `file_read` round-trip.
  - `file_search` now supports `include_ignored: true` to search inside excluded directories (`node_modules`, `target`, etc.) and lists skipped excluded directories when returning 0 matches.
  - Windows `shell` (`powershell` / `powershell32`) automatically rewrites top-level unquoted `&&` command chains into Windows PowerShell 5.1-compatible conditional blocks.
  - `terminal_read` now supports an optional `wait_ms` (`0..=15000`) parameter to wait briefly before snapshotting PTY output.

## [1.0.2] - 2026-10-20

### Fixed

- **rust-analyzer activation**: The extension host now exports the `vscode` classes and language APIs that `rust-analyzer` and `vscode-languageclient` extend or call during activation (`CodeLens`, `InlayHint`, `CallHierarchyItem`, `tabGroups`, language providers, tree views, and test controllers). Duplicate command ids from `rust-analyzer` and `rust-analyzer-no-server` no longer abort activation, and extension `console.log` output stays off the JSON-RPC stdout stream.
- **Extensions panel**: Activation failures are listed separately from engine version mismatches, instead of all being labeled as skipped incompatible versions.

## [1.0.1] - 2026-10-20

### Fixed

- **Status Bar Model Switcher i18n & Codicon Rendering**:
  - Added missing `chat.modelTitle` and `chat.defaultModel` translations in `src/i18n/zh.ts` and `src/i18n/en.ts` so hovering over the status bar model pill shows the localized tooltip instead of raw key placeholders.
  - Added VS Code `$(codicon)` token parsing (`formatCodiconText`) in `IdeStatusBar.tsx` and `QuickInput.tsx` so status bar items and QuickPick entries render clean icons (`⧉`, `▶`, `✓`, `↻`, etc.) instead of raw `$(versions)` or `$Version` text.
- **VS Code Extension Host Compatibility & Interactive UI**:
  - Normalized Windows `Uri.fsPath` and `RelativePattern` in `extension-host/src/host/types-impl.ts` (stripping leading `/` on Windows drive paths) so extensions spawning child processes with `workspaceFolders[0].uri.fsPath` as `cwd` succeed on Windows.
  - Implemented `FileSystemWatcher` (`onDidCreate`, `onDidChange`, `onDidDelete`, `dispose`) and `FileSystemError.FileNotFound` on `workspace.fs.stat` in `extension-host/src/host/extHostWorkspace.ts`, preventing extension `activate()` crashes before command registration and fixing lockfile detection.
  - Made `StatusBarItem` properties reactive after `.show()`, persisted `Memento` (`globalState` / `workspaceState`) to disk, and added `vscode.window.terminals`, `onDidOpenTerminal`, `onDidCloseTerminal`, `createQuickPick`, `createInputBox`, `vscode.env.openExternal`, and `vscode.extensions.getExtension`.
  - Wired built-in workbench commands (`workbench.action.reloadWindow`, `workbench.action.openSettings`, `vscode.open`, `workbench.action.terminal.*`) and on-demand `onCommand:<id>` activation in `MainThreadCommands`, editor title run actions in `EditorTabs.tsx`, and live terminal command execution in `Terminal.tsx`.
  - Propagated runtime extension activation failures back to `compatStore` so the Extensions panel reflects actual activation errors.
- **Workspace & Approval UX Refinements**:
  - Fixed `WorkZ` free-mode (`projectless`) task turns failing with `isolated task has no registered environment; explicit recovery/binding required` by propagating `projectless_app_data` into `DurablePlanTodoTool` and aligning `chat_send`, `chat_turn`, `chat_plan`, and `task_view` binding checks, while syncing `isolate` state with restored session environments and non-Git folders.
  - Fixed `WorkZ` team selector tooltips showing workflow team hints on all options by preventing outer container `title` inheritance onto `.agentz-dropdown-popup` items and attaching per-option mode-specific hints (`workflow` vs `swarm`) in `teamOptions`.
  - Improved `WorkZ` artifact path extraction and file preview resolution, interactive permission card layout, and project edge panel interactions.

## [1.0.0] - 2026-10-19

### Added

- **Cross-View WorkZ ↔ CodeZ Collaboration Loop (`R10-05`–`R10-09`)**:
  - Dirty buffer conflict guard in `CodeZ` (`EditorConflictTracker` + `[data-testid="editor-conflict-banner"]`) with one-click Diff view, Keep Mine, or Accept Disk resolution.
  - One-click worktree handoff (`Open in CodeZ`) from `AgentTaskReview` and `AgentFilePreview`, binding `CodeZ` file tree, editor, terminal, and search to the isolated worktree with a top return pill (`worktree-handoff-bar`).
  - Human edit feedback ledger (`recordUserRecentEdit`, `consumeUserRecentEdits`) that injects `<user_recent_edits>` into the next Agent turn after saving in `CodeZ` or `WorkZ`.
  - Automatic staging/committing of uncommitted worktree changes during `AgentTaskReview` merge (`commit_uncommitted_task_changes`) and non-Git folder task snapshot rollback (`agent_task_rollback_snapshot`).
  - Editable preview canvas in `WorkZ` (`AgentFilePreview.tsx`) with `Preview / Edit / Diff` modes, `Ctrl+S` save, and `[Continue the conversation from the latest changes]`.
- **Vibe Coding & Office Starter Experience (`R10-10`–`R10-14`)**:
  - Global Command Palette (`Ctrl+Shift+P`) and Quick Open (`Ctrl+P`) in `CodeZ` (`CommandPalette.tsx`).
  - Per-turn file modification rollback (`[Undo this turn's file changes]`, `journalUndoTurn`) on assistant bubbles in both `CodeZ` and `WorkZ`.
  - 4 high-frequency starter scenario cards in `WorkzEmptyState.tsx` and streamlined sandbox controls (isolated by default, advanced SHA controls collapsed).
  - Unified side-channel LLM token/cost accounting (`background`, `inline_edit`) and status bar model switcher + Token/USD cost pill (`IdeStatusBar.tsx`).
  - 3-step first-run onboarding wizard (`OnboardingModal.tsx`) and `Beta` gating for Swarm / Workflow / Gateway surfaces.
- **Architecture Modularity, Security & Release Gates (`R10-01`–`R10-04`, `R10-15`–`R10-24`)**:
  - Decomposed monolithic frontend components (`workz/index.tsx`, `codez/index.tsx`, `AssistantPanel.tsx`) and Rust `commands/chat_turn/` (`mod.rs`, `prompt_assembly.rs`, `tool_approval.rs`, `post_turn.rs`).
  - Removed 18 isolated bureaucratic compliance UI files (`R10-03`) in favor of natural main-flow UX (`ADR-006`).
  -Pinned 5-phase kernel contract tests and `BrowserGenerationTracker` (`snapshot_generation` stale-ref guard).
  - Complete theme CSS token convergence, zero hardcoded Chinese in production `.tsx` (`i18n.test.ts`), full-outlet secret scrubbing, historical `v0.9.0`/`v0.9.12` migration fixtures, writer-quiescent encrypted backups, manual chunk splitting (`index-*.js < 1.2 MB`), cross-view E2E suite (`e2e/agentz.spec.tsx`), and Top 8 VS Code extension compatibility archive (`docs/extension-compatibility-1.0.md`).

## [0.9.19] - 2026-10-19

### Added

- The code graph now groups files into logical subsystems, extracts Tree-sitter symbols and call edges, and links frontend `invoke` calls to Rust `#[tauri::command]` handlers. PageRank ranks hub files.
- `graph_explore` returns symbol definitions, call and IPC sites, and matching repository notes. CamelCase symbols are included.
- Source-anchored repository memory (`repo_memory`, `.agentz/REPO_MEMORY.md`) records invariants and pitfalls. Editing a cited line range marks the note stale until it is verified.
- Dual-track wiki: a fast architecture wiki (AST cards, PageRank tour, IPC diagram) and an incremental DeepWiki with per-module content-hash cache. The Wiki menu can open either file or the memory notes.
- Built-in `repo-cartographer` skill. Markdown `path:line` anchors open the cited file. Task review can sort changed files by importer count.

### Known limits

- This release has not passed the upgrade acceptance gates. The unaccepted items and user test cases remain in `docs/upgrade/acceptance-0.9.12.md`.
- Installers are unsigned. macOS and Linux builds were not run on real machines.
- Other limits listed under 0.9.18 still apply.

## [0.9.18] - 2026-10-19

### Changed

- WorkZ chat bubbles use the conversation column instead of a fixed pixel cap. Agent replies span 80% of the column (10% gutter on each side) and grow when the window is maximized. User messages stay right-aligned and leave at least 10% empty on the left.
- Mermaid diagrams scale to the bubble width, so a wider window enlarges the figure.

### Known limits

- This release has not passed the upgrade acceptance gates. The unaccepted items and user test cases remain in `docs/upgrade/acceptance-0.9.12.md`.
- Installers are unsigned. macOS and Linux builds were not run on real machines.
- Other limits listed under 0.9.17 still apply.

## [0.9.17] - 2026-10-19

### Fixed

- WorkZ session LED no longer keeps blinking after a turn has stopped. Session status is finalized when a turn ends (including early exits), listing heals stale `running` rows that have no live task gate, and the sidebar only pulses for sessions that are actually in `runningIds`.

### Known limits

- This release has not passed the upgrade acceptance gates. The unaccepted items and user test cases remain in `docs/upgrade/acceptance-0.9.12.md`.
- Installers are unsigned. macOS and Linux builds were not run on real machines.
- Other limits listed under 0.9.16 still apply.

## [0.9.16] - 2026-10-18

### Fixed

- Mermaid diagrams in chat no longer render as empty boxes. Sanitization kept Mermaid's `<style>` and `<foreignObject>` labels, and parsing switched from strict XML to HTML so `<br>` and CSS `>` selectors no longer blank the SVG.
- Session forks get numbered titles such as `(1) Title (fork @ checkpoint)` and `(2) Title (fork)`. Nested fork suffixes are stripped before numbering, and the next free index is `max + 1` across existing sessions that share the same root title.
- The stop-button ring keeps spinning when the OS reports `prefers-reduced-motion` (for example remote desktop or accessibility settings). Progress spinners are exempt from the one-shot animation rule.
- Remote connect, project template, task review, and skill revision panels follow the light and dark theme tokens instead of hardcoded dark fallbacks from undefined `--agentz-*` variables.

### Known limits

- This release has not passed the upgrade acceptance gates. The unaccepted items and user test cases remain in `docs/upgrade/acceptance-0.9.12.md`.
- Installers are unsigned. macOS and Linux builds were not run on real machines.
- Other limits listed under 0.9.15 still apply.

## [0.9.15] - 2026-10-18

### Added

- Shared recent-projects list across CodeZ and WorkZ. Clicking the titlebar folder button or project path opens a menu with "Choose Folder…" and the recent projects from `workz.json` (including projects added in WorkZ). The CodeZ empty-project screen also lists recent projects for one-click opening.

### Changed

- Clicking a CodeZ-origin session inside WorkZ now opens and continues it directly in WorkZ instead of switching the window to CodeZ. Both modes act as synchronized views over the same project and session database; only WorkZ's projectless sessions remain specific to WorkZ.

### Known limits

- This release has not passed the upgrade acceptance gates. The unaccepted items and user test cases remain in `docs/upgrade/acceptance-0.9.12.md`.
- Installers are unsigned. macOS and Linux builds were not run on real machines.
- Other limits listed under 0.9.14 still apply.

## [0.9.14] - 2026-10-18

### Fixed

- On Windows, the WorkZ session list no longer shows the same project twice. Versions up to 0.9.11 saved project paths with the `\\?\` prefix in `workz.json`, and the list treated them as different from the plain path. Saved projects are cleaned and merged on load. The merged list is written back the next time a project is added or removed.
- WorkZ also strips the prefix from the saved scope, the recent working directories, and the per-project last task, so those no longer point at a second copy of the project.

### Known limits

- This release has not passed the upgrade acceptance gates. The unaccepted items and user test cases remain in `docs/upgrade/acceptance-0.9.12.md`.
- Installers are unsigned. macOS and Linux builds were not run on real machines.
- Other limits listed under 0.9.13 still apply.

## [0.9.13] - 2026-10-18

### Changed

- Removed the extra panels that 0.9.12 left inside the CodeZ and WorkZ chat windows: durable plan refresh, run history, task details, delivery review, artifact and task-file viewers, and the WorkZ reminder bar. Those controls repeated the existing task list, the header usage ring, and the top-right changes and artifacts drawer.
- The persisted task plan still loads into the collapsible task list when a session opens. There is no manual refresh button.
- WorkZ team, agent, and isolate controls sit in the bottom bar again. The unstyled "advanced options" disclosure is gone.

### Known limits

- This release has not passed the upgrade acceptance gates. The unaccepted items and user test cases remain in `docs/upgrade/acceptance-0.9.12.md`.
- Installers are unsigned. macOS and Linux builds were not run on real machines.
- Other limits listed under 0.9.12 still apply.

## [0.9.12] - 2026-10-18

### Added

- CodeZ shows a single line above the first message when no model API key is configured, with a button that opens Settings.

### Changed

- Removed the configuration summary and the first-run checklist from the CodeZ and WorkZ chat windows. They took layout space and did not explain what they controlled.
- Task details, run history, and the notification inbox refresh on window focus at most once every 2 seconds. A burst of focus, online, and visibility events costs one reload.

### Fixed

- On Windows, project paths returned to the interface no longer carry the `\\?\` prefix. Files under the project open again.
- On Windows, git child processes no longer open console windows. Focus-triggered refreshes were starting git, which opened a console window that took focus and triggered the next refresh.

### Known limits

- This release has not passed the upgrade acceptance gates. See `docs/upgrade/acceptance-0.9.12.md` for the unaccepted items and the user test cases.
- Installers are unsigned. macOS and Linux builds were not run on real machines.
- Other limits listed under 0.9.11 still apply.

## [0.9.11] - 2026-10-17

### Security

- OAuth connector tokens (`access_token`, `refresh_token`) are stored sealed in `credentials.json` instead of as plaintext. The sealing key is the app's master key, which the operating system protects: DPAPI on Windows, Keychain on macOS, Secret Service on Linux.
- Legacy plaintext tokens written by 0.9.8 to 0.9.10 are still readable. They are rewritten sealed the next time the connector's tokens are updated, cleared, or saved.
- Diagnostics export redacts the plaintext of sealed tokens.
- Fails closed: if the OS credential store is unavailable, OAuth token storage returns an error and the file is left unchanged. API key connectors are not affected.

### Known limits

- API key connectors (`api_key`) are still stored as plaintext in `credentials.json`.
- On Linux, OAuth token storage needs a running Secret Service (for example GNOME Keyring or KWallet). This is verified by CI only, not on a real Linux desktop.
- Other limits listed under 0.9.8 and 0.9.10 still apply.

## [0.9.10] - 2026-10-17

### Fixed

- Linux and macOS release builds compile again. Windows-only code paths in the desktop crate (`task_view_read` and the terminal resource snapshot in `ide`) no longer leave unused items on other platforms. The vendored `piscis-kernel` fix from 0.9.9 is included.

### Known limits

- The Linux and macOS compile fixes are verified by the release pipeline, not by a local build.
- Other limits listed under 0.9.8 still apply.

## [0.9.9] - 2026-10-17

### Fixed

- Attempted Linux and macOS release builds. The vendored `piscis-kernel` shell imports are compiled only on Windows. The release still failed on other platforms because of unused items in the desktop crate, so 0.9.9 shipped Windows installers only.

## [0.9.8] - 2026-10-17

### Added

- CodeZ and WorkZ share project sessions. Opening the same project in both shows the same sessions. Team sessions stay read-only in CodeZ.
- Mode-switch shortcuts: Ctrl/Cmd+Shift+N switches to CodeZ and Ctrl/Cmd+Alt+N switches to WorkZ.
- Connector OAuth2 authorization. The connector row has Authorize and Refresh buttons. Authorization uses PKCE, checks `state` on the loopback callback, and stores tokens in the connector's credential file.

### Changed

- Failing agent turns record `task_id` and `environment_id` in diagnostic logs, so an export can locate the failing task.
- The first-run checklist re-reads configuration when the settings panel closes.
- Backup verification refuses unsupported schema versions with explicit reasons.

### Known limits

- Desktop journeys for the new sharing, shortcut, and OAuth flows have not been run by hand. Automated tests cover them.
- The OAuth flow has been tested only against a local fake token endpoint, not against real providers.
- The Windows installer is unsigned. macOS and Linux bundles have not been verified on real machines.

## [0.9.7] - 2026-10-06

### Fixed

- The stop-button ring now spins on software-rendered WebKit. The previous comet was a filtered `::before`, which painted once and then stayed still. It is a real border arc, the same kind of spinner as the tool-call indicator.

## [0.9.6] - 2026-10-04

### Changed

- WorkZ no longer shows the locked-mode banner above the composer. Hover the locked isolate, team, or agent control for the same explanation.
- While a task is running, the composer stop button carries a rotating light ring instead of a spinner beside it. The ring goes out when the run stops, and it keeps spinning in reduced-graphics mode.

## [0.9.5] - 2026-10-03

### Fixed

- Progress spinners keep spinning on software-rendered machines. The reduced-graphics mode was stopping every infinite animation after one cycle, including the tool-call spinner and the spinner beside the send button. Decorative pulses still play once.
- Assistant messages render as Markdown during a turn. CodeZ was showing the whole in-progress reply as raw source, and WorkZ did the same for the live tail. Text still arrives in 80 ms batches, so Markdown is not reparsed on every token.

### Changed

- README rewritten to describe the 0.9.x app: CodeZ, WorkZ, the extension host, and remote development.

## [0.9.4] - 2026-10-03

### Added

- Status-bar remote entry: a ⇄ Remote button (also shown when no folder is open) opens a dialog to pick an SSH, Dev Container, Docker or WSL target, install an SSH public key with a one-time password, browse the remote folder and open it. Non-default SSH ports are saved as a `~/.ssh/config` alias.

### Fixed

- Idle CPU: an unchanged language switch no longer re-fired every listener and rebuilt file watchers until the web process was killed. Tauri event subscriptions are dropped if the component unmounts first, WorkZ streaming flushes in batches and renders plain text until the turn ends, closed editor tabs release their Monaco models, and graph-index and browser-screenshot polling back off while idle or hidden.
- File listing and git-repo discovery run off the async runtime, and project-edge updates re-render only the components that read the changed field.
- SSH probes time out after 15 seconds instead of hanging on an unreachable host.

### Changed

- On software-rendered machines (virtual GPUs such as vmwgfx), backdrop blur is removed and infinite animations play once. Override with localStorage `agentz-graphics` set to `low` or `full`.

## [0.9.3] - 2026-10-03

### Changed

- Tool calls between assistant text stay in one block: collapsed to the current call, and at most five lines when expanded (further calls scroll inside the block). The next assistant text leaves that block in place and starts a new one.

## [0.9.2] - 2026-10-03

### Fixed

- Git status no longer piles up one process per refresh: concurrent requests for the same repo share a single run, and the UI coalesces refreshes that arrive while one is in flight. A refresh storm was pinning the CPU and making the terminal unresponsive.
- Terminal resize now changes the PTY size. The previous command was a no-op and its argument names did not match the frontend.

## [0.9.1] - 2026-10-02

### Fixed

- Linux and macOS builds (broken since 0.8.0): a Windows-only helper in dev environment detection was dead code elsewhere, and the workspace treats warnings as errors.

## [0.9.0] - 2026-10-02

### Added

- Remote development (preview) over SSH, Docker and WSL: open `agentz-remote://` projects; files, search, git (incl. nested repos), file watching and terminals run on the target through a deployed agentz-server. A pinned Node runtime is bundled and uploaded when the remote has none.
- Remote language servers (bridged with URI rewriting), remote debugging (debug adapter runs on the target, paths mapped both ways), port detection with auto-forward and a Ports panel, SSH key setup for password hosts.
- Code index, code graph and symbol tools work on remote projects via an incremental local mirror that honours `.gitignore`.

### Fixed

- Debug sessions with debugpy no longer hang: launch/attach now follows the `initialized` → `configurationDone` handshake.
- A hung extension host can no longer block every other request (separate stdin lock, 30s write timeout).
- The extension host exits when its broker disconnects instead of spinning at 100% CPU; processes it spawned are stopped.
- Linux file watching no longer walks `node_modules` (per-directory watcher with ignore list and cap).

## [0.8.0] - 2026-10-02

### Added

- Dev environment clues: on an agent turn the project is scanned (Rust, Node/TS, Python, Go, Java/Kotlin, .NET, C/C++, Tauri, PHP, Ruby, Dart/Flutter) and missing or outdated toolchains are injected as an implicit `devenv-setup` todo plus a system-prompt hint. The agent configures them via `shell` (user confirms) and settles the todo with the new `devenv` tool (`check` / `resolve` / `dismiss`; dismissals persist in `.agentz/devenv.json`).
- `app_control` is now a tiered, audited settings tool: `describe_settings`, free / privileged / locked fields (secrets and authorization switches are locked; safety, harness and routing fields prompt every time), field-level diffs, `append_instructions` (append-only), assistant/team `get` / `update` / `delete`, `list_changes` and `rollback`, plus a per-session write rate limit.
- Settings panel: "Agent change log" with one-click rollback.

## [0.7.3] - 2026-10-01

### Fixed

- Chat now stays pinned to the newest message through tool calls (CodeZ and WorkZ); content growth is no longer mistaken for the user scrolling up.
- Light theme: settings-saved toast, file diff cards, tool status colors, tool trace output, Markdown fallback blocks, mermaid blocks, collaboration board CLI output and the notebook extension are now readable.
- LSP tool: rust-analyzer / typescript-language-server / pyright / clangd are now found in `~/.cargo/bin`, the npm global dir and other per-user tool dirs even when the app inherits a trimmed PATH (piscis-engine v0.8.67).

## [0.7.2] - 2026-10-01

### Added

- Model settings: temperature, top_p and thinking mode for the main model and each multi-model entry; per-model streaming override.
- Model settings: base URL is auto-filled with the provider default when switching provider (also in the multi-model editor); OpenAI now has a base URL field.

### Fixed

- Custom base URL is now honored for every provider (DeepSeek, Qwen, Kimi, MiniMax, Zhipu, Anthropic); previously the engine ignored it for all but OpenAI/custom. Requires piscis-engine v0.8.66.

## [0.7.1] - 2026-10-01

### Added

- WorkZ sidebar: "Open this project in CodeZ" button on each project (switches the CodeZ project and shows CodeZ).

## [0.7.0] - 2026-10-01

### Added

- **WorkZ projects and sessions**: the sidebar is organized as Projects (directory or repository) -> sessions, plus "Sessions without project". Add or remove projects from the sidebar; projects opened in CodeZ are registered automatically.
- **Plain sessions work without opening a folder**: they run in a default working directory (configurable in Settings, falls back to a `workspace` folder in the app data directory). The Composer has a working-directory picker (default, recent, choose folder); the choice is remembered per session.
- Settings: default working directory and the list of registered projects.

### Fixed

- Light theme: Markdown code blocks no longer render as black on black (themed code background and a light highlight.js palette).

### Known limitations

- Plain sessions have no worktree isolation and no repo Wiki; the agent journal for them is written under the chosen working directory.

## [0.6.11] - 2026-10-01

### Added

- **Code map**: new title-bar entry with a module dependency graph (expand to files), a size/90-day-churn treemap and a detail sidebar (imports, imported-by, open in editor, send to agent).
- **`symbol_search` / `impact` tools**: tree-sitter symbol and call index (Rust, TS/JS, Python, Go), persisted in `.agentz/graph.db`, for finding definitions and the callers/files affected by a change.
- **Call graph view** in the Code map: pick a function to see its callers and callees.
- Code map dependency graph now uses ELK layered layout.
- **Real LSP client** for the `lsp` tool; `read_lints` falls back to `cargo check` / `tsc` when no language server exists.
- Delegated sub-agents can read dependency sources (cargo registry, node_modules).

### Changed

- Search ranking favors code over docs; graph tools explain when the index is still building; the system prompt now teaches a locate -> pin down -> impact -> verify workflow.
- Turns have no default wall clock; a timed-out turn resumes automatically. Closing the window while turns run asks for confirmation and cancels them cleanly.
- Wiki menu: "Code map" plus "Generate architecture doc".

## [0.6.10] - 2026-10-01

### Fixed

- **Session restore**: CodeZ and WorkZ reopen the last active session/task after a restart.
- **Timeout notice**: clearer wording; partial output is kept.

## [0.6.9] - 2026-10-01

### Fixed

- **Streaming**: every token rendered twice because an `onChatEvent` subscription leaked when its effect was cleaned up before the listener registered; subscriptions are now disposal-safe.
- **Layout**: raising the UI font scale left blank strips on the right/bottom (percent size was divided by the zoom factor).
- **Interrupted turns**: a reply streaming when an error/timeout/stop hit is now persisted, tool calls and results are rebuilt from history, and the session id is adopted from events so the next message no longer starts a new session.
- **Toasts**: the always-empty capsule at the bottom (exit/settings toast) now shows its text; stuck toasts in CodeZ/WorkZ are cleared by a single timer.
- **Turn timeout**: no longer a hard failure; partial output and open todos are kept and the turn auto-resumes (max 2).
- **Interactive cards**: a pending `chat_ui` card no longer leaks into a new/switched session.

### Changed

- **Engine**: upgrade `piscis-engine` to v0.8.64 (RobotZ v0.1.8). Fixes DeepSeek `tool_call_ids did not have response messages` for parallel tool calls, makes `file_edit` tolerate CRLF/LF mismatches in multi-line edits, and broadens DeepSeek thinking-mode detection.
- **Tool calls** are shown inline, interleaved with the reply text, with a grey one-line result preview; persisted history keeps the tool trace.
- **Session restore** loads newest-first in pages, opens on the latest message and lazy-loads older messages on scroll-up.

## [0.6.8] - 2026-09-29

### Performance

- **Session history**: mount only the newest 50 chat turns and restore 10 older turns per upward-scroll request, keeping persisted history intact while bounding WebKit DOM work.
- **Tool output**: cap the duplicate UI-side result retained for a tool invocation at 64 KiB, preserving diagnostic head/tail text without allowing one command to exhaust renderer memory.

## [0.6.7] - 2026-09-29

### Performance

- **Chat / Composer**: isolate completed Markdown turns from Composer keystrokes, virtualize offscreen chat layout and batch textarea autosizing to eliminate long-history input lag and code-block flicker.
- **Editor**: retain Monaco file models between edits and enable large-file rendering safeguards, avoiding controlled-buffer scroll jitter and expensive minimap/soft-wrap work for large documents.

## [0.6.6] - 2026-09-28

### Fixed

- **CI / desktop host**: make the workspace pass the current stable Rust Clippy gate, preventing release builds from failing on needless map iteration, a single-pattern match, and a large `ToolResult` error value.

## [0.6.5] - 2026-09-28

### Fixed

- **WebView security**: enable a restrictive Tauri CSP while retaining required local LSP, model API, asset and Monaco worker sources.
- **Inline edit**: discard stale async edit proposals after a tab, Monaco model or request generation changes.
- **Git**: report per-file failures from Discard All instead of silently hiding them.

## [0.6.4] - 2026-09-28

### Fixed

- **Agent harness**: restore real permission confirmation for main chat, replace blocking browser dialogs with IDE approval cards, preserve active Todo state, raise the configurable iteration default to 200, and emit lifecycle diagnostics for text-only exits, cancellations and failures.
- **LSP/editor**: stabilize document URI/session handling and protect inline-edit reject from accidentally undoing subsequent user edits.
- **AI completion**: cancel stale per-document completion requests in both the editor and host process.
- **Git**: use NUL-delimited porcelain status parsing and validate selected nested repository roots for diff/add/reset/discard operations.
- **Markdown security**: use one lazy strict Mermaid loader, sanitize rendered SVG in chat and preview surfaces, and isolate external links.
- **Plan mode**: remove duplicate Plan/Agent decisions and preserve unfinished Todo work across follow-up messages.

## [0.6.2] - 2026-06-25

### Fixed

- **Windows release build**: add `tauri.windows.conf.json` so Windows builds only the NSIS `.exe` and skips the WiX MSI (the large preinstall resource set made `light.exe` fail).

## [0.6.1] - 2026-06-25

### Added

- **Wiki graph index status indicator**: the title-bar Wiki icon changes color with index state (amber = building, green = done, red = failed); the menu item shows the node count and a status label.

### Fixed

- **Crash when rebuilding the graph index**: Wiki rebuilds are queued in the background and no longer block UI polling; `graph.db` writes are locked and use `busy_timeout`; `bundled/` is skipped during scanning; the worker uses `catch_unwind` to contain panics.

## [0.6.0] - 2026-06-28

### Added

- **CodeGraph-style background graph index**: remove the React Flow graph UI; a single debounced `graph_index` worker rebuilds `.agentz/graph.db` automatically; the agent tool `graph_explore` (source + blast radius) and `@graph` now call `explore_graph`.
- **Cloud marketplace source setting**: the Resource Library can set the official marketplace backend URL; development builds default to `http://localhost:8137`, release builds to `https://www.dimnuo.com`.
- **Monaco language detection**: syntax highlighting switches automatically by file extension (TS/RS/Py, etc.).
- **CodeBuddy preinstalled resources**: on first launch, `bundled/preinstall` is copied into the global config (write-if-absent); adds 100+ agent variants, 40+ slash commands and several skills; compatibility audit pipeline (`lint:preinstall` / `verify:preinstall`).
- **Slash commands**: Composer `/` completion; the backend expands the prompt and can optionally restrict the tool set.
- **Project templates**: when opening a folder without `.agentz`, optionally apply a CodeBuddy rules/hooks template.

### Changed

- **IDE side panel**: keep only Chat; remove the graph tab and the Wiki "Open graph" entry.
- **Wiki "Rebuild graph"**: now queues a background index build (`graph_index_rebuild`) instead of opening `graph.json`.
- **Resource Library**: the Discover page gains the cloud marketplace source setting; style and layout polish.
- **Kernel `piscis-engine v0.8.62`**, **RobotZ `v0.1.6`**: aligned with the merged engine release.
- Preinstalled resources are normalized for AgentZ; 142 incompatible/duplicate resources are excluded (see `bundled/codebuddy/exclude.json`).

### Fixed

- **CI**: eslint ignores `bundled/`, `scripts/`, `.cache/`; fix the marketplace `dead_code` clippy warning.

## [0.5.10] - 2026-06-13

### Fixed

- **Composer skill description toast**: the tooltip shown when hovering a skill in CodeZ / WorkZ now uses theme CSS variables (background, text, border), so light mode no longer shows gold text on black.

## [0.5.9] - 2026-06-13

### Fixed

- **Composer dropdowns**: the mode, model, skill and other pickers below the CodeZ / WorkZ input now use viewport `fixed` positioning so the chat side panel's `overflow` no longer clips their right edge.

## [0.5.8] - 2026-06-13

### Added

- **WorkZ collaboration board**: in-progress task cards embed a 2-line CLI window showing live Koi streaming output.
- **Skill uninstall protection**: a skill referenced by an anonymous agent created via "Generate from skill" can only be uninstalled after that agent is deleted.

### Changed

- **Resource Library UI**: content-area padding and book-tab category labels; fix the Discover page `MarketGridView` misusing the pill style (huge rounded boxes); empty lists show a lightweight hint.
- **Composer skill list**: the list shows names only; descriptions appear in a toast on hover.
- **Anonymous agents**: the built-in tag sits on the same line as the name; the action for built-in items is now "Redefine"; the hook save button label is shortened to "Save hook".
- **Workflow designer**: fits and centers the view after opening and after auto-layout (waits for the wide-panel animation to finish before `fitView`).
- **WorkZ copy**: subtitle and team-mode empty-state i18n updated (the changes popover is in the top-right corner).

## [0.5.7] - 2026-06-13

### Fixed

- **Windows icons**: regenerate `icon.ico` with 16–256px frames (was single 16×16, blurry on HiDPI).
- **Release CI**: `cargo fetch` retry + `CARGO_NET_RETRY` for flaky crates.io; job `timeout-minutes` to avoid zombie runners.

## [0.5.6] - 2026-06-13

### Changed

- **Kernel `piscis-engine v0.8.60`**: cross-platform plan path validation fix from engine CI.

## [0.5.5] - 2026-06-12

### Added

- **Unified Resource Library**: the title-bar Store icon opens the "Resource Library" panel, merging the installed, discover and compose views for skills, tools, agents, teams, connectors and anonymous agents; Settings keeps only models, message channels, extensions, rules and hooks.
- **WorkZ general agent**: skill/connector multi-select below the input; empty lists deep-link to the Resource Library Discover page.
- **Collaboration improvements**: pools isolated by `team_id` / `workflow_run_id` (`piscis-engine v0.8.59`), depends_on waiting UI, patrol/heartbeat, connector allowlist.

### Changed

- Settings "Assistant" renamed to "Message channels"; anonymous-agent copy and Resource Library i18n unified (Chinese and English).
- Remove MarketplacePanel, ClawHubPanel and the Skills/Studio/Sub-agents/Connectors tabs in Settings.

## [0.5.4] - 2026-06-12

### Added

- **WorkZ collaboration overhaul**: coordinator `pool_session_id` binding, `swarm_coordinator` convergence protocol, six-layer **Stop Gate** prompt for member Koi, pools isolated by `team_id`, a dedicated pool per workflow run, depends_on waiting UI, patrol/heartbeat, workflow driver mutual exclusion and fail-fast LLM branches.
- **CodeZ Browser E2E**: `browser-changed` event sync, auto-open Browser tab on agent actions, close guard when agent is active.
- **Browser automation**: RobotZ `snapshot`/`ref`/`lock`/`fill`, assert DSL (`assert_url`, `assert_visible`, `assert_text`), `wait_for_text`.
- **Kernel alignment**: `piscis-engine v0.8.58` (`web_fetch`, `piscis-ide-tools`), shared `robotz-browser v0.1.2` with IDE panel.
- **Skills / debug**: `codez-e2e-testing` skill; `debug_scenarios_list` with four browser regression prompts.

### Changed

- System prompt and Plan mode docs for `web_fetch` vs `browser` E2E workflow.
- `toolDisplay` summaries for `browser` and `web_fetch`.

## [0.5.3] - 2026-06-10

### Fixed

- **Workflow designer toolbar**: add-node and auto-layout buttons now share a fixed 28px height with aligned glyphs and labels.

## [0.5.2] - 2026-06-10

Complete i18n coverage for IDE explorer controls, git panel, unsaved prompts, and interactive chat forms.

### Fixed

- **Explorer**: expand-all / collapse-all tooltips showed raw keys (`ide.expandAll`) instead of translated text.
- **Git panel**: `noGitRepos` message; **editor**: unsaved close confirmations.
- **Interactive cards**: all validation and wizard strings now localized (EN + ZH).

## [0.5.1] - 2026-06-10

Workflow designer UX — structured branch/loop conditions, auto fit view, and edge flow animation.

### Added

- **Condition builder** for workflow branch (expr) and loop `exit_when`: pick blackboard key, operator, and value with live expression preview; advanced raw-text mode still available.
- **Expr branch paths**: true/false target dropdowns auto-set edge labels; graph validation for missing paths and unknown keys.

### Changed

- **Workflow canvas** auto fit view on open and after auto-layout; edge dash animation flows source → target (arrow direction).

## [0.5.0] - 2026-06-10

Trusted skill evolution — quadrant storage, background review, Curator, and Settings UI.
Requires **piscis-engine v0.8.57**.

### Added

- **Quadrant skill storage**: `skills/installed/`, `.draft/`, `learned/`, `.archive/` under the global config dir.
- **`skill_manage` tool**: agent-mode controlled writes to draft/learned skills (`safe_join` path guard).
- **Background review**: post-turn memory extract + skill review fork (configurable via `skill_evolution` in settings).
- **Curator**: stale marking, archive, LLM merge; idle scheduler every 30 minutes.
- **Memory hardening**: L2 compaction (3×) triggers session memory consolidation.
- **Settings → Skills**: evolution panel (promote/discard/lock), Curator controls, review toggle.
- **Global skill DB**: `{config_dir}/piscis.db` for skill metadata/revisions (separate from project session DB).

### Changed

- **ClawHub install** targets `skills/installed/` and registers skills in the global DB.
- **piscis-engine** dependency bumped to **v0.8.57**.

## [0.4.6] - 2026-06-09

Edge drawer polish, explorer expand/collapse, and faster git refresh after agent edits.

### Changed

- **Global edge drawer**: compact number badge (no label overlap with title bar);
  changes and artifacts merged into one panel with explicit close; flat artifact list.
- **CodeZ chat**: code blocks show copy only — removed Apply-to-editor button.
- **Context ring**: progress ring and percentage both use `totalInputBudget`.

### Added

- **Explorer**: expand-all / collapse-all toolbar buttons.
- **Agent turns**: emit `ide-file-changed` after file-modifying tools so git status
  and the file tree refresh even when inotify is delayed.

## [0.4.5] - 2026-06-08

WorkZ-first startup, per-mode model memory, and quieter composer placeholders.

### Changed

- **First launch** opens **WorkZ** by default; later launches restore the mode you
  exited in (saved in workspace layout).
- **CodeZ / WorkZ** title-bar toggle: WorkZ is listed before CodeZ.
- **Model picker** selections are saved independently for CodeZ and WorkZ and
  restored on the next app start.
- **Composer placeholder** text is smaller and closer to the background so it is
  less distracting.

### Added

- **WorkZ**: full artifact preview (images, PDF, Markdown, HTML, code), tree-style
  artifacts drawer, worktree path resolution, three-tab task view (main / Koi
  chatroom / coordination log), task-bound team mode, and sidebar status fixes.
- **CodeZ**: global edge drawer for git changes and artifacts; inline file diff
  cards after agent turns; task-card composer layout; Flash LLM session titles for
  CodeZ and WorkZ.
- **Extension host**: dev build sync, ready-handshake race fix, and more reliable
  `$initialize` startup.

### Fixed

- CodeZ black screen from `UserMessage` / `chatFileRefs` parse bugs and duplicate
  React keys in tool steps.
- Composer image chips persisting after send (async paste + attach replay).
- Extension host RPC timeouts and stale `host.js` in dev builds.
- Browser viewport CDP API for chromiumoxide 0.9.

## [0.4.4] - 2026-06-08

Replace native `<select>` dropdowns with theme-aware `DropdownSelect` so popup
lists match the dark UI (fixes unreadable white/gray OS menus in Tauri).

### Changed

- **WorkZ**: team and agent pickers above the goal input now use the same styled
  menu as CodeZ composer (assistant / skills / model).
- **CodeZ composer**: menu implementation consolidated into shared `DropdownSelect`.
- **Settings, Studio, Workflow designer, Connectors, Hooks, IM assistants**:
  all form selects migrated to `DropdownSelect`.
- **`chat_ui` forms**, project picker, and bottom-panel output channel selector
  also use the shared component.

## [0.4.3] - 2026-06-07

Rich assistant message rendering aligned with OpenPiscis, plus CI clippy fix
from v0.4.2.

### Added

- Agent chat markdown: **Mermaid** diagrams (` ```mermaid `), **HTML** (inline or
  ` ```html ` blocks, sanitized), **KaTeX** math (`$…$` / `$$…$$`), GFM tables
  with horizontal scroll, and clickable images.
- `chat_ui` card `text` / `section.description` blocks now render markdown
  (mermaid, HTML, formulas) instead of plain text.
- Render error boundary: malformed markdown falls back to a code block instead of
  breaking the chat pane.

### Fixed

- `WorkspaceCloseGate`: implement `Default` so `cargo clippy -D warnings` passes
  in CI (Desktop host job).

## [0.3.1] - 2026-06-07

Production-readiness release: CI quality gates, test coverage, logging, and
release documentation. Still **unsigned / manual download** — see
[`RELEASE.md`](RELEASE.md).

### Added

- CI gates: `cargo test`, `cargo clippy -D warnings`, `npm test`, ESLint.
- Frontend `vitest` suite for `validateGraph`; Rust unit tests for workflow
  routing (`branch_target`, `loop_step`, `fault_decision`) and run persistence.
- Daily-rolling file logs at `{config}/logs/agentz.log` (plus stdout).
- `CHANGELOG.md`, `LICENSE`, `.env.example`, `RELEASE.md`.

### Changed

- Workflow runner and persistence refactored for testability (no behavior change).
- Swarm patrol hardened against poisoned locks and single-round panics.
- Brand cleanup: AgentZ naming in LSP bridge, DingTalk UA, i18n hints.
- `extension-host` version aligned to `0.3.1`.

## [0.3.0] - 2026-06

First publicly released build. Distributed **unsigned / manual download** across
Linux (x86_64 + aarch64), Windows (x86_64 + aarch64) and macOS (Apple Silicon +
Universal); see [`RELEASE.md`](RELEASE.md) for install notes.

### Added

- **Teams: dual execution modes.** A team can now run in one of two modes:
  - **Swarm** — emergent, coordinator-driven collaboration. Member agents share
    an organizational spec (`org_spec`) which is now injected into every member
    turn, and a background patrol recovers stale tasks and activates pending
    todos so swarm runs do not stall.
  - **Workflow** — deterministic, graph-driven execution with `start` / `end` /
    `agent` / `branch` / `loop` / `human` nodes, a shared blackboard, branch
    conditions (LLM classification or simple expression), bounded loops, and a
    total-step circuit breaker.
- **Workflow designer** — a React Flow canvas with node inspector, semantic edge
  coloring/labels, auto-layout, and live graph validation.
- **Workflow run experience** — live run panel with streaming agent output,
  human-in-the-loop steps, cancel, and re-run; plus a run-history browser with
  live updates, per-run delete, and clear-finished.
- **Node-level fault tolerance** — agent nodes support `max_retries` and an
  `on_error` policy (`fail` or `skip`).
- Built-in "Code Review Loop" sample workflow team.

### Changed

- Coordinator preamble (role + `org_spec`) is now injected only on the first
  turn of a swarm session instead of repeating every turn.

### Quality / tooling

- Extracted pure decision functions (`branch_target`, `loop_step`,
  `fault_decision`) and `&Path` persistence cores for unit testing.
- Added Rust unit tests (routing, loop bounds, retry/skip, run persistence
  guards) and a frontend `vitest` suite covering `validateGraph`.
- CI now runs `cargo test`, `cargo clippy -D warnings`, `npm test`, and ESLint;
  added Prettier config and `lint`/`format` scripts.
- Hardened the swarm patrol against poisoned locks and single-round panics.

[0.4.5]: https://github.com/njbinbin-piscis/AgentZ/releases/tag/v0.4.5
[0.4.4]: https://github.com/njbinbin-piscis/AgentZ/releases/tag/v0.4.4
[0.4.3]: https://github.com/njbinbin-piscis/AgentZ/releases/tag/v0.4.3
[0.3.1]: https://github.com/njbinbin-piscis/AgentZ/releases/tag/v0.3.1
[0.3.0]: https://github.com/njbinbin-piscis/AgentZ/releases/tag/v0.3.0
