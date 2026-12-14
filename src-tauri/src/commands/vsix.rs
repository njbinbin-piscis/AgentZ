//! VS Code `.vsix` contribution-point ingestion.
//!
//! A `.vsix` is a zip whose `extension/package.json` declares `contributes.*`.
//! Per the design (`agentz-design.md` §10) we consume only the **declarative**
//! data — color themes and snippets here — and never execute extension JS.
//! TextMate grammars and LSP servers are handled elsewhere / left for later.

use std::io::Read;
use std::path::{Path, PathBuf};

use serde::Serialize;
use serde_json::Value;
use tauri::AppHandle;

use crate::commands::data_scope::resolve_global_config_dir;

/// A color theme contributed by the extension.
#[derive(Debug, Serialize)]
pub struct VsixTheme {
    pub label: String,
    pub ui_theme: String,
    /// Raw theme JSON (may be JSONC — the frontend parses tolerantly).
    pub content: String,
}

/// A snippet set contributed for a language.
#[derive(Debug, Serialize)]
pub struct VsixSnippetSet {
    pub language: String,
    pub content: String,
}

/// The subset of a `.vsix` manifest AgentZ can consume.
#[derive(Debug, Serialize)]
pub struct VsixManifest {
    pub name: String,
    pub display_name: String,
    pub publisher: String,
    pub version: String,
    pub themes: Vec<VsixTheme>,
    pub snippets: Vec<VsixSnippetSet>,
    /// Language ids declared by `contributes.languages` (informational).
    pub languages: Vec<String>,
}

type Archive = zip::ZipArchive<std::fs::File>;

fn read_entry(archive: &mut Archive, name: &str) -> Option<String> {
    let mut f = archive.by_name(name).ok()?;
    let mut s = String::new();
    f.read_to_string(&mut s).ok()?;
    Some(s)
}

/// Resolve a `contributes.*.path` (relative to the extension root) to its zip
/// entry name, e.g. `./themes/dark.json` -> `extension/themes/dark.json`.
fn entry_for(path: &str) -> String {
    let clean = path.trim_start_matches("./").trim_start_matches('/');
    format!("extension/{clean}")
}

/// Inspect a `.vsix` and return its consumable contribution points.
#[tauri::command]
pub fn import_vsix(path: String) -> Result<VsixManifest, String> {
    let file = std::fs::File::open(&path).map_err(|e| format!("open {path}: {e}"))?;
    let mut archive =
        zip::ZipArchive::new(file).map_err(|e| format!("not a valid .vsix (zip): {e}"))?;

    let pkg_raw = read_entry(&mut archive, "extension/package.json")
        .ok_or_else(|| "extension/package.json not found in .vsix".to_string())?;
    let pkg: Value =
        serde_json::from_str(&pkg_raw).map_err(|e| format!("invalid package.json: {e}"))?;

    let str_field = |k: &str| {
        pkg.get(k)
            .and_then(|v| v.as_str())
            .unwrap_or_default()
            .to_string()
    };
    let name = str_field("name");
    let display_name = {
        let d = str_field("displayName");
        if d.is_empty() {
            name.clone()
        } else {
            d
        }
    };
    let publisher = str_field("publisher");
    let version = str_field("version");

    let contributes = pkg.get("contributes");

    let mut themes = Vec::new();
    let mut snippets = Vec::new();
    let mut languages = Vec::new();

    if let Some(c) = contributes {
        if let Some(arr) = c.get("themes").and_then(|v| v.as_array()) {
            for t in arr {
                let label = t
                    .get("label")
                    .and_then(|v| v.as_str())
                    .unwrap_or("Theme")
                    .to_string();
                let ui_theme = t
                    .get("uiTheme")
                    .and_then(|v| v.as_str())
                    .unwrap_or("vs-dark")
                    .to_string();
                if let Some(p) = t.get("path").and_then(|v| v.as_str()) {
                    if let Some(content) = read_entry(&mut archive, &entry_for(p)) {
                        themes.push(VsixTheme {
                            label,
                            ui_theme,
                            content,
                        });
                    }
                }
            }
        }
        if let Some(arr) = c.get("snippets").and_then(|v| v.as_array()) {
            for s in arr {
                let language = s
                    .get("language")
                    .and_then(|v| v.as_str())
                    .unwrap_or_default()
                    .to_string();
                if let Some(p) = s.get("path").and_then(|v| v.as_str()) {
                    if let Some(content) = read_entry(&mut archive, &entry_for(p)) {
                        snippets.push(VsixSnippetSet { language, content });
                    }
                }
            }
        }
        if let Some(arr) = c.get("languages").and_then(|v| v.as_array()) {
            for l in arr {
                if let Some(id) = l.get("id").and_then(|v| v.as_str()) {
                    languages.push(id.to_string());
                }
            }
        }
    }

    Ok(VsixManifest {
        name,
        display_name,
        publisher,
        version,
        themes,
        snippets,
        languages,
    })
}

