//! Preparing a new todo worktree, and the hooks a host can attach to its lifecycle.
//!
//! A fresh git worktree contains tracked files only. Real projects also need things git
//! ignores: `node_modules`, a virtualenv, a build cache, `.env`. [`WorktreeSetup`] lists those;
//! the engine links the directories (symlink, or a junction on Windows) and copies the files.
//! Only paths that exist in the primary checkout **and** are ignored by git are touched, so a
//! setup list can never shadow or overwrite tracked content.
//!
//! The engine never runs a script. A host that wants one (install dependencies, start a
//! service) implements [`WorktreeHooks`] and decides how the script is approved and run.

use std::path::{Component, Path, PathBuf};
use std::sync::{Arc, RwLock};

use async_trait::async_trait;

use super::git::git_text;

/// What to bring into a new worktree from the primary checkout.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct WorktreeSetup {
    /// Directories to link instead of copy (`node_modules`, `.venv`, `target`).
    pub shared_dirs: Vec<String>,
    /// Ignored files to copy (`.env`, `config/local.json`).
    pub copy_files: Vec<String>,
}

impl WorktreeSetup {
    pub fn is_empty(&self) -> bool {
        self.shared_dirs.is_empty() && self.copy_files.is_empty()
    }
}

/// What [`apply_worktree_setup`] did, and what it refused with the reason.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct SetupReport {
    pub linked: Vec<String>,
    pub copied: Vec<String>,
    pub skipped: Vec<(String, String)>,
}

/// Facts about a worktree handed to [`WorktreeHooks`].
#[derive(Debug, Clone)]
pub struct WorktreeHookContext {
    pub project_dir: PathBuf,
    pub worktree: PathBuf,
    pub branch: String,
    pub member: String,
    pub todo_id: String,
}

/// Host extension points around a todo worktree. All methods have do-nothing defaults.
#[async_trait]
pub trait WorktreeHooks: Send + Sync {
    /// What to link or copy into a new worktree of `project_dir`. Read per project, so the host
    /// can take it from a project file.
    fn setup(&self, _project_dir: &Path) -> WorktreeSetup {
        WorktreeSetup::default()
    }

    /// Called once after a worktree was created and set up. An `Err` removes the new worktree
    /// (the branch stays) and the todo is blocked with the message, so the next attempt starts
    /// from a clean slate and runs the hook again.
    async fn after_create(&self, _ctx: &WorktreeHookContext) -> Result<(), String> {
        Ok(())
    }

    /// Called before the host's merge or discard removes the worktree. Failures are the
    /// host's to log; removal continues.
    async fn before_remove(&self, _ctx: &WorktreeHookContext) {}
}

static HOOKS: RwLock<Option<Arc<dyn WorktreeHooks>>> = RwLock::new(None);

/// Install the process-wide hooks. Pass `None` to remove them.
pub fn set_worktree_hooks(hooks: Option<Arc<dyn WorktreeHooks>>) {
    if let Ok(mut h) = HOOKS.write() {
        *h = hooks;
    }
}

/// The installed hooks, if any.
pub fn worktree_hooks() -> Option<Arc<dyn WorktreeHooks>> {
    HOOKS.read().ok().and_then(|h| h.clone())
}

/// A relative path inside the project: no root, no `..`, not inside `.git`.
fn safe_relative(p: &str) -> Option<PathBuf> {
    let path = Path::new(p.trim());
    if p.trim().is_empty() || path.is_absolute() {
        return None;
    }
    let mut out = PathBuf::new();
    for c in path.components() {
        match c {
            Component::Normal(s) => {
                if s == ".git" {
                    return None;
                }
                out.push(s);
            }
            Component::CurDir => {}
            _ => return None,
        }
    }
    if out.as_os_str().is_empty() {
        None
    } else {
        Some(out)
    }
}

