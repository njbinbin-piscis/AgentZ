//! BotZ worktree policy: where member workspaces live and how they are kept out of the
//! user's way.
//!
//! The engine keeps one git worktree per todo (`PerTodo`) so a review round, a direct
//! follow-up message or a restart keeps working on the same branch. Worktrees sit inside the
//! project under [`ROOT`] so they are inside the workspace the user already trusts, and are
//! listed in `.git/info/exclude` so they never show up in the user's `git status`.

use std::path::{Path, PathBuf};

use piscis_kernel::pool::git::{self, WorktreeLifetime, WorktreeOptions};

/// Worktree root, relative to the project directory.
pub const ROOT: &str = ".agentz-worktrees/botz";

/// The options every BotZ pool store uses.
pub fn options() -> WorktreeOptions {
    WorktreeOptions {
        lifetime: WorktreeLifetime::PerTodo,
        root: Some(PathBuf::from(ROOT)),
        // A todo without isolation would write into the user's checkout. Block it instead and
        // say why.
        allow_fallback: false,
        // Off by default; a member working from an old base is told what changed instead.
        stale_base_threshold: None,
    }
}

/// Install the options process-wide. Call once at start-up, before any pool store exists.
pub fn configure() {
    git::set_default_worktree_options(options());
}

/// Absolute worktree root of a project.
pub fn root_for(project_dir: &Path) -> PathBuf {
    options().resolved_root(project_dir).unwrap_or_else(|| git::default_worktree_root(project_dir))
}

/// Make git ignore the worktree root of a project (idempotent, best effort).
pub fn ensure_excluded(project_dir: &Path) {
    let Some(first) = ROOT.split('/').next() else { return };
    let entry = format!("/{first}/");
    let out = piscis_kernel::proc::std_command("git")
        .args(["rev-parse", "--git-path", "info/exclude"])
        .current_dir(project_dir)
        .output();
    let Ok(out) = out else { return };
    if !out.status.success() {
        return;
    }
    let rel = String::from_utf8_lossy(&out.stdout).trim().to_string();
    if rel.is_empty() {
        return;
    }
    let path = {
        let p = PathBuf::from(&rel);
        if p.is_absolute() {
            p
        } else {
            project_dir.join(p)
        }
    };
    let current = std::fs::read_to_string(&path).unwrap_or_default();
    if current.lines().any(|l| l.trim() == entry) {
        return;
    }
    if let Some(parent) = path.parent() {
        let _ = std::fs::create_dir_all(parent);
    }
    let mut next = current;
    if !next.is_empty() && !next.ends_with('\n') {
        next.push('\n');
    }
    next.push_str(&entry);
    next.push('\n');
    let _ = std::fs::write(&path, next);
}

// ─── .agentz.yaml: shared directories, copy files and setup/archive scripts ──────────────

use std::sync::{Arc, OnceLock};

use piscis_kernel::pool::setup::{
    list_kept_branches, set_worktree_hooks, WorktreeHookContext, WorktreeHooks, WorktreeSetup,
};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};

/// What a project asks of its member worktrees, from `botz:` in `<project>/.agentz.yaml`.
///
/// ```yaml
/// botz:
///   shared_dirs: [node_modules]   # git-ignored directories linked from the project
///   copy_files: [.env]            # git-ignored files copied into each worktree
///   setup: npm install            # runs once in a new worktree (needs approval)
///   archive: echo done            # runs before a kept worktree is removed (needs approval)
/// ```
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct ProjectWorktreeConfig {
    #[serde(default)]
    pub shared_dirs: Vec<String>,
    #[serde(default)]
    pub copy_files: Vec<String>,
    #[serde(default)]
    pub setup: Option<String>,
    #[serde(default)]
    pub archive: Option<String>,
}

#[derive(Deserialize, Default)]
struct ConfigFile {
    #[serde(default)]
    botz: ProjectWorktreeConfig,
}

impl ProjectWorktreeConfig {
    pub fn is_empty(&self) -> bool {
        self.shared_dirs.is_empty() && self.copy_files.is_empty() && self.setup.is_none() && self.archive.is_none()
    }