// ── Full extension installation (unpack + manage) ───────────────────────────
//
// Unlike `import_vsix` (which only reads declarative theme/snippet data), these
// commands unpack the whole `.vsix` so the Node extension host can require its
// `main` entry and run its JS against the `vscode` API.

/// An installed extension as seen by the extension host.
#[derive(Debug, Serialize, Clone)]
pub struct InstalledExtension {
    pub id: String,
    pub name: String,
    pub publisher: String,
    pub version: String,
    pub display_name: String,
    pub description: String,
    pub main: Option<String>,
    /// Absolute path to the unpacked `extension/` directory.
    pub extension_path: String,
    pub activation_events: Vec<String>,
    pub contributes: Value,
    pub enabled: bool,
}

/// `{config}/extensions`
fn extensions_root(app: &AppHandle) -> Result<PathBuf, String> {
    let dir = resolve_global_config_dir(app)?.join("extensions");
    std::fs::create_dir_all(&dir).map_err(|e| format!("create extensions dir: {e}"))?;
    Ok(dir)
}

/// Return the extensions root directory (the host scans this on init).
#[tauri::command]
pub fn vsix_extensions_dir(app: AppHandle) -> Result<String, String> {
    Ok(extensions_root(&app)?.display().to_string())
}

/// Map `(os, arch, is_alpine)` to the VS Code / Open VSX `targetPlatform` slug.
pub(crate) fn detect_vsix_target_platform(os: &str, arch: &str, is_alpine: bool) -> &'static str {
    match (os, arch, is_alpine) {
        ("linux", "x86_64", true) => "alpine-x64",
        ("linux", "aarch64", true) => "alpine-arm64",
        ("linux", "x86_64", false) => "linux-x64",
        ("linux", "aarch64", false) => "linux-arm64",
        ("linux", "arm", false) => "linux-armhf",
        ("macos", "x86_64", _) => "darwin-x64",
        ("macos", "aarch64", _) => "darwin-arm64",
        ("windows", "x86_64", _) => "win32-x64",
        ("windows", "aarch64", _) => "win32-arm64",
        _ => "universal",
    }
}

fn is_alpine_linux() -> bool {
    #[cfg(target_os = "linux")]
    {
        cfg!(target_env = "musl") || Path::new("/etc/alpine-release").exists()
    }
    #[cfg(not(target_os = "linux"))]
    {
        false
    }
}

/// Return the VS Code / Open VSX `targetPlatform` for the current host
/// (e.g. `linux-x64`, `linux-arm64`, `darwin-arm64`, `win32-x64`).
#[tauri::command]
pub fn vsix_target_platform() -> String {
    detect_vsix_target_platform(
        std::env::consts::OS,
        std::env::consts::ARCH,
        is_alpine_linux(),
    )
    .to_string()
}

