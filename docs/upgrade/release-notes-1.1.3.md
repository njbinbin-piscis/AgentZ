# AgentZ 1.1.3 release notes

Release date: 2026-12-14. See the 1.1.3 entry in `CHANGELOG.md`.

## Fixed

- **Platform-specific Open VSX extension installs (Linux/macOS/Windows).** AgentZ now resolves the current host's VS Code / Open VSX `targetPlatform` (`linux-x64`, `linux-arm64`, `alpine-*`, `darwin-*`, `win32-*`) and downloads platform-specific `.vsix` packages (such as `rust-lang.rust-analyzer@linux-x64.vsix`) instead of the binary-less `universal` package that triggered *"Unfortunately we don't ship binaries for your platform yet"*.
- **Unix `.vsix` executable permissions & clean upgrade.** Unpacking a `.vsix` on Linux/macOS now restores zip Unix permission modes (plus `+x` fallback for ELF/Mach-O/shebang binaries) and removes stale installed folders for the same extension ID before installing the new package.
- **CI hygiene.** Ignored nested `**/dist/**` artifacts in `eslint.config.js` and cleared remaining `clippy` warnings (`unnecessary_sort_by`, `derivable_impls`).

## Upgrade notes

- If you previously installed `rust-analyzer` (or another platform-binary extension) on Linux/macOS under an earlier version, click **Install** again in Extensions (or uninstall & reinstall) to replace the old `universal` copy with the native platform build.