    /// Digest of the two scripts. Approval is bound to it, so editing a script revokes it.
    pub fn scripts_digest(&self) -> Option<String> {
        if self.setup.is_none() && self.archive.is_none() {
            return None;
        }
        let mut h = Sha256::new();
        h.update(b"setup\0");
        h.update(self.setup.as_deref().unwrap_or("").as_bytes());
        h.update(b"\0archive\0");
        h.update(self.archive.as_deref().unwrap_or("").as_bytes());
        Some(hex::encode(h.finalize()))
    }
}

/// Parse the `botz:` section. A missing file or section is an empty config; a malformed one is
/// an error the caller can show.
pub fn parse_config(text: &str) -> Result<ProjectWorktreeConfig, String> {
    let mut cfg = serde_yaml::from_str::<ConfigFile>(text).map_err(|e| format!(".agentz.yaml: {e}"))?.botz;
    for s in [&mut cfg.setup, &mut cfg.archive] {
        if s.as_deref().is_some_and(|v| v.trim().is_empty()) {
            *s = None;
        }
    }
    Ok(cfg)
}

pub fn load_config(project_dir: &Path) -> Result<ProjectWorktreeConfig, String> {
    match std::fs::read_to_string(project_dir.join(".agentz.yaml")) {
        Ok(text) => parse_config(&text),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(ProjectWorktreeConfig::default()),
        Err(e) => Err(format!(".agentz.yaml: {e}")),
    }
}

static APPROVALS: OnceLock<PathBuf> = OnceLock::new();

/// Approvals live in the app's own config directory, never in the project: a member that can
/// edit the repository must not be able to approve its own script.
fn approvals() -> std::collections::BTreeMap<String, Vec<String>> {
    APPROVALS
        .get()
        .and_then(|p| std::fs::read_to_string(p).ok())
        .and_then(|t| serde_json::from_str(&t).ok())
        .unwrap_or_default()
}

fn project_key(project_dir: &Path) -> String {
    project_dir.to_string_lossy().replace('\\', "/").trim_end_matches('/').to_lowercase()
}

pub fn scripts_approved(project_dir: &Path, digest: &str) -> bool {
    approvals().get(&project_key(project_dir)).is_some_and(|v| v.iter().any(|d| d == digest))
}

/// Record the user's approval. Refused when the file changed since the user looked at it.
pub fn approve_scripts(project_dir: &Path, digest: &str) -> Result<(), String> {
    let current = load_config(project_dir)?.scripts_digest();
    if current.as_deref() != Some(digest) {
        return Err("the scripts in .agentz.yaml changed; review them again".into());
    }
    let path = APPROVALS.get().ok_or("approval store is not initialised")?;
    let mut all = approvals();
    let list = all.entry(project_key(project_dir)).or_default();
    if !list.iter().any(|d| d == digest) {
        list.push(digest.to_string());
    }
    if let Some(parent) = path.parent() {
        std::fs::create_dir_all(parent).map_err(|e| e.to_string())?;
    }
    std::fs::write(path, serde_json::to_string_pretty(&all).map_err(|e| e.to_string())?).map_err(|e| e.to_string())
}

const SCRIPT_TIMEOUT: std::time::Duration = std::time::Duration::from_secs(600);

/// Run a project script in `cwd` through the platform shell, bounded in time.
fn run_script(script: &str, ctx: &WorktreeHookContext, cwd: &Path) -> Result<(), String> {
    let mut cmd = if cfg!(windows) {
        let mut c = piscis_kernel::proc::std_command("cmd");
        c.args(["/D", "/S", "/C", script]);
        c
    } else {
        let mut c = piscis_kernel::proc::std_command("sh");
        c.args(["-c", script]);
        c
    };
    let mut child = cmd
        .current_dir(cwd)
        .env("AGENTZ_PROJECT_DIR", &ctx.project_dir)
        .env("AGENTZ_WORKTREE", &ctx.worktree)
        .env("AGENTZ_BRANCH", &ctx.branch)
        .env("AGENTZ_MEMBER", &ctx.member)
        .env("AGENTZ_TODO_ID", &ctx.todo_id)
        .stdin(std::process::Stdio::null())
        .stdout(std::process::Stdio::null())
        .stderr(std::process::Stdio::piped())
        .spawn()
        .map_err(|e| format!("cannot start the script: {e}"))?;
    let started = std::time::Instant::now();
    loop {
        match child.try_wait() {
            Ok(Some(status)) if status.success() => return Ok(()),
            Ok(Some(status)) => {
                let mut err = String::new();
                if let Some(mut s) = child.stderr.take() {
                    use std::io::Read;
                    let _ = s.read_to_string(&mut err);
                }
                let tail: String = err.trim().chars().rev().take(400).collect::<Vec<_>>().into_iter().rev().collect();
                return Err(format!("script exited with {status}{}", if tail.is_empty() { String::new() } else { format!(": {tail}") }));
            }
            Ok(None) if started.elapsed() > SCRIPT_TIMEOUT => {
                let _ = child.kill();
                return Err(format!("script did not finish within {} seconds", SCRIPT_TIMEOUT.as_secs()));
            }
            Ok(None) => std::thread::sleep(std::time::Duration::from_millis(200)),
            Err(e) => return Err(e.to_string()),
        }
    }
}