#[cfg(any(unix, test))]
fn looks_like_unix_executable(bytes: &[u8]) -> bool {
    if bytes.starts_with(b"\x7fELF") || bytes.starts_with(b"#!") {
        return true;
    }
    if bytes.len() >= 4 {
        let magic = &bytes[..4];
        if matches!(
            magic,
            [0xFE, 0xED, 0xFA, 0xCE]
                | [0xCE, 0xFA, 0xED, 0xFE]
                | [0xFE, 0xED, 0xFA, 0xCF]
                | [0xCF, 0xFA, 0xED, 0xFE]
                | [0xCA, 0xFE, 0xBA, 0xBE]
                | [0xBE, 0xBA, 0xFE, 0xCA]
        ) {
            return true;
        }
    }
    false
}

/// Compute the Unix permission mode to apply after extracting a `.vsix` entry.
/// Preserves zip execute bits and ensures native ELF/Mach-O/shebang binaries
/// remain executable even if the archive was built without Unix mode metadata.
#[cfg(any(unix, test))]
pub(crate) fn desired_unix_mode(unix_mode: Option<u32>, bytes: &[u8]) -> Option<u32> {
    let raw = unix_mode.map(|m| m & 0o777).filter(|m| *m != 0);
    let is_exec = looks_like_unix_executable(bytes);
    match raw {
        Some(m) if is_exec && (m & 0o111) == 0 => Some(m | 0o755),
        Some(m) => Some(m | 0o600),
        None if is_exec => Some(0o755),
        None => None,
    }
}

fn read_package_json(dir: &Path) -> Option<Value> {
    let pkg = dir.join("package.json");
    let raw = std::fs::read_to_string(pkg).ok()?;
    serde_json::from_str(&raw).ok()
}

fn parse_installed(folder: &Path) -> Option<InstalledExtension> {
    // `.vsix` unpacks with an `extension/` subdir; support flat layout too.
    let inner = folder.join("extension");
    let ext_dir = if inner.join("package.json").exists() {
        inner
    } else {
        folder.to_path_buf()
    };
    let pkg = read_package_json(&ext_dir)?;
    let s = |k: &str| {
        pkg.get(k)
            .and_then(|v| v.as_str())
            .unwrap_or_default()
            .to_string()
    };
    let name = s("name");
    if name.is_empty() {
        return None;
    }
    let publisher = {
        let p = s("publisher");
        if p.is_empty() {
            "unknown".to_string()
        } else {
            p
        }
    };
    let display = {
        let d = s("displayName");
        if d.is_empty() {
            name.clone()
        } else {
            d
        }
    };
    let activation_events = pkg
        .get("activationEvents")
        .and_then(|v| v.as_array())
        .map(|a| {
            a.iter()
                .filter_map(|v| v.as_str().map(String::from))
                .collect()
        })
        .unwrap_or_else(|| {
            if pkg.get("main").is_some() {
                vec!["*".into()]
            } else {
                vec![]
            }
        });
    let enabled = !folder.join(".disabled").exists();
    Some(InstalledExtension {
        id: format!("{publisher}.{name}"),
        name,
        publisher,
        version: s("version"),
        display_name: display,
        description: s("description"),
        main: pkg.get("main").and_then(|v| v.as_str()).map(String::from),
        extension_path: ext_dir.display().to_string(),
        activation_events,
        contributes: pkg.get("contributes").cloned().unwrap_or(Value::Null),
        enabled,
    })
}

/// Unpack a `.vsix` into the managed extensions dir and return its descriptor.
#[tauri::command]
pub fn vsix_install(app: AppHandle, path: String) -> Result<InstalledExtension, String> {
    let file = std::fs::File::open(&path).map_err(|e| format!("open {path}: {e}"))?;
    let archive =
        zip::ZipArchive::new(file).map_err(|e| format!("not a valid .vsix (zip): {e}"))?;
    install_from_archive(&app, archive)
}