fn is_git_ignored(project_dir: &Path, rel: &Path) -> bool {
    let rel = rel.to_string_lossy().replace('\\', "/");
    // `git check-ignore -q` exits 0 when ignored, 1 when not. A trailing slash is added for
    // directories so patterns such as `node_modules/` match.
    let probe = if project_dir.join(&rel).is_dir() { format!("{rel}/") } else { rel };
    super::git::std_git_command()
        .args(["check-ignore", "-q", "--", &probe])
        .current_dir(project_dir)
        .status()
        .map(|s| s.success())
        .unwrap_or(false)
}

/// Link `target` at `link`: a symlink on Unix, a junction on Windows (no privilege needed).
pub fn link_dir(target: &Path, link: &Path) -> std::io::Result<()> {
    #[cfg(unix)]
    {
        std::os::unix::fs::symlink(target, link)
    }
    #[cfg(windows)]
    {
        let out = crate::proc::std_command("cmd")
            .args(["/C", "mklink", "/J"])
            .arg(link)
            .arg(target)
            .output()?;
        if out.status.success() {
            Ok(())
        } else {
            Err(std::io::Error::other(String::from_utf8_lossy(&out.stderr).trim().to_string()))
        }
    }
    #[cfg(not(any(unix, windows)))]
    {
        let _ = (target, link);
        Err(std::io::Error::other("links are not supported on this platform"))
    }
}

/// Remove a link made by [`link_dir`] without touching what it points at.
pub fn unlink_dir(link: &Path) -> std::io::Result<()> {
    // A junction or directory symlink is removed with remove_dir; a file symlink with
    // remove_file. Never `remove_dir_all`, which could follow the link into the target.
    std::fs::remove_dir(link).or_else(|_| std::fs::remove_file(link))
}

/// Apply `setup` to a freshly created worktree. Never fails as a whole: every refused or
/// failed entry is reported in [`SetupReport::skipped`] with the reason.
pub fn apply_worktree_setup(project_dir: &Path, worktree: &Path, setup: &WorktreeSetup) -> SetupReport {
    let mut linked = Vec::new();
    let mut copied = Vec::new();
    let mut skipped: Vec<(String, String)> = Vec::new();
    let mut note = |name: &str, why: &str| skipped.push((name.to_string(), why.to_string()));

    for (names, is_dir) in [(&setup.shared_dirs, true), (&setup.copy_files, false)] {
        for name in names {
            let Some(rel) = safe_relative(name) else {
                note(name, "not a relative path inside the project");
                continue;
            };
            let src = project_dir.join(&rel);
            let dst = worktree.join(&rel);
            if is_dir && !src.is_dir() {
                note(name, "not a directory in the project");
                continue;
            }
            if !is_dir && !src.is_file() {
                note(name, "not a file in the project");
                continue;
            }
            if dst.exists() || dst.symlink_metadata().is_ok() {
                note(name, "already present in the worktree");
                continue;
            }
            if !is_git_ignored(project_dir, &rel) {
                note(name, "not ignored by git, so it is part of the worktree already or should be");
                continue;
            }
            if let Some(parent) = dst.parent() {
                if let Err(e) = std::fs::create_dir_all(parent) {
                    note(name, &format!("cannot create {}: {e}", parent.display()));
                    continue;
                }
            }
            let done = if is_dir { link_dir(&src, &dst) } else { std::fs::copy(&src, &dst).map(|_| ()) };
            match done {
                Ok(()) if is_dir => linked.push(name.clone()),
                Ok(()) => copied.push(name.clone()),
                Err(e) => note(name, &e.to_string()),
            }
        }
    }
    SetupReport { linked, copied, skipped }
}

/// Remove the links a setup created before a worktree directory is deleted, so deleting the
/// worktree can never reach into the primary checkout.
pub fn detach_shared_dirs(worktree: &Path, setup: &WorktreeSetup) {
    for name in &setup.shared_dirs {
        if let Some(rel) = safe_relative(name) {
            let p = worktree.join(rel);
            if p.symlink_metadata().map(|m| m.file_type().is_symlink() || is_junction(&p)).unwrap_or(false) {
                let _ = unlink_dir(&p);
            }
        }
    }
}

#[cfg(windows)]
fn is_junction(p: &Path) -> bool {
    use std::os::windows::fs::MetadataExt;
    const REPARSE_POINT: u32 = 0x400;
    p.symlink_metadata().map(|m| m.file_attributes() & REPARSE_POINT != 0).unwrap_or(false)
}

