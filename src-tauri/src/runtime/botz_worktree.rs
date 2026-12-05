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
}