/// Download a `.vsix` from a URL (e.g. Open VSX) and install it.
#[tauri::command]
pub async fn vsix_install_from_url(
    app: AppHandle,
    url: String,
) -> Result<InstalledExtension, String> {
    let bytes = reqwest::Client::new()
        .get(&url)
        .header("User-Agent", "AgentZ")
        .send()
        .await
        .map_err(|e| format!("download failed: {e}"))?
        .error_for_status()
        .map_err(|e| format!("download failed: {e}"))?
        .bytes()
        .await
        .map_err(|e| format!("read body failed: {e}"))?;
    let cursor = std::io::Cursor::new(bytes.to_vec());
    let archive =
        zip::ZipArchive::new(cursor).map_err(|e| format!("not a valid .vsix (zip): {e}"))?;
    install_from_archive(&app, archive)
}

/// Shared unpack routine over any seekable zip source.
fn install_from_archive<R: Read + std::io::Seek>(
    app: &AppHandle,
    mut archive: zip::ZipArchive<R>,
) -> Result<InstalledExtension, String> {
    // Read identity first to compute the install folder name (generic over R,
    // so this works for both file-backed and in-memory zip sources).
    let pkg_raw = {
        let mut f = archive
            .by_name("extension/package.json")
            .map_err(|_| "extension/package.json not found in .vsix".to_string())?;
        let mut s = String::new();
        f.read_to_string(&mut s)
            .map_err(|e| format!("read package.json: {e}"))?;
        s
    };
    let pkg: Value =
        serde_json::from_str(&pkg_raw).map_err(|e| format!("invalid package.json: {e}"))?;
    let name = pkg
        .get("name")
        .and_then(|v| v.as_str())
        .unwrap_or("extension");
    let publisher = pkg
        .get("publisher")
        .and_then(|v| v.as_str())
        .unwrap_or("unknown");
    let version = pkg
        .get("version")
        .and_then(|v| v.as_str())
        .unwrap_or("0.0.0");

    let root = extensions_root(app)?;
    let ext_id = format!("{publisher}.{name}");
    // Remove any previously installed version of the same extension (e.g. replacing
    // a broken universal package with a platform-specific package).
    if let Ok(entries) = std::fs::read_dir(&root) {
        for existing in entries.flatten() {
            let p = existing.path();
            if p.is_dir() {
                if let Some(parsed) = parse_installed(&p) {
                    if parsed.id == ext_id {
                        let _ = std::fs::remove_dir_all(&p);
                    }
                }
            }
        }
    }
    let folder = root.join(format!("{publisher}.{name}-{version}"));
    if folder.exists() {
        std::fs::remove_dir_all(&folder).map_err(|e| format!("clean existing install: {e}"))?;
    }
    std::fs::create_dir_all(&folder).map_err(|e| format!("create install dir: {e}"))?;

    // Extract every entry, preserving the archive's directory layout and Unix modes.
    for i in 0..archive.len() {
        let mut entry = archive
            .by_index(i)
            .map_err(|e| format!("zip entry {i}: {e}"))?;
        let entry_name = entry.name().to_string();
        // Guard against zip-slip.
        if entry_name.contains("..") {
            continue;
        }
        let out_path = folder.join(&entry_name);
        if entry.is_dir() {
            std::fs::create_dir_all(&out_path).ok();
            continue;
        }
        if let Some(parent) = out_path.parent() {
            std::fs::create_dir_all(parent)
                .map_err(|e| format!("mkdir {}: {e}", parent.display()))?;
        }
        let mut buf = Vec::new();
        entry
            .read_to_end(&mut buf)
            .map_err(|e| format!("read {entry_name}: {e}"))?;
        std::fs::write(&out_path, &buf).map_err(|e| format!("write {}: {e}", out_path.display()))?;
        #[cfg(unix)]
        if let Some(mode) = desired_unix_mode(entry.unix_mode(), &buf) {
            use std::os::unix::fs::PermissionsExt;
            std::fs::set_permissions(&out_path, std::fs::Permissions::from_mode(mode))
                .map_err(|e| format!("chmod {}: {e}", out_path.display()))?;
        }
    }

    parse_installed(&folder).ok_or_else(|| "failed to parse installed extension".to_string())
}

