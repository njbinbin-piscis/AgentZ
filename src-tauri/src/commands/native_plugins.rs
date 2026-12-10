//! AgentZ Native Plugin Framework (v1) — host registry, `.azpkg` lifecycle,
//! explicit permission proxy, worker job runner, and reviewed artifact application.
//!
//! Kept strictly separate from `vsix.rs` / `ext_host.rs` (VS Code compatibility).
//! Native plugins deliver Documents, Views (declarative ViewSpec or isolated
//! Webview), Jobs (wasm / native-sidecar / remote-backend), and Artifacts
//! (`agentz.changeset`, `agentz.skillDraft`, `agentz.connectorDraft`, `fde.evidence`).

use std::collections::{HashMap, HashSet};
use std::io::{BufRead, BufReader, Read, Write as IoWrite};
use std::path::{Component, Path, PathBuf};
use std::process::{Command, Stdio};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;
use std::time::{Duration, Instant};

use chrono::Utc;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use tauri::{AppHandle, State};
use uuid::Uuid;

use crate::commands::data_scope::resolve_global_config_dir;
use crate::state::AppState;

/// Current AgentZ native plugin API version exposed by the host.
pub const HOST_PLUGIN_API_VERSION: &str = "1.0.0";

const MAX_PACKAGE_BYTES: u64 = 64 * 1024 * 1024;
const MAX_WORKSPACE_READ_BYTES: u64 = 512 * 1024;
const MAX_WORKSPACE_LIST_FILES: usize = 2000;
const DEFAULT_JOB_TIMEOUT_MS: u64 = 30_000;

/// Known host capabilities a native plugin may declare in `manifest.permissions`.
pub const KNOWN_PERMISSIONS: &[&str] = &[
    "workspace.listFiles",
    "workspace.readSelected",
    "documents.proposeEdit",
    "jobs.run",
    "artifacts.propose",
    "connections.describeSchema",
    "remote.call",
];

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct PluginEngines {
    #[serde(default)]
    pub agentz_plugin_api: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "kebab-case")]
pub enum WorkerRuntimeKind {
    None,
    Wasm,
    NativeSidecar,
    RemoteBackend,
}