/// Engine hooks: shared directories always apply; scripts only run once the user approved
/// their exact text.
struct ProjectHooks;

#[async_trait::async_trait]
impl WorktreeHooks for ProjectHooks {
    fn setup(&self, project_dir: &Path) -> WorktreeSetup {
        let cfg = load_config(project_dir).unwrap_or_default();
        WorktreeSetup { shared_dirs: cfg.shared_dirs, copy_files: cfg.copy_files }
    }

    async fn after_create(&self, ctx: &WorktreeHookContext) -> Result<(), String> {
        let cfg = load_config(&ctx.project_dir)?;
        let Some(script) = cfg.setup.clone() else { return Ok(()) };
        let digest = cfg.scripts_digest().unwrap_or_default();
        if !scripts_approved(&ctx.project_dir, &digest) {
            return Err("this project's .agentz.yaml has a setup script that you have not approved yet. Review and approve it in the room (Setup scripts), then resume the todo".into());
        }
        let ctx = ctx.clone();
        tokio::task::spawn_blocking(move || {
            let cwd = ctx.worktree.clone();
            run_script(&script, &ctx, &cwd)
        })
        .await
        .map_err(|e| e.to_string())?
        .map_err(|e| format!("setup script failed: {e}"))
    }

    async fn before_remove(&self, ctx: &WorktreeHookContext) {
        let Ok(cfg) = load_config(&ctx.project_dir) else { return };
        let Some(script) = cfg.archive.clone() else { return };
        if !scripts_approved(&ctx.project_dir, &cfg.scripts_digest().unwrap_or_default()) || !ctx.worktree.exists() {
            return;
        }
        let ctx = ctx.clone();
        let res = tokio::task::spawn_blocking(move || {
            let cwd = ctx.worktree.clone();
            run_script(&script, &ctx, &cwd)
        })
        .await;
        if let Ok(Err(e)) = res {
            tracing::warn!(target: "botz::worktree", "archive script failed: {e}");
        }
    }
}

/// Install the project hooks. `approvals_file` is where script approvals are kept.
pub fn install_hooks(approvals_file: PathBuf) {
    let _ = APPROVALS.set(approvals_file);
    set_worktree_hooks(Some(Arc::new(ProjectHooks)));
}

/// A branch that still holds work after its todo is gone from the board.
#[derive(Debug, Clone, Serialize)]
pub struct PendingBranch {
    pub branch: String,
    pub ahead: u32,
    pub last_commit_at: Option<String>,
    pub last_subject: Option<String>,
    pub worktree: Option<String>,
    pub worktree_bytes: Option<u64>,
}

pub fn pending_branches(project_dir: &Path) -> Vec<PendingBranch> {
    list_kept_branches(project_dir)
        .into_iter()
        .map(|k| PendingBranch {
            branch: k.branch,
            ahead: k.ahead,
            last_commit_at: k.last_commit_at,
            last_subject: k.last_subject,
            worktree: k.worktree.map(|p| p.to_string_lossy().into_owned()),
            worktree_bytes: k.worktree_bytes,
        })
        .collect()
}