#[cfg(not(windows))]
fn is_junction(_p: &Path) -> bool {
    false
}

/// A `koi/*` branch that still holds work: not merged into the project's checked-out branch.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct KeptBranch {
    pub branch: String,
    /// Commits on the branch that the project's branch does not have.
    pub ahead: u32,
    pub last_commit_at: Option<String>,
    pub last_subject: Option<String>,
    /// Worktree currently checked out on this branch, if any.
    pub worktree: Option<PathBuf>,
    /// Disk used by that worktree, not counting linked directories. Capped.
    pub worktree_bytes: Option<u64>,
}

const SIZE_CAP: u64 = 4 * 1024 * 1024 * 1024;

fn dir_size(path: &Path) -> u64 {
    fn walk(p: &Path, total: &mut u64) {
        if *total >= SIZE_CAP {
            return;
        }
        let Ok(rd) = std::fs::read_dir(p) else { return };
        for entry in rd.flatten() {
            let Ok(meta) = entry.path().symlink_metadata() else { continue };
            if meta.file_type().is_symlink() || is_junction(&entry.path()) {
                continue;
            }
            if meta.is_dir() {
                if entry.file_name() == ".git" {
                    continue;
                }
                walk(&entry.path(), total);
            } else {
                *total += meta.len();
            }
        }
    }
    let mut total = 0;
    walk(path, &mut total);
    total
}