impl Default for WorkerRuntimeKind {
    fn default() -> Self {
        Self::None
    }
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct PluginWorkerSpec {
    #[serde(default)]
    pub runtime: WorkerRuntimeKind,
    #[serde(default)]
    pub entry: Option<String>,
    #[serde(default)]
    pub endpoint: Option<String>,
    #[serde(default)]
    pub timeout_ms: Option<u64>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DocumentContribution {
    pub id: String,
    pub display_name: String,
    #[serde(default)]
    pub filename_patterns: Vec<String>,
    #[serde(default)]
    pub schema: Option<String>,
    #[serde(default)]
    pub default_view: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ViewContribution {
    pub id: String,
    pub title: String,
    /// "editor" | "sidebar" | "panel"
    pub slot: String,
    #[serde(default)]
    pub document: Option<String>,
    /// "webview" | "declarative"
    #[serde(default = "default_view_mode")]
    pub mode: String,
    #[serde(default)]
    pub entry: Option<String>,
    #[serde(default = "default_true")]
    pub enable_scripts: bool,
}

fn default_view_mode() -> String {
    "webview".to_string()
}

fn default_true() -> bool {
    true
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CommandContribution {
    pub id: String,
    pub title: String,
    #[serde(default)]
    pub description: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct JobContribution {
    pub id: String,
    pub title: String,
    #[serde(default)]
    pub description: Option<String>,
    #[serde(default)]
    pub required_permissions: Vec<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct PluginContributes {
    #[serde(default)]
    pub documents: Vec<DocumentContribution>,
    #[serde(default)]
    pub views: Vec<ViewContribution>,
    #[serde(default)]
    pub commands: Vec<CommandContribution>,
    #[serde(default)]
    pub jobs: Vec<JobContribution>,
    #[serde(default)]
    pub artifacts: Vec<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct PluginEntitlement {
    /// "free" | "commercial"
    #[serde(default = "default_free_tier")]
    pub tier: String,
    #[serde(default)]
    pub publisher_key_id: Option<String>,
    #[serde(default)]
    pub license_required: bool,
}

fn default_free_tier() -> String {
    "free".to_string()
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct NativePluginManifest {
    pub id: String,
    pub name: String,
    #[serde(default)]
    pub display_name: Option<String>,
    #[serde(default)]
    pub description: Option<String>,
    pub version: String,
    #[serde(default)]
    pub publisher: Option<String>,
    pub manifest_version: u32,
    #[serde(default)]
    pub engines: PluginEngines,
    #[serde(default)]
    pub activation: Vec<String>,
    #[serde(default)]
    pub worker: Option<PluginWorkerSpec>,
    #[serde(default)]
    pub contributes: PluginContributes,
    #[serde(default)]
    pub permissions: Vec<String>,
    #[serde(default)]
    pub entitlement: Option<PluginEntitlement>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct InstalledNativePlugin {
    pub id: String,
    pub version: String,
    pub enabled: bool,
    pub install_path: String,
    pub source: String, // "azpkg" | "dev-dir"
    pub sha256: String,
    pub signature_status: String, // "unsigned" | "verified"
    pub installed_at: String,
    pub granted_permissions: Vec<String>,
    pub manifest: NativePluginManifest,
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
struct PluginRegistryFile {
    plugins: Vec<InstalledNativePlugin>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PluginUiEntryResponse {
    pub html: String,
    pub resource_token: String,
    pub root_dir: String,
    pub enable_scripts: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WorkspaceFileEntry {
    pub path: String,
    pub size: u64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ProposedFileChange {
    pub path: String,
    pub content: String,
    #[serde(default)]
    pub description: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ProposedArtifact {
    pub id: String,
    /// "agentz.changeset" | "agentz.skillDraft" | "agentz.connectorDraft" | "fde.evidence"
    pub kind: String,
    pub title: String,
    #[serde(default)]
    pub summary: Option<String>,
    /// For `agentz.changeset`
    #[serde(default)]
    pub files: Vec<ProposedFileChange>,
    /// For `agentz.skillDraft`
    #[serde(default)]
    pub skill_slug: Option<String>,
    #[serde(default)]
    pub skill_markdown: Option<String>,
    /// For `agentz.connectorDraft`
    #[serde(default)]
    pub connector_id: Option<String>,
    #[serde(default)]
    pub connector_json: Option<Value>,
    /// Arbitrary provenance / evidence payload
    #[serde(default)]
    pub evidence: Option<Value>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ApplyArtifactResult {
    pub kind: String,
    pub applied_paths: Vec<String>,
    pub message: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PluginJobResult {
    pub run_id: String,
    pub plugin_id: String,
    pub job_id: String,
    pub status: String, // "completed" | "failed" | "cancelled"
    pub duration_ms: u64,
    pub result: Value,
    #[serde(default)]
    pub artifacts: Vec<ProposedArtifact>,
    #[serde(default)]
    pub logs: Vec<String>,
    #[serde(default)]
    pub error: Option<String>,
}

/// Active job cancellation handles tracked in `AppState`.
#[derive(Default)]
pub struct NativePluginJobManager {
    active: std::sync::Mutex<HashMap<String, (String, Arc<AtomicBool>)>>,
}

impl NativePluginJobManager {
    pub fn new() -> Self {
        Self::default()
    }

    pub fn register(&self, run_id: &str, plugin_id: &str) -> Arc<AtomicBool> {
        let cancel = Arc::new(AtomicBool::new(false));
        if let Ok(mut guard) = self.active.lock() {
            guard.insert(run_id.to_string(), (plugin_id.to_string(), cancel.clone()));
        }
        cancel
    }

    pub fn unregister(&self, run_id: &str) {
        if let Ok(mut guard) = self.active.lock() {
            guard.remove(run_id);
        }
    }

    pub fn cancel_run(&self, run_id: &str) -> bool {
        if let Ok(guard) = self.active.lock() {
            if let Some((_, flag)) = guard.get(run_id) {
                flag.store(true, Ordering::SeqCst);
                return true;
            }
        }
        false
    }

    pub fn cancel_plugin(&self, plugin_id: &str) {
        if let Ok(guard) = self.active.lock() {
            for (pid, flag) in guard.values() {
                if pid == plugin_id {
                    flag.store(true, Ordering::SeqCst);
                }
            }
        }
    }
}

// ── Path & Manifest Validation Helpers ───────────────────────────────────────

fn native_plugins_root(config_dir: &Path) -> PathBuf {
    config_dir.join("native-plugins")
}

fn registry_path(config_dir: &Path) -> PathBuf {
    native_plugins_root(config_dir).join("registry.json")
}

fn safe_plugin_dir_name(id: &str) -> String {
    id.chars()
        .map(|c| {
            if c.is_ascii_alphanumeric() || c == '.' || c == '-' || c == '_' {
                c
            } else {
                '_'
            }
        })
        .collect()
}

fn validate_plugin_id(id: &str) -> Result<(), String> {
    if id.len() < 3 || id.len() > 80 {
        return Err("plugin id must be between 3 and 80 characters".into());
    }
    if !id.contains('.') {
        return Err("plugin id must be namespaced as `<publisher>.<name>`".into());
    }
    if id.starts_with('.') || id.ends_with('.') || id.contains("..") {
        return Err("plugin id cannot start/end with `.` or contain `..`".into());
    }
    if !id
        .bytes()
        .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || matches!(b, b'.' | b'-' | b'_'))
    {
        return Err(
            "plugin id may only contain lowercase ASCII letters, digits, `.`, `-`, `_`".into(),
        );
    }
    Ok(())
}

fn parse_semver_triple(raw: &str) -> Option<(u32, u32, u32)> {
    let clean = raw.trim().trim_start_matches('v');
    let core = clean.split(['-', '+']).next()?;
    let mut parts = core.split('.');
    let major = parts.next()?.parse::<u32>().ok()?;
    let minor = parts.next().and_then(|s| s.parse::<u32>().ok()).unwrap_or(0);
    let patch = parts.next().and_then(|s| s.parse::<u32>().ok()).unwrap_or(0);
    Some((major, minor, patch))
}

/// Checks whether the host API version satisfies `range` (supports `^`, `>=`, `=`, `*`, `1.x`).
pub fn satisfies_api_range(range: &str, host_version: &str) -> bool {
    let range = range.trim();
    if range.is_empty() || range == "*" {
        return true;
    }
    let Some((hmaj, hmin, hpat)) = parse_semver_triple(host_version) else {
        return false;
    };
    if let Some(rest) = range.strip_prefix('^') {
        let Some((rmaj, rmin, rpat)) = parse_semver_triple(rest) else {
            return false;
        };
        if rmaj == 0 {
            return hmaj == 0 && hmin == rmin && hpat >= rpat;
        }
        return hmaj == rmaj && (hmin, hpat) >= (rmin, rpat);
    }
    if let Some(rest) = range.strip_prefix(">=") {
        let Some((rmaj, rmin, rpat)) = parse_semver_triple(rest) else {
            return false;
        };
        return (hmaj, hmin, hpat) >= (rmaj, rmin, rpat);
    }
    if let Some(rest) = range.strip_prefix('=') {
        let Some((rmaj, rmin, rpat)) = parse_semver_triple(rest) else {
            return false;
        };
        return (hmaj, hmin, hpat) == (rmaj, rmin, rpat);
    }
    if let Some(prefix) = range.strip_suffix(".x") {
        if let Ok(rmaj) = prefix.parse::<u32>() {
            return hmaj == rmaj;
        }
    }
    if let Some((rmaj, rmin, rpat)) = parse_semver_triple(range) {
        return hmaj == rmaj && (hmin, hpat) >= (rmin, rpat);
    }
    false
}

/// Resolves `rel` strictly inside `root`, rejecting `..`, absolute paths, and symlink escapes.
pub fn resolve_confined_path(root: &Path, rel: &str) -> Result<PathBuf, String> {
    let trimmed = rel.trim();
    if trimmed.is_empty() {
        return Err("relative path cannot be empty".into());
    }
    let rel_path = Path::new(trimmed);
    if rel_path.is_absolute() {
        return Err(format!("absolute path is not allowed: {trimmed}"));
    }
    let mut clean = PathBuf::new();
    for comp in rel_path.components() {
        match comp {
            Component::Normal(part) => clean.push(part),
            Component::CurDir => {}
            Component::ParentDir | Component::RootDir | Component::Prefix(_) => {
                return Err(format!("path escapes confinement boundary: {trimmed}"));
            }
        }
    }
    if clean.as_os_str().is_empty() {
        return Err("path resolves to root directory".into());
    }
    let canonical_root =
        std::fs::canonicalize(root).map_err(|e| format!("confinement root unavailable: {e}"))?;
    let candidate = canonical_root.join(&clean);
    if candidate.exists() {
        let canonical_target = std::fs::canonicalize(&candidate)
            .map_err(|e| format!("failed to canonicalize target path: {e}"))?;
        if !canonical_target.starts_with(&canonical_root) {
            return Err(format!("path escapes root via symlink: {trimmed}"));
        }
        return Ok(canonical_target);
    }
    // For new files (e.g. changeset), ensure the deepest existing ancestor is inside root.
    let mut ancestor = candidate.parent();
    while let Some(dir) = ancestor {
        if dir.exists() {
            let canonical_dir = std::fs::canonicalize(dir)
                .map_err(|e| format!("failed to canonicalize parent dir: {e}"))?;
            if !canonical_dir.starts_with(&canonical_root) {
                return Err(format!("target parent escapes root: {trimmed}"));
            }
            break;
        }
        ancestor = dir.parent();
    }
    Ok(candidate)
}

pub fn validate_manifest(manifest: &NativePluginManifest) -> Result<(), String> {
    if manifest.manifest_version != 1 {
        return Err(format!(
            "unsupported manifestVersion {} (host supports 1)",
            manifest.manifest_version
        ));
    }
    validate_plugin_id(&manifest.id)?;
    if manifest.name.trim().is_empty() {
        return Err("manifest.name is required".into());
    }
    if parse_semver_triple(&manifest.version).is_none() {
        return Err(format!("invalid semver version: {}", manifest.version));
    }
    if !manifest.engines.agentz_plugin_api.trim().is_empty()
        && !satisfies_api_range(
            &manifest.engines.agentz_plugin_api,
            HOST_PLUGIN_API_VERSION,
        )
    {
        return Err(format!(
            "plugin requires agentzPluginApi {} (host provides {})",
            manifest.engines.agentz_plugin_api, HOST_PLUGIN_API_VERSION
        ));
    }
    for perm in &manifest.permissions {
        if !KNOWN_PERMISSIONS.contains(&perm.as_str()) {
            return Err(format!("unknown permission declared: {perm}"));
        }
    }
    for view in &manifest.contributes.views {
        if !matches!(view.slot.as_str(), "editor" | "sidebar" | "panel") {
            return Err(format!("invalid view slot `{}` for view `{}`", view.slot, view.id));
        }
        if !matches!(view.mode.as_str(), "webview" | "declarative") {
            return Err(format!("invalid view mode `{}` for view `{}`", view.mode, view.id));
        }
        if view.mode == "webview" && view.entry.as_deref().unwrap_or("").trim().is_empty() {
            return Err(format!("webview `{}` must declare an `entry` HTML file", view.id));
        }
    }
    if let Some(worker) = &manifest.worker {
        match worker.runtime {
            WorkerRuntimeKind::None => {}
            WorkerRuntimeKind::Wasm | WorkerRuntimeKind::NativeSidecar => {
                if worker.entry.as_deref().unwrap_or("").trim().is_empty() {
                    return Err("worker runtime requires `worker.entry`".into());
                }
            }
            WorkerRuntimeKind::RemoteBackend => {
                let ep = worker.endpoint.as_deref().unwrap_or("").trim();
                if ep.is_empty()
                    || !(ep.starts_with("https://")
                        || ep.starts_with("http://localhost")
                        || ep.starts_with("http://127.0.0.1"))
                {
                    return Err(
                        "remote-backend worker requires an https:// (or localhost) `worker.endpoint`"
                            .into(),
                    );
                }
            }
        }
    }
    Ok(())
}

// ── Registry Persistence ─────────────────────────────────────────────────────

fn load_registry(config_dir: &Path) -> Result<PluginRegistryFile, String> {
    let path = registry_path(config_dir);
    if !path.exists() {
        return Ok(PluginRegistryFile::default());
    }
    let raw = std::fs::read_to_string(&path)
        .map_err(|e| format!("failed to read native plugin registry: {e}"))?;
    serde_json::from_str(&raw)
        .map_err(|e| format!("corrupted native plugin registry: {e}"))
}

fn save_registry(config_dir: &Path, reg: &PluginRegistryFile) -> Result<(), String> {
    let root = native_plugins_root(config_dir);
    std::fs::create_dir_all(&root)
        .map_err(|e| format!("failed to create native-plugins dir: {e}"))?;
    let path = registry_path(config_dir);
    let tmp = root.join(format!("registry.{}.tmp", Uuid::new_v4()));
    let json = serde_json::to_string_pretty(reg)
        .map_err(|e| format!("failed to serialize registry: {e}"))?;
    std::fs::write(&tmp, json).map_err(|e| format!("failed to write temp registry: {e}"))?;
    std::fs::rename(&tmp, &path).map_err(|e| format!("failed to promote registry: {e}"))?;
    Ok(())
}

fn find_plugin_mut<'a>(
    reg: &'a mut PluginRegistryFile,
    id: &str,
) -> Result<&'a mut InstalledNativePlugin, String> {
    reg.plugins
        .iter_mut()
        .find(|p| p.id == id)
        .ok_or_else(|| format!("native plugin not installed: {id}"))
}

fn find_plugin<'a>(
    reg: &'a PluginRegistryFile,
    id: &str,
) -> Result<&'a InstalledNativePlugin, String> {
    reg.plugins
        .iter()
        .find(|p| p.id == id)
        .ok_or_else(|| format!("native plugin not installed: {id}"))
}

fn require_permission(plugin: &InstalledNativePlugin, perm: &str) -> Result<(), String> {
    if !plugin.enabled {
        return Err(format!("PLUGIN_DISABLED:{}", plugin.id));
    }
    if !plugin.manifest.permissions.iter().any(|p| p == perm) {
        return Err(format!(
            "PERMISSION_UNDECLARED:{perm}:plugin `{}` did not declare `{perm}`",
            plugin.id
        ));
    }
    if !plugin.granted_permissions.iter().any(|p| p == perm) {
        return Err(format!("PERMISSION_DENIED:{perm}"));
    }
    Ok(())
}

// ── Package Staging & Extraction (.azpkg ZIP or Dev Directory) ───────────────

fn sha256_bytes(bytes: &[u8]) -> String {
    let mut hasher = Sha256::new();
    hasher.update(bytes);
    hex::encode(hasher.finalize())
}

fn extract_azpkg_to_dir(azpkg_path: &Path, dest_dir: &Path) -> Result<String, String> {
    let metadata =
        std::fs::metadata(azpkg_path).map_err(|e| format!("cannot stat package: {e}"))?;
    if metadata.len() > MAX_PACKAGE_BYTES {
        return Err(format!(
            "package exceeds maximum size ({} bytes)",
            MAX_PACKAGE_BYTES
        ));
    }
    let bytes = std::fs::read(azpkg_path).map_err(|e| format!("failed to read package: {e}"))?;
    let digest = sha256_bytes(&bytes);

    let cursor = std::io::Cursor::new(bytes);
    let mut archive =
        zip::ZipArchive::new(cursor).map_err(|e| format!("invalid .azpkg archive: {e}"))?;

    // Support both flat `plugin.json` and single-folder wrapped `<dir>/plugin.json`.
    let strip_prefix = {
        let mut has_root_manifest = false;
        let mut wrapped_prefix: Option<String> = None;
        for i in 0..archive.len() {
            let entry = archive
                .by_index(i)
                .map_err(|e| format!("corrupt zip entry: {e}"))?;
            let name = entry.name().replace('\\', "/");
            if name == "plugin.json" {
                has_root_manifest = true;
                break;
            }
            if let Some((first, rest)) = name.split_once('/') {
                if rest == "plugin.json" && !first.is_empty() && first != ".." {
                    wrapped_prefix = Some(format!("{first}/"));
                }
            }
        }
        if has_root_manifest {
            None
        } else {
            wrapped_prefix
        }
    };

    std::fs::create_dir_all(dest_dir)
        .map_err(|e| format!("failed to create staging dir: {e}"))?;

    let mut total_unpacked: u64 = 0;
    for i in 0..archive.len() {
        let mut entry = archive
            .by_index(i)
            .map_err(|e| format!("corrupt zip entry: {e}"))?;
        let raw_name = entry.name().replace('\\', "/");
        let rel_str = match &strip_prefix {
            Some(prefix) => match raw_name.strip_prefix(prefix) {
                Some(r) => r,
                None => continue,
            },
            None => raw_name.as_str(),
        };
        if rel_str.is_empty() || rel_str.ends_with('/') {
            continue;
        }
        // Validate every path component — reject traversal.
        let rel_path = Path::new(rel_str);
        if rel_path.is_absolute() {
            return Err(format!("zip entry has absolute path: {raw_name}"));
        }
        for c in rel_path.components() {
            if matches!(c, Component::ParentDir | Component::RootDir | Component::Prefix(_)) {
                return Err(format!("zip entry attempts path traversal: {raw_name}"));
            }
        }
        total_unpacked = total_unpacked.saturating_add(entry.size());
        if total_unpacked > MAX_PACKAGE_BYTES * 2 {
            return Err("unpacked package exceeds safety size limit".into());
        }
        let target = dest_dir.join(rel_path);
        if let Some(parent) = target.parent() {
            std::fs::create_dir_all(parent)
                .map_err(|e| format!("failed to create subdir: {e}"))?;
        }
        let mut buf = Vec::new();
        entry
            .read_to_end(&mut buf)
            .map_err(|e| format!("failed to extract {raw_name}: {e}"))?;
        std::fs::write(&target, buf)
            .map_err(|e| format!("failed to write extracted file: {e}"))?;
    }
    Ok(digest)
}

fn read_manifest_from_dir(dir: &Path) -> Result<NativePluginManifest, String> {
    let manifest_file = dir.join("plugin.json");
    if !manifest_file.is_file() {
        return Err("plugin.json not found in package".into());
    }
    let raw = std::fs::read_to_string(&manifest_file)
        .map_err(|e| format!("failed to read plugin.json: {e}"))?;
    let manifest: NativePluginManifest =
        serde_json::from_str(&raw).map_err(|e| format!("invalid plugin.json: {e}"))?;
    validate_manifest(&manifest)?;
    // Ensure declared webview and local worker entries exist inside the package.
    for view in &manifest.contributes.views {
        if view.mode == "webview" {
            if let Some(entry) = &view.entry {
                let resolved = resolve_confined_path(dir, entry)?;
                if !resolved.is_file() {
                    return Err(format!(
                        "declared view `{}` entry not found: {entry}",
                        view.id
                    ));
                }
            }
        }
    }
    if let Some(worker) = &manifest.worker {
        if matches!(
            worker.runtime,
            WorkerRuntimeKind::NativeSidecar | WorkerRuntimeKind::Wasm
        ) {
            if let Some(entry) = &worker.entry {
                let resolved = resolve_confined_path(dir, entry)?;
                if !resolved.is_file() {
                    return Err(format!("declared worker entry not found: {entry}"));
                }
            }
        }
    }
    Ok(manifest)
}

fn install_from_path_in_config(
    config_dir: &Path,
    source_path: &Path,
) -> Result<InstalledNativePlugin, String> {
    let root = native_plugins_root(config_dir);
    std::fs::create_dir_all(&root)
        .map_err(|e| format!("failed to create native-plugins dir: {e}"))?;

    let (install_dir, source_kind, sha256, manifest) = if source_path.is_dir() {
        // Dev sideloading: validate in place, keep reference to dev directory.
        let canonical = std::fs::canonicalize(source_path)
            .map_err(|e| format!("plugin directory unavailable: {e}"))?;
        let manifest = read_manifest_from_dir(&canonical)?;
        let manifest_bytes = std::fs::read(canonical.join("plugin.json"))
            .map_err(|e| format!("failed to hash manifest: {e}"))?;
        let digest = sha256_bytes(&manifest_bytes);
        (canonical, "dev-dir".to_string(), digest, manifest)
    } else if source_path.is_file() {
        let staging = root.join(".staging").join(Uuid::new_v4().to_string());
        let extract_result = (|| -> Result<(String, NativePluginManifest), String> {
            let digest = extract_azpkg_to_dir(source_path, &staging)?;
            let manifest = read_manifest_from_dir(&staging)?;
            Ok((digest, manifest))
        })();
        let (digest, manifest) = match extract_result {
            Ok(v) => v,
            Err(e) => {
                let _ = std::fs::remove_dir_all(&staging);
                return Err(e);
            }
        };

        let pkg_parent = root.join("packages").join(safe_plugin_dir_name(&manifest.id));
        std::fs::create_dir_all(&pkg_parent)
            .map_err(|e| format!("failed to create package store: {e}"))?;
        let final_dir = pkg_parent.join(&manifest.version);
        // Atomic swap: if same version already exists, replace via backup for rollback safety.
        let backup_dir = if final_dir.exists() {
            let b = pkg_parent.join(format!(".backup-{}-{}", manifest.version, Uuid::new_v4()));
            std::fs::rename(&final_dir, &b)
                .map_err(|e| format!("failed to prepare upgrade slot: {e}"))?;
            Some(b)
        } else {
            None
        };
        if let Err(e) = std::fs::rename(&staging, &final_dir) {
            if let Some(b) = backup_dir {
                let _ = std::fs::rename(&b, &final_dir);
            }
            let _ = std::fs::remove_dir_all(&staging);
            return Err(format!("failed to promote staged plugin: {e}"));
        }
        if let Some(b) = backup_dir {
            let _ = std::fs::remove_dir_all(&b);
        }
        (final_dir, "azpkg".to_string(), digest, manifest)
    } else {
        return Err(format!(
            "plugin source path does not exist: {}",
            source_path.display()
        ));
    };

    let mut reg = load_registry(config_dir)?;
    // On upgrade, retain only permissions that were previously granted AND are still declared.
    // Newly requested permissions remain ungranted (default-deny).
    let prev_granted: HashSet<String> = reg
        .plugins
        .iter()
        .find(|p| p.id == manifest.id)
        .map(|p| p.granted_permissions.iter().cloned().collect())
        .unwrap_or_default();
    let granted_permissions: Vec<String> = manifest
        .permissions
        .iter()
        .filter(|p| prev_granted.contains(*p))
        .cloned()
        .collect();

    let record = InstalledNativePlugin {
        id: manifest.id.clone(),
        version: manifest.version.clone(),
        enabled: true,
        install_path: install_dir.display().to_string(),
        source: source_kind,
        sha256,
        signature_status: "unsigned".to_string(),
        installed_at: Utc::now().to_rfc3339(),
        granted_permissions,
        manifest,
    };

    reg.plugins.retain(|p| p.id != record.id);
    reg.plugins.push(record.clone());
    reg.plugins.sort_by(|a, b| a.id.cmp(&b.id));
    save_registry(config_dir, &reg)?;
    Ok(record)
}

// ── Host-Mediated Workspace Helpers ──────────────────────────────────────────

fn list_workspace_files_confined(
    project_dir: &Path,
    subdir: Option<&str>,
    max_files: usize,
) -> Result<Vec<WorkspaceFileEntry>, String> {
    let root = std::fs::canonicalize(project_dir)
        .map_err(|e| format!("workspace directory unavailable: {e}"))?;
    let start_dir = match subdir.map(str::trim).filter(|s| !s.is_empty()) {
        Some(sub) => resolve_confined_path(&root, sub)?,
        None => root.clone(),
    };
    if !start_dir.is_dir() {
        return Err("requested workspace directory is not a directory".into());
    }

    let cap = max_files.clamp(1, MAX_WORKSPACE_LIST_FILES);
    let mut results = Vec::new();
    let mut stack = vec![start_dir];
    let skip_dirs: HashSet<&str> = [
        ".git",
        "node_modules",
        "target",
        ".agentz",
        "dist",
        "build",
        ".next",
        "__pycache__",
        ".venv",
    ]
    .into_iter()
    .collect();

    while let Some(dir) = stack.pop() {
        if results.len() >= cap {
            break;
        }
        let entries = match std::fs::read_dir(&dir) {
            Ok(e) => e,
            Err(_) => continue,
        };
        let mut sorted: Vec<PathBuf> = entries.flatten().map(|e| e.path()).collect();
        sorted.sort();
        for path in sorted {
            if results.len() >= cap {
                break;
            }
            let Some(name) = path.file_name().and_then(|n| n.to_str()) else {
                continue;
            };
            if path.is_dir() {
                if !skip_dirs.contains(name) {
                    stack.push(path);
                }
            } else if path.is_file() {
                if let Ok(rel) = path.strip_prefix(&root) {
                    let size = std::fs::metadata(&path).map(|m| m.len()).unwrap_or(0);
                    results.push(WorkspaceFileEntry {
                        path: rel.to_string_lossy().replace('\\', "/"),
                        size,
                    });
                }
            }
        }
    }
    Ok(results)
}

fn read_workspace_file_confined(project_dir: &Path, rel_path: &str) -> Result<String, String> {
    let target = resolve_confined_path(project_dir, rel_path)?;
    if !target.is_file() {
        return Err(format!("file not found: {rel_path}"));
    }
    let meta = std::fs::metadata(&target).map_err(|e| format!("failed to stat file: {e}"))?;
    if meta.len() > MAX_WORKSPACE_READ_BYTES {
        return Err(format!(
            "file exceeds plugin read limit ({} bytes): {rel_path}",
            MAX_WORKSPACE_READ_BYTES
        ));
    }
    let bytes = std::fs::read(&target).map_err(|e| format!("failed to read file: {e}"))?;
    Ok(String::from_utf8_lossy(&bytes).into_owned())
}

// ── Worker Job Execution (native-sidecar / remote-backend / wasm) ────────────

#[cfg(windows)]
fn strip_verbatim_prefix(path: &Path) -> PathBuf {
    let s = path.to_string_lossy();
    if let Some(rest) = s.strip_prefix(r"\\?\UNC\") {
        return PathBuf::from(format!(r"\\{rest}"));
    }
    if let Some(rest) = s.strip_prefix(r"\\?\") {
        return PathBuf::from(rest);
    }
    path.to_path_buf()
}

#[cfg(not(windows))]
fn strip_verbatim_prefix(path: &Path) -> PathBuf {
    path.to_path_buf()
}

fn run_native_sidecar_job(
    plugin: &InstalledNativePlugin,
    job_id: &str,
    run_id: &str,
    entry_rel: &str,
    timeout_ms: u64,
    node_executable: &str,
    project_dir: Option<&Path>,
    params: Value,
    cancel: Arc<AtomicBool>,
) -> PluginJobResult {
    let started = Instant::now();
    let install_root = Path::new(&plugin.install_path);
    let entry_path = match resolve_confined_path(install_root, entry_rel) {
        Ok(p) => p,
        Err(e) => {
            return PluginJobResult {
                run_id: run_id.to_string(),
                plugin_id: plugin.id.clone(),
                job_id: job_id.to_string(),
                status: "failed".into(),
                duration_ms: started.elapsed().as_millis() as u64,
                result: Value::Null,
                artifacts: Vec::new(),
                logs: Vec::new(),
                error: Some(e),
            };
        }
    };

    let is_js = entry_path
        .extension()
        .and_then(|e| e.to_str())
        .map(|ext| matches!(ext.to_ascii_lowercase().as_str(), "js" | "cjs" | "mjs"))
        .unwrap_or(false);

    let spawn_entry = strip_verbatim_prefix(&entry_path);
    let spawn_cwd = strip_verbatim_prefix(install_root);

    let mut cmd = if is_js {
        let mut c = Command::new(node_executable);
        c.arg(&spawn_entry);
        c
    } else {
        Command::new(&spawn_entry)
    };
    cmd.current_dir(&spawn_cwd)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .env("AGENTZ_PLUGIN_ID", &plugin.id)
        .env("AGENTZ_PLUGIN_API_VERSION", HOST_PLUGIN_API_VERSION);

    let mut child = match cmd.spawn() {
        Ok(c) => c,
        Err(e) => {
            return PluginJobResult {
                run_id: run_id.to_string(),
                plugin_id: plugin.id.clone(),
                job_id: job_id.to_string(),
                status: "failed".into(),
                duration_ms: started.elapsed().as_millis() as u64,
                result: Value::Null,
                artifacts: Vec::new(),
                logs: Vec::new(),
                error: Some(format!("failed to spawn plugin worker: {e}")),
            };
        }
    };

    let mut stdin = match child.stdin.take() {
        Some(s) => s,
        None => {
            let _ = child.kill();
            return PluginJobResult {
                run_id: run_id.to_string(),
                plugin_id: plugin.id.clone(),
                job_id: job_id.to_string(),
                status: "failed".into(),
                duration_ms: started.elapsed().as_millis() as u64,
                result: Value::Null,
                artifacts: Vec::new(),
                logs: Vec::new(),
                error: Some("worker stdin unavailable".into()),
            };
        }
    };
    let stdout = match child.stdout.take() {
        Some(s) => s,
        None => {
            let _ = child.kill();
            return PluginJobResult {
                run_id: run_id.to_string(),
                plugin_id: plugin.id.clone(),
                job_id: job_id.to_string(),
                status: "failed".into(),
                duration_ms: started.elapsed().as_millis() as u64,
                result: Value::Null,
                artifacts: Vec::new(),
                logs: Vec::new(),
                error: Some("worker stdout unavailable".into()),
            };
        }
    };

    let init_frame = json!({
        "type": "job.run",
        "requestId": run_id,
        "pluginId": plugin.id,
        "jobId": job_id,
        "params": params,
        "grantedPermissions": plugin.granted_permissions,
        "hasWorkspace": project_dir.is_some(),
    });
    if let Err(e) = writeln!(stdin, "{}", init_frame) {
        let _ = child.kill();
        return PluginJobResult {
            run_id: run_id.to_string(),
            plugin_id: plugin.id.clone(),
            job_id: job_id.to_string(),
            status: "failed".into(),
            duration_ms: started.elapsed().as_millis() as u64,
            result: Value::Null,
            artifacts: Vec::new(),
            logs: Vec::new(),
            error: Some(format!("failed to send job request: {e}")),
        };
    }
    let _ = stdin.flush();

    let mut reader = BufReader::new(stdout);
    let mut line = String::new();
    let mut logs = Vec::new();
    let deadline = Duration::from_millis(timeout_ms.clamp(1_000, 120_000));

    loop {
        if cancel.load(Ordering::SeqCst) {
            let _ = child.kill();
            let _ = child.wait();
            return PluginJobResult {
                run_id: run_id.to_string(),
                plugin_id: plugin.id.clone(),
                job_id: job_id.to_string(),
                status: "cancelled".into(),
                duration_ms: started.elapsed().as_millis() as u64,
                result: Value::Null,
                artifacts: Vec::new(),
                logs,
                error: Some("job cancelled by user".into()),
            };
        }
        if started.elapsed() > deadline {
            let _ = child.kill();
            let _ = child.wait();
            return PluginJobResult {
                run_id: run_id.to_string(),
                plugin_id: plugin.id.clone(),
                job_id: job_id.to_string(),
                status: "failed".into(),
                duration_ms: started.elapsed().as_millis() as u64,
                result: Value::Null,
                artifacts: Vec::new(),
                logs,
                error: Some(format!("job timed out after {}ms", deadline.as_millis())),
            };
        }

        line.clear();
        match reader.read_line(&mut line) {
            Ok(0) => break, // EOF
            Ok(_) => {
                let trimmed = line.trim();
                if trimmed.is_empty() {
                    continue;
                }
                let frame: Value = match serde_json::from_str(trimmed) {
                    Ok(v) => v,
                    Err(_) => {
                        logs.push(trimmed.to_string());
                        continue;
                    }
                };
                match frame.get("type").and_then(|v| v.as_str()).unwrap_or("") {
                    "job.log" => {
                        if let Some(msg) = frame.get("message").and_then(|v| v.as_str()) {
                            logs.push(msg.to_string());
                        }
                    }
                    "host.call" => {
                        let call_id = frame
                            .get("id")
                            .and_then(|v| v.as_str())
                            .unwrap_or("")
                            .to_string();
                        let method = frame.get("method").and_then(|v| v.as_str()).unwrap_or("");
                        let call_params = frame.get("params").cloned().unwrap_or(Value::Null);
                        let res = handle_worker_host_call(plugin, project_dir, method, call_params);
                        let reply = match res {
                            Ok(val) => json!({ "type": "host.res", "id": call_id, "ok": true, "result": val }),
                            Err(err) => json!({ "type": "host.res", "id": call_id, "ok": false, "error": err }),
                        };
                        if writeln!(stdin, "{}", reply).is_err() {
                            break;
                        }
                        let _ = stdin.flush();
                    }
                    "job.result" => {
                        let _ = child.wait();
                        let result = frame.get("result").cloned().unwrap_or(Value::Null);
                        let artifacts: Vec<ProposedArtifact> = frame
                            .get("artifacts")
                            .cloned()
                            .and_then(|v| serde_json::from_value(v).ok())
                            .unwrap_or_default();
                        return PluginJobResult {
                            run_id: run_id.to_string(),
                            plugin_id: plugin.id.clone(),
                            job_id: job_id.to_string(),
                            status: "completed".into(),
                            duration_ms: started.elapsed().as_millis() as u64,
                            result,
                            artifacts,
                            logs,
                            error: None,
                        };
                    }
                    "job.error" => {
                        let _ = child.wait();
                        let err = frame
                            .get("error")
                            .and_then(|v| v.as_str())
                            .unwrap_or("plugin worker reported an error")
                            .to_string();
                        return PluginJobResult {
                            run_id: run_id.to_string(),
                            plugin_id: plugin.id.clone(),
                            job_id: job_id.to_string(),
                            status: "failed".into(),
                            duration_ms: started.elapsed().as_millis() as u64,
                            result: Value::Null,
                            artifacts: Vec::new(),
                            logs,
                            error: Some(err),
                        };
                    }
                    _ => {}
                }
            }
            Err(e) => {
                let _ = child.kill();
                let _ = child.wait();
                return PluginJobResult {
                    run_id: run_id.to_string(),
                    plugin_id: plugin.id.clone(),
                    job_id: job_id.to_string(),
                    status: "failed".into(),
                    duration_ms: started.elapsed().as_millis() as u64,
                    result: Value::Null,
                    artifacts: Vec::new(),
                    logs,
                    error: Some(format!("worker stream read error: {e}")),
                };
            }
        }
    }

    let _ = child.wait();
    let stderr_text = child
        .stderr
        .take()
        .and_then(|mut s| {
            let mut buf = String::new();
            s.read_to_string(&mut buf).ok().map(|_| buf)
        })
        .unwrap_or_default();
    PluginJobResult {
        run_id: run_id.to_string(),
        plugin_id: plugin.id.clone(),
        job_id: job_id.to_string(),
        status: "failed".into(),
        duration_ms: started.elapsed().as_millis() as u64,
        result: Value::Null,
        artifacts: Vec::new(),
        logs,
        error: Some(if stderr_text.trim().is_empty() {
            "worker exited before returning job.result".into()
        } else {
            format!("worker exited unexpectedly: {}", stderr_text.trim())
        }),
    }
}

fn handle_worker_host_call(
    plugin: &InstalledNativePlugin,
    project_dir: Option<&Path>,
    method: &str,
    params: Value,
) -> Result<Value, String> {
    match method {
        "workspace.listFiles" => {
            require_permission(plugin, "workspace.listFiles")?;
            let dir = project_dir.ok_or_else(|| "no workspace is currently open".to_string())?;
            let subdir = params.get("subdir").and_then(|v| v.as_str());
            let max_files = params
                .get("maxFiles")
                .and_then(|v| v.as_u64())
                .map(|n| n as usize)
                .unwrap_or(500);
            let files = list_workspace_files_confined(dir, subdir, max_files)?;
            serde_json::to_value(files).map_err(|e| e.to_string())
        }
        "workspace.readFile" => {
            require_permission(plugin, "workspace.readSelected")?;
            let dir = project_dir.ok_or_else(|| "no workspace is currently open".to_string())?;
            let rel = params
                .get("path")
                .and_then(|v| v.as_str())
                .ok_or_else(|| "missing `path` parameter".to_string())?;
            let content = read_workspace_file_confined(dir, rel)?;
            Ok(json!({ "path": rel, "content": content }))
        }
        other => Err(format!("unknown or unsupported host capability: {other}")),
    }
}

// ── Reviewed Artifact Application ────────────────────────────────────────────

fn safe_slug(raw: &str) -> Result<String, String> {
    let clean: String = raw
        .trim()
        .to_ascii_lowercase()
        .chars()
        .map(|c| {
            if c.is_ascii_alphanumeric() || c == '-' || c == '_' {
                c
            } else {
                '-'
            }
        })
        .collect();
    let trimmed = clean.trim_matches('-').to_string();
    if trimmed.is_empty() || trimmed.len() > 64 {
        return Err(format!("invalid artifact identifier: `{raw}`"));
    }
    Ok(trimmed)
}

fn apply_artifact_in_dirs(
    config_dir: &Path,
    project_dir: Option<&Path>,
    artifact: &ProposedArtifact,
) -> Result<ApplyArtifactResult, String> {
    match artifact.kind.as_str() {
        "agentz.changeset" => {
            let dir =
                project_dir.ok_or_else(|| "applying a changeset requires an open workspace".to_string())?;
            if artifact.files.is_empty() {
                return Err("changeset contains no file edits".into());
            }
            let mut written = Vec::new();
            for change in &artifact.files {
                let norm = change.path.replace('\\', "/");
                if norm == ".git" || norm.starts_with(".git/") || norm.contains("/.git/") {
                    return Err(format!("refusing to write inside .git: {}", change.path));
                }
                let target = resolve_confined_path(dir, &norm)?;
                if let Some(parent) = target.parent() {
                    std::fs::create_dir_all(parent)
                        .map_err(|e| format!("failed to create directory: {e}"))?;
                }
                std::fs::write(&target, &change.content)
                    .map_err(|e| format!("failed to write {}: {e}", change.path))?;
                written.push(norm);
            }
            Ok(ApplyArtifactResult {
                kind: artifact.kind.clone(),
                applied_paths: written.clone(),
                message: format!("Applied {} file(s) to workspace", written.len()),
            })
        }
        "agentz.skillDraft" => {
            let slug = safe_slug(
                artifact
                    .skill_slug
                    .as_deref()
                    .unwrap_or(artifact.id.as_str()),
            )?;
            let md = artifact
                .skill_markdown
                .as_deref()
                .filter(|s| !s.trim().is_empty())
                .ok_or_else(|| "skillDraft is missing `skillMarkdown`".to_string())?;
            let skill_dir = config_dir.join("skills").join("draft").join(&slug);
            std::fs::create_dir_all(&skill_dir)
                .map_err(|e| format!("failed to create draft skill directory: {e}"))?;
            let skill_file = skill_dir.join("SKILL.md");
            std::fs::write(&skill_file, md)
                .map_err(|e| format!("failed to write draft SKILL.md: {e}"))?;
            Ok(ApplyArtifactResult {
                kind: artifact.kind.clone(),
                applied_paths: vec![skill_file.display().to_string()],
                message: format!("Saved draft skill `{slug}` (review & enable in Skills)"),
            })
        }
        "agentz.connectorDraft" => {
            let cid = safe_slug(
                artifact
                    .connector_id
                    .as_deref()
                    .unwrap_or(artifact.id.as_str()),
            )?;
            let mut json_val = artifact
                .connector_json
                .clone()
                .ok_or_else(|| "connectorDraft is missing `connectorJson`".to_string())?;
            // Safety invariant: plugin-proposed connectors always start disabled.
            if let Some(obj) = json_val.as_object_mut() {
                obj.insert("id".into(), Value::String(cid.clone()));
                obj.insert("enabled".into(), Value::Bool(false));
            } else {
                return Err("connectorJson must be a JSON object".into());
            }
            let conn_dir = config_dir.join("connectors").join(&cid);
            std::fs::create_dir_all(&conn_dir)
                .map_err(|e| format!("failed to create connector draft dir: {e}"))?;
            let conn_file = conn_dir.join("connector.json");
            let text = serde_json::to_string_pretty(&json_val)
                .map_err(|e| format!("failed to serialize connector draft: {e}"))?;
            std::fs::write(&conn_file, text)
                .map_err(|e| format!("failed to write connector draft: {e}"))?;
            Ok(ApplyArtifactResult {
                kind: artifact.kind.clone(),
                applied_paths: vec![conn_file.display().to_string()],
                message: format!(
                    "Saved disabled connector draft `{cid}` (configure credentials & enable in Connectors)"
                ),
            })
        }
        other => Err(format!("unsupported artifact kind for apply: {other}")),
    }
}

// ── Tauri Commands ───────────────────────────────────────────────────────────

#[tauri::command]
pub fn native_plugin_list(app: AppHandle) -> Result<Vec<InstalledNativePlugin>, String> {
    let config_dir = resolve_global_config_dir(&app)?;
    Ok(load_registry(&config_dir)?.plugins)
}

#[tauri::command]
pub fn native_plugin_install(
    app: AppHandle,
    path: String,
) -> Result<InstalledNativePlugin, String> {
    let config_dir = resolve_global_config_dir(&app)?;
    install_from_path_in_config(&config_dir, Path::new(path.trim()))
}

#[tauri::command]
pub fn native_plugin_uninstall(
    app: AppHandle,
    state: State<'_, AppState>,
    id: String,
) -> Result<(), String> {
    state.native_plugin_jobs.cancel_plugin(&id);
    let config_dir = resolve_global_config_dir(&app)?;
    let mut reg = load_registry(&config_dir)?;
    let removed = reg
        .plugins
        .iter()
        .find(|p| p.id == id)
        .cloned()
        .ok_or_else(|| format!("native plugin not installed: {id}"))?;
    reg.plugins.retain(|p| p.id != id);
    save_registry(&config_dir, &reg)?;
    if removed.source == "azpkg" {
        let pkg_root = native_plugins_root(&config_dir)
            .join("packages")
            .join(safe_plugin_dir_name(&id));
        let _ = std::fs::remove_dir_all(pkg_root);
    }
    Ok(())
}

#[tauri::command]
pub fn native_plugin_set_enabled(
    app: AppHandle,
    state: State<'_, AppState>,
    id: String,
    enabled: bool,
) -> Result<InstalledNativePlugin, String> {
    if !enabled {
        state.native_plugin_jobs.cancel_plugin(&id);
    }
    let config_dir = resolve_global_config_dir(&app)?;
    let mut reg = load_registry(&config_dir)?;
    let plugin = find_plugin_mut(&mut reg, &id)?;
    plugin.enabled = enabled;
    let updated = plugin.clone();
    save_registry(&config_dir, &reg)?;
    Ok(updated)
}

#[tauri::command]
pub fn native_plugin_set_permissions(
    app: AppHandle,
    id: String,
    granted: Vec<String>,
) -> Result<InstalledNativePlugin, String> {
    let config_dir = resolve_global_config_dir(&app)?;
    let mut reg = load_registry(&config_dir)?;
    let plugin = find_plugin_mut(&mut reg, &id)?;
    let declared: HashSet<&str> = plugin
        .manifest
        .permissions
        .iter()
        .map(|s| s.as_str())
        .collect();
    let mut clean: Vec<String> = Vec::new();
    for perm in granted {
        if declared.contains(perm.as_str()) && !clean.contains(&perm) {
            clean.push(perm);
        }
    }
    plugin.granted_permissions = clean;
    let updated = plugin.clone();
    save_registry(&config_dir, &reg)?;
    Ok(updated)
}

#[tauri::command]
pub fn native_plugin_read_ui_entry(
    app: AppHandle,
    state: State<'_, AppState>,
    plugin_id: String,
    view_id: String,
) -> Result<PluginUiEntryResponse, String> {
    let config_dir = resolve_global_config_dir(&app)?;
    let reg = load_registry(&config_dir)?;
    let plugin = find_plugin(&reg, &plugin_id)?;
    if !plugin.enabled {
        return Err(format!("PLUGIN_DISABLED:{plugin_id}"));
    }
    let view = plugin
        .manifest
        .contributes
        .views
        .iter()
        .find(|v| v.id == view_id)
        .ok_or_else(|| format!("view `{view_id}` not declared by `{plugin_id}`"))?;
    if view.mode != "webview" {
        return Err(format!("view `{view_id}` is declarative, not webview"));
    }
    let entry_rel = view
        .entry
        .as_deref()
        .ok_or_else(|| format!("view `{view_id}` has no entry file"))?;
    let root = PathBuf::from(&plugin.install_path);
    let canonical_root = std::fs::canonicalize(&root)
        .map_err(|e| format!("plugin install dir unavailable: {e}"))?;
    let entry_path = resolve_confined_path(&canonical_root, entry_rel)?;
    let html = std::fs::read_to_string(&entry_path)
        .map_err(|e| format!("failed to read plugin UI entry: {e}"))?;

    let token = Uuid::new_v4().to_string();
    state
        .webview_resource_roots
        .lock()
        .map_err(|_| "webview resource registry unavailable")?
        .insert(token.clone(), vec![canonical_root.clone()]);

    Ok(PluginUiEntryResponse {
        html,
        resource_token: token,
        root_dir: canonical_root.display().to_string(),
        enable_scripts: view.enable_scripts,
    })
}

#[tauri::command]
pub fn native_plugin_workspace_list(
    app: AppHandle,
    plugin_id: String,
    project_dir: String,
    subdir: Option<String>,
    max_files: Option<usize>,
) -> Result<Vec<WorkspaceFileEntry>, String> {
    let config_dir = resolve_global_config_dir(&app)?;
    let reg = load_registry(&config_dir)?;
    let plugin = find_plugin(&reg, &plugin_id)?;
    require_permission(plugin, "workspace.listFiles")?;
    list_workspace_files_confined(
        Path::new(project_dir.trim()),
        subdir.as_deref(),
        max_files.unwrap_or(500),
    )
}

#[tauri::command]
pub fn native_plugin_workspace_read(
    app: AppHandle,
    plugin_id: String,
    project_dir: String,
    rel_path: String,
) -> Result<String, String> {
    let config_dir = resolve_global_config_dir(&app)?;
    let reg = load_registry(&config_dir)?;
    let plugin = find_plugin(&reg, &plugin_id)?;
    require_permission(plugin, "workspace.readSelected")?;
    read_workspace_file_confined(Path::new(project_dir.trim()), &rel_path)
}

#[tauri::command]
pub async fn native_plugin_run_job(
    app: AppHandle,
    state: State<'_, AppState>,
    plugin_id: String,
    job_id: String,
    project_dir: Option<String>,
    params: Value,
) -> Result<PluginJobResult, String> {
    let config_dir = resolve_global_config_dir(&app)?;
    let reg = load_registry(&config_dir)?;
    let plugin = find_plugin(&reg, &plugin_id)?.clone();
    require_permission(&plugin, "jobs.run")?;

    let job_decl = plugin
        .manifest
        .contributes
        .jobs
        .iter()
        .find(|j| j.id == job_id)
        .ok_or_else(|| format!("job `{job_id}` not declared by `{plugin_id}`"))?
        .clone();

    for perm in &job_decl.required_permissions {
        require_permission(&plugin, perm)?;
    }

    let worker = plugin
        .manifest
        .worker
        .clone()
        .ok_or_else(|| format!("plugin `{plugin_id}` has no worker runtime configured"))?;

    let run_id = Uuid::new_v4().to_string();
    let cancel = state.native_plugin_jobs.register(&run_id, &plugin_id);
    let jobs_mgr = state.native_plugin_jobs.clone();
    let timeout_ms = worker.timeout_ms.unwrap_or(DEFAULT_JOB_TIMEOUT_MS);

    let result = match worker.runtime {
        WorkerRuntimeKind::None => {
            jobs_mgr.unregister(&run_id);
            return Err(format!(
                "plugin `{plugin_id}` declares worker.runtime = none"
            ));
        }
        WorkerRuntimeKind::Wasm => {
            jobs_mgr.unregister(&run_id);
            return Err(
                "UNSUPPORTED_RUNTIME:wasm:embedded Wasm worker engine is not enabled in this build; use native-sidecar or remote-backend"
                    .into(),
            );
        }
        WorkerRuntimeKind::NativeSidecar => {
            let entry = worker
                .entry
                .ok_or_else(|| "native-sidecar worker missing `entry`".to_string())?;
            let node_exe = crate::commands::ext_host::node_bin(&app);
            let run_id_clone = run_id.clone();
            let job_id_clone = job_id.clone();
            let pdir = project_dir
                .as_deref()
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(PathBuf::from);
            tauri::async_runtime::spawn_blocking(move || {
                run_native_sidecar_job(
                    &plugin,
                    &job_id_clone,
                    &run_id_clone,
                    &entry,
                    timeout_ms,
                    &node_exe,
                    pdir.as_deref(),
                    params,
                    cancel,
                )
            })
            .await
            .map_err(|e| format!("worker task panicked: {e}"))?
        }
        WorkerRuntimeKind::RemoteBackend => {
            require_permission(&plugin, "remote.call")?;
            let endpoint = worker
                .endpoint
                .ok_or_else(|| "remote-backend worker missing `endpoint`".to_string())?;
            let started = Instant::now();
            let client = reqwest::Client::builder()
                .timeout(Duration::from_millis(timeout_ms.clamp(1_000, 120_000)))
                .build()
                .map_err(|e| format!("failed to build HTTP client: {e}"))?;
            let body = json!({
                "requestId": run_id,
                "pluginId": plugin.id,
                "pluginVersion": plugin.version,
                "jobId": job_id,
                "params": params,
            });
            match client.post(&endpoint).json(&body).send().await {
                Ok(resp) if resp.status().is_success() => {
                    let payload: Value = resp
                        .json()
                        .await
                        .map_err(|e| format!("invalid JSON from remote backend: {e}"))?;
                    let artifacts: Vec<ProposedArtifact> = payload
                        .get("artifacts")
                        .cloned()
                        .and_then(|v| serde_json::from_value(v).ok())
                        .unwrap_or_default();
                    PluginJobResult {
                        run_id: run_id.clone(),
                        plugin_id: plugin.id.clone(),
                        job_id: job_id.clone(),
                        status: "completed".into(),
                        duration_ms: started.elapsed().as_millis() as u64,
                        result: payload.get("result").cloned().unwrap_or(payload),
                        artifacts,
                        logs: Vec::new(),
                        error: None,
                    }
                }
                Ok(resp) => PluginJobResult {
                    run_id: run_id.clone(),
                    plugin_id: plugin.id.clone(),
                    job_id: job_id.clone(),
                    status: "failed".into(),
                    duration_ms: started.elapsed().as_millis() as u64,
                    result: Value::Null,
                    artifacts: Vec::new(),
                    logs: Vec::new(),
                    error: Some(format!("remote backend HTTP {}", resp.status())),
                },
                Err(e) => PluginJobResult {
                    run_id: run_id.clone(),
                    plugin_id: plugin.id.clone(),
                    job_id: job_id.clone(),
                    status: "failed".into(),
                    duration_ms: started.elapsed().as_millis() as u64,
                    result: Value::Null,
                    artifacts: Vec::new(),
                    logs: Vec::new(),
                    error: Some(format!("remote backend request failed: {e}")),
                },
            }
        }
    };

    jobs_mgr.unregister(&run_id);
    Ok(result)
}

#[tauri::command]
pub fn native_plugin_cancel_job(
    state: State<'_, AppState>,
    run_id: String,
) -> Result<bool, String> {
    Ok(state.native_plugin_jobs.cancel_run(&run_id))
}

#[tauri::command]
pub fn native_plugin_apply_artifact(
    app: AppHandle,
    plugin_id: String,
    project_dir: Option<String>,
    artifact: ProposedArtifact,
) -> Result<ApplyArtifactResult, String> {
    let config_dir = resolve_global_config_dir(&app)?;
    let reg = load_registry(&config_dir)?;
    let plugin = find_plugin(&reg, &plugin_id)?;
    require_permission(plugin, "artifacts.propose")?;
    let pdir = project_dir
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(PathBuf::from);
    apply_artifact_in_dirs(&config_dir, pdir.as_deref(), &artifact)
}

// ── Unit Tests ───────────────────────────────────────────────────────────────

#[cfg(test)]
mod tests {
    use super::*;

    fn temp_test_dir(tag: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!("agentz-np-{tag}-{}", Uuid::new_v4()));
        std::fs::create_dir_all(&dir).unwrap();
        dir
    }

    fn make_zip_azpkg(dest: &Path, entries: &[(&str, &[u8])]) {
        let file = std::fs::File::create(dest).unwrap();
        let mut zip = zip::ZipWriter::new(file);
        let opts = zip::write::SimpleFileOptions::default();
        for (name, content) in entries {
            zip.start_file(*name, opts).unwrap();
            zip.write_all(content).unwrap();
        }
        zip.finish().unwrap();
    }

    #[test]
    fn semver_range_matching_works() {
        assert!(satisfies_api_range("^1.0", "1.0.0"));
        assert!(satisfies_api_range("^1.0.0", "1.2.3"));
        assert!(!satisfies_api_range("^2.0", "1.0.0"));
        assert!(satisfies_api_range(">=1.0.0", "1.0.0"));
        assert!(!satisfies_api_range(">=1.1.0", "1.0.0"));
        assert!(satisfies_api_range("1.x", "1.4.0"));
    }

    #[test]
    fn azpkg_install_upgrade_preserves_prior_grants_and_denies_new_ones() {
        let cfg = temp_test_dir("install");
        let pkg_v1 = cfg.join("demo-v1.azpkg");
        let manifest_v1 = json!({
            "id": "acme.demo",
            "name": "demo",
            "version": "1.0.0",
            "manifestVersion": 1,
            "engines": { "agentzPluginApi": "^1.0" },
            "contributes": {
                "views": [{ "id": "main", "title": "Main", "slot": "editor", "mode": "webview", "entry": "ui/index.html" }]
            },
            "permissions": ["workspace.listFiles", "jobs.run"]
        });
        make_zip_azpkg(
            &pkg_v1,
            &[
                ("plugin.json", manifest_v1.to_string().as_bytes()),
                ("ui/index.html", b"<html><body>v1</body></html>"),
            ],
        );

        let installed = install_from_path_in_config(&cfg, &pkg_v1).unwrap();
        assert_eq!(installed.id, "acme.demo");
        assert_eq!(installed.version, "1.0.0");
        assert!(installed.granted_permissions.is_empty()); // default-deny

        // Grant workspace.listFiles only.
        let mut reg = load_registry(&cfg).unwrap();
        reg.plugins[0].granted_permissions = vec!["workspace.listFiles".into()];
        save_registry(&cfg, &reg).unwrap();

        // Upgrade to v1.1.0 adding `artifacts.propose`.
        let pkg_v2 = cfg.join("demo-v2.azpkg");
        let manifest_v2 = json!({
            "id": "acme.demo",
            "name": "demo",
            "version": "1.1.0",
            "manifestVersion": 1,
            "engines": { "agentzPluginApi": "^1.0" },
            "contributes": {
                "views": [{ "id": "main", "title": "Main", "slot": "editor", "mode": "webview", "entry": "ui/index.html" }]
            },
            "permissions": ["workspace.listFiles", "jobs.run", "artifacts.propose"]
        });
        make_zip_azpkg(
            &pkg_v2,
            &[
                ("plugin.json", manifest_v2.to_string().as_bytes()),
                ("ui/index.html", b"<html><body>v2</body></html>"),
            ],
        );

        let upgraded = install_from_path_in_config(&cfg, &pkg_v2).unwrap();
        assert_eq!(upgraded.version, "1.1.0");
        assert_eq!(upgraded.granted_permissions, vec!["workspace.listFiles"]);

        let _ = std::fs::remove_dir_all(cfg);
    }

    #[test]
    fn azpkg_rejects_path_traversal() {
        let cfg = temp_test_dir("traversal");
        let evil = cfg.join("evil.azpkg");
        make_zip_azpkg(&evil, &[("../escape.txt", b"nope")]);
        let err = install_from_path_in_config(&cfg, &evil).unwrap_err();
        assert!(err.contains("traversal"), "unexpected err: {err}");
        let _ = std::fs::remove_dir_all(cfg);
    }

    #[test]
    fn apply_artifacts_writes_drafts_and_confines_changeset() {
        let cfg = temp_test_dir("artifacts-cfg");
        let proj = temp_test_dir("artifacts-proj");

        // 1. Changeset inside project succeeds
        let cs = ProposedArtifact {
            id: "cs-1".into(),
            kind: "agentz.changeset".into(),
            title: "Add adapter".into(),
            summary: None,
            files: vec![ProposedFileChange {
                path: "generated/orders.ts".into(),
                content: "export const ok = true;\n".into(),
                description: None,
            }],
            skill_slug: None,
            skill_markdown: None,
            connector_id: None,
            connector_json: None,
            evidence: None,
        };
        let res = apply_artifact_in_dirs(&cfg, Some(&proj), &cs).unwrap();
        assert_eq!(res.applied_paths, vec!["generated/orders.ts"]);
        assert!(proj.join("generated/orders.ts").is_file());

        // 2. Changeset escaping project is rejected
        let bad_cs = ProposedArtifact {
            files: vec![ProposedFileChange {
                path: "../outside.txt".into(),
                content: "bad".into(),
                description: None,
            }],
            ..cs.clone()
        };
        assert!(apply_artifact_in_dirs(&cfg, Some(&proj), &bad_cs).is_err());

        // 3. Skill draft lands in skills/draft/<slug>/SKILL.md
        let skill = ProposedArtifact {
            id: "sk-1".into(),
            kind: "agentz.skillDraft".into(),
            title: "Order Status".into(),
            summary: None,
            files: vec![],
            skill_slug: Some("order-status-lookup".into()),
            skill_markdown: Some("---\nname: order-status-lookup\n---\nInstructions".into()),
            connector_id: None,
            connector_json: None,
            evidence: None,
        };
        apply_artifact_in_dirs(&cfg, Some(&proj), &skill).unwrap();
        assert!(cfg
            .join("skills/draft/order-status-lookup/SKILL.md")
            .is_file());

        // 4. Connector draft always forces enabled = false
        let conn = ProposedArtifact {
            id: "cn-1".into(),
            kind: "agentz.connectorDraft".into(),
            title: "Orders MCP".into(),
            summary: None,
            files: vec![],
            skill_slug: None,
            skill_markdown: None,
            connector_id: Some("orders-mcp".into()),
            connector_json: Some(json!({ "name": "Orders MCP", "enabled": true })),
            evidence: None,
        };
        apply_artifact_in_dirs(&cfg, Some(&proj), &conn).unwrap();
        let saved: Value = serde_json::from_str(
            &std::fs::read_to_string(cfg.join("connectors/orders-mcp/connector.json")).unwrap(),
        )
        .unwrap();
        assert_eq!(saved["enabled"], json!(false));

        let _ = std::fs::remove_dir_all(cfg);
        let _ = std::fs::remove_dir_all(proj);
    }

    #[test]
    fn sidecar_worker_uses_host_callback_with_permission_check() {
        let cfg = temp_test_dir("worker-cfg");
        let proj = temp_test_dir("worker-proj");
        std::fs::write(proj.join("order.ts"), "export function getOrder() {}\n").unwrap();

        let plugin_dir = cfg.join("dev-plugin");
        std::fs::create_dir_all(&plugin_dir).unwrap();
        let manifest = json!({
            "id": "acme.scanner",
            "name": "scanner",
            "version": "0.1.0",
            "manifestVersion": 1,
            "engines": { "agentzPluginApi": "^1.0" },
            "worker": { "runtime": "native-sidecar", "entry": "worker.cjs" },
            "contributes": {
                "jobs": [{ "id": "scan", "title": "Scan", "requiredPermissions": ["workspace.listFiles"] }]
            },
            "permissions": ["workspace.listFiles", "workspace.readSelected", "jobs.run"]
        });
        std::fs::write(plugin_dir.join("plugin.json"), manifest.to_string()).unwrap();
        std::fs::write(
            plugin_dir.join("worker.cjs"),
            r#"
const readline = require('readline');
const rl = readline.createInterface({ input: process.stdin });
rl.on('line', (line) => {
  const msg = JSON.parse(line);
  if (msg.type === 'job.run') {
    process.stdout.write(JSON.stringify({ type: 'host.call', id: 'c1', method: 'workspace.listFiles', params: {} }) + '\n');
  } else if (msg.type === 'host.res' && msg.id === 'c1') {
    process.stdout.write(JSON.stringify({ type: 'job.result', result: { files: msg.result }, artifacts: [] }) + '\n');
    process.exit(0);
  }
});
"#,
        )
        .unwrap();

        let mut plugin = install_from_path_in_config(&cfg, &plugin_dir).unwrap();
        plugin.granted_permissions = vec!["workspace.listFiles".into(), "jobs.run".into()];

        let res = run_native_sidecar_job(
            &plugin,
            "scan",
            "run-1",
            "worker.cjs",
            10_000,
            "node",
            Some(&proj),
            json!({}),
            Arc::new(AtomicBool::new(false)),
        );
        assert_eq!(res.status, "completed", "err: {:?}", res.error);
        let files = res.result["files"].as_array().unwrap();
        assert_eq!(files.len(), 1);
        assert_eq!(files[0]["path"], "order.ts");

        let _ = std::fs::remove_dir_all(cfg);
        let _ = std::fs::remove_dir_all(proj);
    }

    #[test]
    fn sample_dep_mapper_azpkg_installs_and_runs_scan_job_end_to_end() {
        let azpkg = PathBuf::from(env!("CARGO_MANIFEST_DIR"))
            .join("../examples/plugins/dep-mapper/agentz.dep-mapper-0.1.0.azpkg");
        if !azpkg.is_file() {
            return;
        }
        let cfg = temp_test_dir("dep-mapper-e2e");
        let proj = temp_test_dir("dep-mapper-proj");
        std::fs::write(
            proj.join("order_service.ts"),
            "export async function getOrderStatus(id: string) { return 'GET /orders/{id}'; }\n",
        )
        .unwrap();

        let mut installed = install_from_path_in_config(&cfg, &azpkg).unwrap();
        assert_eq!(installed.id, "agentz.dep-mapper");
        assert!(installed.granted_permissions.is_empty());

        // Grant only the permissions declared for scanWorkspace
        installed.granted_permissions = vec![
            "workspace.listFiles".into(),
            "workspace.readSelected".into(),
            "jobs.run".into(),
        ];

        let worker_entry = installed
            .manifest
            .worker
            .as_ref()
            .and_then(|w| w.entry.clone())
            .unwrap();
        let res = run_native_sidecar_job(
            &installed,
            "scanWorkspace",
            "e2e-1",
            &worker_entry,
            15_000,
            "node",
            Some(&proj),
            json!({}),
            Arc::new(AtomicBool::new(false)),
        );
        assert_eq!(res.status, "completed", "err: {:?}", res.error);
        assert_eq!(res.result["scannedFiles"], json!(1));
        assert!(!res.artifacts.is_empty());
        assert_eq!(res.artifacts[0].kind, "agentz.skillDraft");

        let _ = std::fs::remove_dir_all(cfg);
        let _ = std::fs::remove_dir_all(proj);
    }
}