/// List all installed extensions.
#[tauri::command]
pub fn vsix_list(app: AppHandle) -> Result<Vec<InstalledExtension>, String> {
    let root = extensions_root(&app)?;
    let mut out = Vec::new();
    if let Ok(entries) = std::fs::read_dir(&root) {
        for entry in entries.flatten() {
            if entry.path().is_dir() {
                if let Some(ext) = parse_installed(&entry.path()) {
                    out.push(ext);
                }
            }
        }
    }
    out.sort_by(|a, b| a.id.cmp(&b.id));
    Ok(out)
}

fn find_install_folder(app: &AppHandle, id: &str) -> Result<PathBuf, String> {
    let root = extensions_root(app)?;
    for entry in std::fs::read_dir(&root)
        .map_err(|e| format!("read extensions dir: {e}"))?
        .flatten()
    {
        let p = entry.path();
        if p.is_dir() {
            if let Some(ext) = parse_installed(&p) {
                if ext.id == id {
                    return Ok(p);
                }
            }
        }
    }
    Err(format!("extension not installed: {id}"))
}

/// Uninstall an extension by id.
#[tauri::command]
pub fn vsix_uninstall(app: AppHandle, id: String) -> Result<(), String> {
    let folder = find_install_folder(&app, &id)?;
    std::fs::remove_dir_all(&folder).map_err(|e| format!("remove {}: {e}", folder.display()))?;
    Ok(())
}

/// Enable/disable an extension (a `.disabled` marker controls activation).
#[tauri::command]
pub fn vsix_set_enabled(app: AppHandle, id: String, enabled: bool) -> Result<(), String> {
    let folder = find_install_folder(&app, &id)?;
    let marker = folder.join(".disabled");
    if enabled {
        let _ = std::fs::remove_file(&marker);
    } else {
        std::fs::write(&marker, b"disabled").map_err(|e| format!("write marker: {e}"))?;
    }
    Ok(())
}

// ── OS-protected ExtensionContext.secrets storage ────────────────────────────
//
// Extension secrets are stored sealed in `<global_config_dir>/ext-secrets.json`
// using `piscis_kernel::security::secrets::SecretStore` (DPAPI on Windows,
// Keychain on macOS, Secret Service on Linux).

const EXT_SECRET_SEALED_PREFIX: &str = "sealed:";

fn ext_secrets_path(dir: &Path) -> PathBuf {
    dir.join("ext-secrets.json")
}

fn ext_secret_compound_key(extension_id: &str, key: &str) -> String {
    format!("{extension_id}\u{001f}{key}")
}

fn load_ext_secrets_map(path: &Path) -> std::collections::BTreeMap<String, String> {
    std::fs::read_to_string(path)
        .ok()
        .and_then(|s| serde_json::from_str(&s).ok())
        .unwrap_or_default()
}

fn save_ext_secrets_map(
    path: &Path,
    map: &std::collections::BTreeMap<String, String>,
) -> Result<(), String> {
    if let Some(parent) = path.parent() {
        std::fs::create_dir_all(parent).map_err(|e| format!("mkdir {}: {e}", parent.display()))?;
    }
    let text = serde_json::to_string_pretty(map).map_err(|e| e.to_string())?;
    std::fs::write(path, text).map_err(|e| format!("write {}: {e}", path.display()))
}

