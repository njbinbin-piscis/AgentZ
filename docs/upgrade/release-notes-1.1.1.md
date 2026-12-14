# AgentZ 1.1.1 release notes

Release date: 2026-12-14. See the 1.1.1 entry in `CHANGELOG.md`.

## Fixed

- Fixed two Unix-only Rust build errors introduced in `1.1.0` (`UnixManagedResult::Completed` return wrapping in `proc_unix_sandbox.rs` and unused `std::path::PathBuf` import under `-D warnings` in `code_run.rs`), restoring full Linux (`.deb` + AppImage, x86_64/aarch64) and macOS (`.dmg`, aarch64/Universal) release bundles alongside Windows.

## Upgrade notes

- Includes all `1.1.0` features (AgentZ Native Plugin Framework v1, Linux/macOS `shell` & `code_run` runner/sandbox, and unified 3-tier command & browser permission policy).
