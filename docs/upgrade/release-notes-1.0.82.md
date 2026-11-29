# AgentZ 1.0.82 release notes

Release date: 2026-11-30. See the 1.0.82 entry in `CHANGELOG.md`.

## Added

- **VS Code extension ecosystem compatibility (host version `1.105.0`)**:
  - Soft-compat `engines.vscode` handling with UI warnings, missing `vscode.*` API proxy telemetry, and Open VSX compatible-version download fallback.
  - Declarative `contributes.languages`, TextMate grammars (`vscode-textmate` + bundled `vscode-oniguruma` `onig.wasm` with Monaco token scope mapping), and reactive `contributes.iconThemes` with a switcher in the Extensions panel.
  - Custom editors (`contributes.customEditors` + `window.registerCustomEditorProvider`) integrated into `FileViewer` and `useCodezWorkspace` (supports binary files, absolute path resolution, and webview resource cleanup on close/unmount).
  - Full language, editor, and workspace API expansion: `TypeDefinition`, `Implementation`, `Rename`, `FoldingRange`, `CodeLens`, `DocumentLink`, `DocumentRangeFormatting`, `SemanticTokens`, `InlayHints`, `ColorProvider`, `OnTypeFormatting`, `WorkspaceSymbol`, `setLanguageConfiguration`, `registerTextDocumentContentProvider`, `registerFileSystemProvider`, `workspace.applyEdit` (open models and disk fallback), file lifecycle events (save/create/delete/rename), `TextEditor.edit`/`insertSnippet`/`setDecorations`/`revealRange`, `window.tabGroups`, `registerWebviewViewProvider`, native file dialogs, and OS keychain-protected `ExtensionContext.secrets`.

## Fixed

- `vscode.window` namespace proxy now preserves live getters (`activeTextEditor`, `visibleTextEditors`, `terminals`, `activeTerminal`) instead of evaluating them once at extension activation.
- Added `'wasm-unsafe-eval'` to Tauri renderer `csp` and `devCsp` so bundled `onig.wasm` loads in packaged desktop builds.

## Verification

- `npm --prefix extension-host run typecheck` and `node extension-host/dist/smoke.js` (66 assertions including real unpacked E2E extension): pass.
- `npm test -- --run` (109 files, 566 tests): pass.
- `npm run build` (`tsc && vite build`, including `dist/assets/onig-*.wasm`): pass.
- `cargo check --manifest-path src-tauri/Cargo.toml --lib --tests`: pass.