/// `koi/*` branches with unmerged commits, newest activity first. Nothing is deleted; this is
/// the list a host shows so the user can merge or discard what is left over.
pub fn list_kept_branches(project_dir: &Path) -> Vec<KeptBranch> {
    let Ok(branches) = git_text(
        project_dir,
        &["for-each-ref", "--format=%(refname:short)", "refs/heads/koi/"],
    ) else {
        return Vec::new();
    };
    let worktrees = super::git::registered_worktrees(project_dir);
    let mut out = Vec::new();
    for branch in branches.lines().map(str::trim).filter(|b| !b.is_empty()) {
        let range = format!("HEAD..{branch}");
        let ahead: u32 = git_text(project_dir, &["rev-list", "--count", &range])
            .ok()
            .and_then(|s| s.trim().parse().ok())
            .unwrap_or(0);
        if ahead == 0 {
            continue;
        }
        let last = git_text(project_dir, &["log", "-1", "--format=%cI%x1f%s", branch]).ok();
        let (last_commit_at, last_subject) = match last.as_deref().and_then(|l| l.split_once('\u{1f}')) {
            Some((at, subject)) => (Some(at.trim().to_string()), Some(subject.trim().to_string())),
            None => (None, None),
        };
        let worktree = worktrees
            .iter()
            .find(|(_, b)| b.as_deref() == Some(branch))
            .map(|(p, _)| PathBuf::from(p))
            .filter(|p| p.exists());
        let worktree_bytes = worktree.as_deref().map(dir_size);
        out.push(KeptBranch {
            branch: branch.to_string(),
            ahead,
            last_commit_at,
            last_subject,
            worktree,
            worktree_bytes,
        });
    }
    out.sort_by(|a, b| b.last_commit_at.cmp(&a.last_commit_at));
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    fn git_available() -> bool {
        std::process::Command::new("git").arg("--version").output().map(|o| o.status.success()).unwrap_or(false)
    }

    fn git(dir: &Path, args: &[&str]) {
        let out = std::process::Command::new("git")
            .args(["-c", "user.name=t", "-c", "user.email=t@t"])
            .args(args)
            .current_dir(dir)
            .output()
            .expect("git");
        assert!(out.status.success(), "git {args:?}: {}", String::from_utf8_lossy(&out.stderr));
    }

    fn repo_with_ignored() -> (tempfile::TempDir, PathBuf) {
        let tmp = tempfile::tempdir().unwrap();
        let proj = tmp.path().join("proj");
        std::fs::create_dir_all(proj.join("node_modules/pkg")).unwrap();
        std::fs::write(proj.join("node_modules/pkg/index.js"), "x").unwrap();
        std::fs::write(proj.join(".gitignore"), "node_modules/\n.env\n").unwrap();
        std::fs::write(proj.join(".env"), "SECRET=1").unwrap();
        std::fs::write(proj.join("tracked.txt"), "t").unwrap();
        git(&proj, &["init", "-q"]);
        git(&proj, &["add", "."]);
        git(&proj, &["commit", "-q", "-m", "init"]);
        (tmp, proj)
    }

    #[test]
    fn rejects_unsafe_paths() {
        assert!(safe_relative("../x").is_none());
        assert!(safe_relative("/etc").is_none());
        assert!(safe_relative(".git/config").is_none());
        assert!(safe_relative("a/../b").is_none());
        assert!(safe_relative("").is_none());
        assert_eq!(safe_relative("./node_modules"), Some(PathBuf::from("node_modules")));
    }

    #[test]
    fn links_ignored_dirs_and_copies_ignored_files_only() {
        if !git_available() {
            return;
        }
        let (tmp, proj) = repo_with_ignored();
        let wt = tmp.path().join("wt");
        git(&proj, &["worktree", "add", "-q", "-b", "koi/x-1", &wt.to_string_lossy()]);
        let setup = WorktreeSetup {
            shared_dirs: vec!["node_modules".into(), "tracked.txt".into(), "../escape".into(), "missing".into()],
            copy_files: vec![".env".into(), "tracked.txt".into()],
        };
        let report = apply_worktree_setup(&proj, &wt, &setup);
        assert_eq!(report.linked, vec!["node_modules".to_string()], "{report:?}");
        assert_eq!(report.copied, vec![".env".to_string()], "{report:?}");
        assert!(wt.join("node_modules/pkg/index.js").exists(), "the link reaches the project's directory");
        assert_eq!(std::fs::read_to_string(wt.join(".env")).unwrap(), "SECRET=1");
        let skipped: Vec<&str> = report.skipped.iter().map(|(n, _)| n.as_str()).collect();
        assert!(skipped.contains(&"../escape") && skipped.contains(&"missing") && skipped.contains(&"tracked.txt"));
        // tracked.txt already exists in the worktree and is tracked: never replaced.
        assert_eq!(std::fs::read_to_string(wt.join("tracked.txt")).unwrap(), "t");
    }

    #[test]
    fn detaching_links_before_removal_keeps_the_primary_checkout_intact() {
        if !git_available() {
            return;
        }
        let (tmp, proj) = repo_with_ignored();
        let wt = tmp.path().join("wt");
        git(&proj, &["worktree", "add", "-q", "-b", "koi/x-2", &wt.to_string_lossy()]);
        let setup = WorktreeSetup { shared_dirs: vec!["node_modules".into()], copy_files: vec![] };
        apply_worktree_setup(&proj, &wt, &setup);
        detach_shared_dirs(&wt, &setup);
        std::fs::remove_dir_all(&wt).unwrap();
        assert!(proj.join("node_modules/pkg/index.js").exists());
    }

    #[test]
    fn kept_branches_list_unmerged_work_only() {
        if !git_available() {
            return;
        }
        let (tmp, proj) = repo_with_ignored();
        let wt = tmp.path().join("wt");
        git(&proj, &["worktree", "add", "-q", "-b", "koi/kept-1", &wt.to_string_lossy()]);
        std::fs::write(wt.join("new.txt"), "work").unwrap();
        git(&wt, &["add", "."]);
        git(&wt, &["commit", "-q", "-m", "member work"]);
        git(&proj, &["branch", "koi/merged-1"]);
        let kept = list_kept_branches(&proj);
        assert_eq!(kept.len(), 1, "{kept:?}");
        assert_eq!(kept[0].branch, "koi/kept-1");
        assert_eq!(kept[0].ahead, 1);
        assert_eq!(kept[0].last_subject.as_deref(), Some("member work"));
        assert!(kept[0].worktree.is_some() && kept[0].worktree_bytes.unwrap_or(0) > 0);
    }
}