/// Remove a branch and its worktree (links first), on the user's explicit request.
pub fn discard_branch(project_dir: &Path, branch: &str) -> Result<(), String> {
    if !branch.starts_with("koi/") {
        return Err("only koi/* branches can be discarded here".into());
    }
    if let Some(k) = list_kept_branches(project_dir).into_iter().find(|k| k.branch == branch) {
        if let Some(wt) = k.worktree {
            let setup = ProjectHooks.setup(project_dir);
            piscis_kernel::pool::setup::detach_shared_dirs(&wt, &setup);
            git::remove_todo_worktree(&wt)?;
        }
    }
    git::delete_todo_branch(project_dir, branch, true)
}
#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn root_is_inside_the_project() {
        let p = Path::new("/p/proj");
        assert_eq!(root_for(p), p.join(".agentz-worktrees/botz"));
    }

    #[test]
    fn options_isolate_and_never_fall_back() {
        let o = options();
        assert_eq!(o.lifetime, WorktreeLifetime::PerTodo);
        assert!(!o.allow_fallback);
    }

    #[test]
    fn exclude_entry_is_written_once() {
        let tmp = std::env::temp_dir().join(format!("agentz-excl-{}-{}", std::process::id(), std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).unwrap().as_nanos()));
        std::fs::create_dir_all(&tmp).unwrap();
        let ok = std::process::Command::new("git").args(["init", "-q"]).current_dir(&tmp).status();
        if !ok.map(|s| s.success()).unwrap_or(false) {
            return;
        }
        ensure_excluded(&tmp);
        ensure_excluded(&tmp);
        let text = std::fs::read_to_string(tmp.join(".git/info/exclude")).unwrap();
        assert_eq!(text.matches("/.agentz-worktrees/").count(), 1, "{text}");
        let _ = std::fs::remove_dir_all(&tmp);
    }

    #[test]
    fn config_parses_the_botz_section_and_ignores_blank_scripts() {
        let c = parse_config("botz:\n  shared_dirs: [node_modules]\n  copy_files: [.env]\n  setup: npm ci\n  archive: '  '\n").unwrap();
        assert_eq!(c.shared_dirs, ["node_modules"]);
        assert_eq!(c.copy_files, [".env"]);
        assert_eq!(c.setup.as_deref(), Some("npm ci"));
        assert!(c.archive.is_none());
        assert!(parse_config("other: 1\n").unwrap().is_empty());
        assert!(parse_config("botz: [").is_err());
    }

    #[test]
    fn digest_changes_with_either_script_and_is_absent_without_scripts() {
        let a = ProjectWorktreeConfig { setup: Some("a".into()), ..Default::default() };
        let b = ProjectWorktreeConfig { setup: Some("b".into()), ..Default::default() };
        let c = ProjectWorktreeConfig { setup: Some("a".into()), archive: Some("x".into()), ..Default::default() };
        assert_ne!(a.scripts_digest(), b.scripts_digest());
        assert_ne!(a.scripts_digest(), c.scripts_digest());
        assert!(ProjectWorktreeConfig { shared_dirs: vec!["x".into()], ..Default::default() }.scripts_digest().is_none());
    }

    #[test]
    fn approval_is_bound_to_the_current_script_text() {
        let dir = std::env::temp_dir().join(format!("agentz-appr-{}-{}", std::process::id(), std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).unwrap().as_nanos()));
        std::fs::create_dir_all(&dir).unwrap();
        let _ = APPROVALS.set(dir.join("approvals.json"));
        let project = dir.join("proj");
        std::fs::create_dir_all(&project).unwrap();
        std::fs::write(project.join(".agentz.yaml"), "botz:\n  setup: echo hi\n").unwrap();
        let digest = load_config(&project).unwrap().scripts_digest().unwrap();
        assert!(!scripts_approved(&project, &digest));
        assert!(approve_scripts(&project, "stale").is_err());
        approve_scripts(&project, &digest).unwrap();
        assert!(scripts_approved(&project, &digest));
        std::fs::write(project.join(".agentz.yaml"), "botz:\n  setup: echo changed\n").unwrap();
        let changed = load_config(&project).unwrap().scripts_digest().unwrap();
        assert!(!scripts_approved(&project, &changed), "editing the script revokes approval");
        let _ = std::fs::remove_dir_all(&dir);
    }}