#[tauri::command]
pub fn ext_secret_get(
    app: AppHandle,
    extension_id: String,
    key: String,
) -> Result<Option<String>, String> {
    let dir = resolve_global_config_dir(&app)?;
    let map = load_ext_secrets_map(&ext_secrets_path(&dir));
    let ck = ext_secret_compound_key(&extension_id, &key);
    let Some(raw) = map.get(&ck) else {
        return Ok(None);
    };
    if let Some(hex) = raw.strip_prefix(EXT_SECRET_SEALED_PREFIX) {
        let store = piscis_kernel::security::secrets::SecretStore::new(&dir)
            .map_err(|_| "OS-protected secret store is unavailable".to_string())?;
        let plain = store
            .decrypt_hex(hex)
            .map_err(|_| "stored extension secret could not be unsealed".to_string())?;
        Ok(Some(plain))
    } else {
        Ok(Some(raw.clone()))
    }
}

#[tauri::command]
pub fn ext_secret_set(
    app: AppHandle,
    extension_id: String,
    key: String,
    value: String,
) -> Result<(), String> {
    let dir = resolve_global_config_dir(&app)?;
    let path = ext_secrets_path(&dir);
    let mut map = load_ext_secrets_map(&path);
    let store = piscis_kernel::security::secrets::SecretStore::new(&dir)
        .map_err(|_| "OS-protected secret store is unavailable".to_string())?;
    let hex = store
        .encrypt_hex(&value)
        .map_err(|_| "extension secret could not be sealed".to_string())?;
    map.insert(
        ext_secret_compound_key(&extension_id, &key),
        format!("{EXT_SECRET_SEALED_PREFIX}{hex}"),
    );
    save_ext_secrets_map(&path, &map)
}

#[tauri::command]
pub fn ext_secret_delete(
    app: AppHandle,
    extension_id: String,
    key: String,
) -> Result<(), String> {
    let dir = resolve_global_config_dir(&app)?;
    let path = ext_secrets_path(&dir);
    let mut map = load_ext_secrets_map(&path);
    if map
        .remove(&ext_secret_compound_key(&extension_id, &key))
        .is_some()
    {
        save_ext_secrets_map(&path, &map)?;
    }
    Ok(())
}

#[cfg(test)]
mod vsix_platform_tests {
    use super::{desired_unix_mode, detect_vsix_target_platform};

    #[test]
    fn detect_vsix_target_platform_maps_desktop_targets() {
        assert_eq!(detect_vsix_target_platform("linux", "x86_64", false), "linux-x64");
        assert_eq!(detect_vsix_target_platform("linux", "aarch64", false), "linux-arm64");
        assert_eq!(detect_vsix_target_platform("linux", "x86_64", true), "alpine-x64");
        assert_eq!(detect_vsix_target_platform("linux", "aarch64", true), "alpine-arm64");
        assert_eq!(detect_vsix_target_platform("macos", "aarch64", false), "darwin-arm64");
        assert_eq!(detect_vsix_target_platform("macos", "x86_64", false), "darwin-x64");
        assert_eq!(detect_vsix_target_platform("windows", "x86_64", false), "win32-x64");
        assert_eq!(detect_vsix_target_platform("windows", "aarch64", false), "win32-arm64");
        assert_eq!(detect_vsix_target_platform("freebsd", "x86_64", false), "universal");
    }

    #[test]
    fn desired_unix_mode_preserves_exec_bits_and_marks_native_binaries() {
        assert_eq!(desired_unix_mode(Some(0o100755), b"text"), Some(0o755));
        assert_eq!(desired_unix_mode(Some(0o100644), b"text"), Some(0o644));
        assert_eq!(desired_unix_mode(Some(0o100644), b"\x7fELF\x02\x01"), Some(0o755));
        assert_eq!(desired_unix_mode(None, b"\x7fELF\x02\x01"), Some(0o755));
        assert_eq!(desired_unix_mode(None, b"#!/bin/sh\necho hi\n"), Some(0o755));
        assert_eq!(desired_unix_mode(None, &[0xCF, 0xFA, 0xED, 0xFE, 0x00]), Some(0o755));
        assert_eq!(desired_unix_mode(None, b"{\"name\":\"ext\"}"), None);
    }
}
