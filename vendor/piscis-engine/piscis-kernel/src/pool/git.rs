//! Git helpers used by the pool services.
//!
//! Extracted verbatim (minus the Tauri `ToolContext` cancellation knob)
//! from the desktop-side `pool_org` tool. The service layer owns the
//! cancellation token; callers pass an `Option<Arc<AtomicBool>>` that
//! ticks every 100 ms while the subprocess runs.

use crate::proc::{std_command, tokio_command};
use std::path::Path;
use std::process::Output;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;
use tokio::time::Duration;

/// Keep non-ASCII paths unescaped in line-based output.
const UNQUOTED_PATHS: [&str; 2] = ["-c", "core.quotepath=false"];

fn tokio_git_command() -> tokio::process::Command {
    let mut cmd = tokio_command("git");
    cmd.args(UNQUOTED_PATHS);
    cmd
}

pub(super) fn std_git_command() -> std::process::Command {
    let mut cmd = std_command("git");
    cmd.args(UNQUOTED_PATHS);
    cmd
}

/// Run `git <args>` inside `dir` with an async cancellation check.
///
/// Returns the raw `Output` so callers can decide how to present
/// stdout/stderr back to the user.
pub async fn run_git(
    dir: &Path,
    args: &[&str],
    cancel: Option<Arc<AtomicBool>>,
) -> anyhow::Result<Output> {
    if let Some(flag) = cancel.as_ref() {
        if flag.load(Ordering::Relaxed) {
            anyhow::bail!("Operation cancelled by user");
        }
    }

    let mut cmd = tokio_git_command();
    cmd.args(args).current_dir(dir).kill_on_drop(true);

    let cancel_flag = cancel.clone();
    let output = tokio::select! {
        biased;
        _ = async move {
            while cancel_flag
                .as_ref()
                .map(|f| !f.load(Ordering::Relaxed))
                .unwrap_or(true)
            {
                if cancel_flag.is_none() {
                    // No cancel knob wired — this arm should never fire.
                    std::future::pending::<()>().await;
                }
                tokio::time::sleep(Duration::from_millis(100)).await;
            }
        } => {
            anyhow::bail!("Operation cancelled by user");
        }
        result = cmd.output() => result?,
    };

    Ok(output)
}

/// Outcome of [`ensure_git_repo`]: tells the service layer whether it
/// had to create a new repo (so it can mention that in the user-facing
/// summary) or whether the directory was already a repo.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum GitInitOutcome {
    /// The directory was not a project directory before (created).
    Initialised,
    /// `.git` was already present — nothing changed.
    AlreadyInitialised,
}

/// Make sure `dir` exists and is a git repository. Creates `.gitignore`
/// (containing `.koi-worktrees/`) and an empty initial commit if the
/// repo is freshly created.
///
/// Returns an error if `dir` cannot be created, if `git init` fails,
/// or if the operation is cancelled.
pub async fn ensure_git_repo(
    dir: &Path,
    cancel: Option<Arc<AtomicBool>>,
) -> anyhow::Result<GitInitOutcome> {
    std::fs::create_dir_all(dir)?;

    if dir.join(".git").exists() {
        return Ok(GitInitOutcome::AlreadyInitialised);
    }

    let init = run_git(dir, &["init"], cancel.clone()).await?;
    if !init.status.success() {
        let stderr = String::from_utf8_lossy(&init.stderr);
        anyhow::bail!("git init failed: {}", stderr);
    }

    let gitignore = dir.join(".gitignore");
    if !gitignore.exists() {
        std::fs::write(&gitignore, ".koi-worktrees/\n")?;
    }
    // These two calls are best-effort: even if the user has no git
    // identity configured the pool can still proceed; the service
    // layer only reports the initial `git init` success.
    let _ = run_git(dir, &["add", ".gitignore"], cancel.clone()).await;
    let _ = run_git(
        dir,
        &["commit", "-m", "Initial commit", "--allow-empty"],
        cancel,
    )
    .await;
    Ok(GitInitOutcome::Initialised)
}

/// Per-branch merge result for [`merge_koi_branches`].
#[derive(Debug, Clone)]
pub struct MergeBranchResult {
    pub branch: String,
    pub outcome: MergeOutcome,
}

#[derive(Debug, Clone)]
pub enum MergeOutcome {
    Merged,
    Conflict { message: String },
    Error { message: String },
}

/// Branch name for a Koi todo worktree: `koi/<safe-name>-<short-id>`.
pub fn koi_branch_name(koi_name: &str, todo_id: &str) -> String {
    let short_id: String = todo_id.chars().take(8).collect();
    let safe_name: String = koi_name
        .chars()
        .map(|c| {
            if c.is_alphanumeric() || c == '-' || c == '_' {
                c
            } else {
                '_'
            }
        })
        .collect();
    format!("koi/{}-{}", safe_name, short_id)
}

/// Walk `koi/*` branches and merge into `main` (or `master`).
/// When `only_branch` is set, merge that branch only (incremental integration).
pub async fn merge_koi_branches(
    dir: &Path,
    cancel: Option<Arc<AtomicBool>>,
    only_branch: Option<&str>,
) -> anyhow::Result<Vec<MergeBranchResult>> {
    let mut branches = list_koi_branches(dir, cancel.clone()).await?;
    if let Some(want) = only_branch.map(str::trim).filter(|s| !s.is_empty()) {
        branches.retain(|b| b == want);
        if branches.is_empty() {
            anyhow::bail!("Branch '{}' not found among koi/* branches", want);
        }
    }
    if branches.is_empty() {
        return Ok(Vec::new());
    }

    // D3.2: never merge on an unknown branch. If both main and master
    // checkouts fail (dirty tree / neither exists), abort instead of
    // silently merging into whatever HEAD happens to be — that produced
    // false-positive `Merged` outcomes.
    let checkout_main = run_git(dir, &["checkout", "main"], cancel.clone()).await;
    let cancelled = cancel
        .as_ref()
        .map(|f| f.load(Ordering::Relaxed))
        .unwrap_or(false);
    if cancelled {
        anyhow::bail!("Operation cancelled by user");
    }
    if checkout_main.is_err() {
        let checkout_master = run_git(dir, &["checkout", "master"], cancel.clone()).await;
        if checkout_master.is_err() {
            anyhow::bail!(
                "Cannot checkout main or master before merging (dirty working tree or missing base branch); aborting to avoid merging into an unknown branch"
            );
        }
    }

    let mut results = Vec::new();
    for branch in branches {
        if cancel
            .as_ref()
            .map(|f| f.load(Ordering::Relaxed))
            .unwrap_or(false)
        {
            anyhow::bail!("Operation cancelled by user");
        }
        let merge_msg = format!("Merge {}", branch);
        let merge = run_git(
            dir,
            &["merge", "--no-ff", &branch, "-m", &merge_msg],
            cancel.clone(),
        )
        .await;
        let outcome = match merge {
            Ok(o) if o.status.success() => MergeOutcome::Merged,
            Ok(o) => {
                let _ = run_git(dir, &["merge", "--abort"], cancel.clone()).await;
                MergeOutcome::Conflict {
                    message: String::from_utf8_lossy(&o.stderr).trim().to_string(),
                }
            }
            Err(e) => {
                if e.to_string().contains("Operation cancelled by user") {
                    anyhow::bail!("Operation cancelled by user");
                }
                MergeOutcome::Error {
                    message: e.to_string(),
                }
            }
        };
        results.push(MergeBranchResult { branch, outcome });
    }
    Ok(results)
}

/// Directory (next to the project) that holds todo worktrees unless the host
/// supplies its own root.
pub const DEFAULT_WORKTREE_DIR: &str = ".koi-worktrees";

/// How long a todo's worktree lives.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub enum WorktreeLifetime {
    /// Created at the start of every turn and removed at its end (the original behaviour).
    #[default]
    PerTurn,
    /// Kept across turns until the host releases it (merge, discard). Pending changes are
    /// committed at the end of each turn so the branch always shows the work.
    PerTodo,
}

/// Host-chosen worktree behaviour. Attached to a [`super::store::PoolStore`] so it reaches
/// every coordinator entry point without changing their signatures. The default is exactly
/// the behaviour before these options existed.
#[derive(Debug, Clone)]
pub struct WorktreeOptions {
    pub lifetime: WorktreeLifetime,
    /// Where worktrees are created; `None` keeps [`default_worktree_root`].
    pub root: Option<std::path::PathBuf>,
    /// When a worktree cannot be created, run in the project directory anyway (`true`, the
    /// original behaviour) or block the todo with the reason (`false`).
    pub allow_fallback: bool,
    /// Refuse to start a turn when the project has moved this many commits past the commit the
    /// todo's branch was created from. Below the threshold the member is told what changed.
    /// `None` (default) disables the check.
    pub stale_base_threshold: Option<u32>,
}

impl Default for WorktreeOptions {
    fn default() -> Self {
        Self {
            lifetime: WorktreeLifetime::PerTurn,
            root: None,
            allow_fallback: true,
            stale_base_threshold: None,
        }
    }
}

impl WorktreeOptions {
    /// `root` made absolute for one project: a relative root is joined to `project_dir`
    /// (so one process-wide setting like `.agentz/worktrees` works for every project).
    pub fn resolved_root(&self, project_dir: &Path) -> Option<std::path::PathBuf> {
        self.root.as_ref().map(|r| {
            if r.is_absolute() {
                r.clone()
            } else {
                project_dir.join(r)
            }
        })
    }
}

static DEFAULT_OPTIONS: std::sync::RwLock<Option<WorktreeOptions>> = std::sync::RwLock::new(None);

/// Process-wide options adopted by every [`super::store::PoolStore`] created afterwards.
/// Hosts that build stores in several places (tool registration, patrol, services) call this
/// once at start-up instead of threading options through each constructor.
pub fn set_default_worktree_options(options: WorktreeOptions) {
    if let Ok(mut w) = DEFAULT_OPTIONS.write() {
        *w = Some(options);
    }
}

/// The options set by [`set_default_worktree_options`], or the built-in defaults.
pub fn default_worktree_options() -> WorktreeOptions {
    DEFAULT_OPTIONS
        .read()
        .ok()
        .and_then(|w| w.clone())
        .unwrap_or_default()
}
/// How far the project's checked-out branch has moved past `base_sha`: the number of new commits
/// and the subjects of the newest few. `None` when git cannot tell (unknown commit, no repo).
pub fn commits_behind(project_dir: &Path, base_sha: &str) -> Option<(u32, Vec<String>)> {
    let range = format!("{base_sha}..HEAD");
    let count = git_text(project_dir, &["rev-list", "--count", &range]).ok()?;
    let count: u32 = count.trim().parse().ok()?;
    let subjects = if count == 0 {
        Vec::new()
    } else {
        git_text(project_dir, &["log", "--format=%s", "-n", "5", &range])
            .map(|s| s.lines().map(str::to_string).collect())
            .unwrap_or_default()
    };
    Some((count, subjects))
}

/// Why a todo worktree could not be provided.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum WorktreeError {
    /// The project directory is not a git repository; isolation does not apply.
    NotARepo,
    /// The repository has no commit yet, so there is nothing to branch from. Isolation does not
    /// apply until the first commit.
    NoCommits,
    /// git refused. The message is git's own explanation.
    Failed(String),
}

impl std::fmt::Display for WorktreeError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            WorktreeError::NotARepo => write!(f, "project directory is not a git repository"),
            WorktreeError::NoCommits => write!(f, "the repository has no commits yet"),
            WorktreeError::Failed(m) => write!(f, "{m}"),
        }
    }
}

impl std::error::Error for WorktreeError {}

/// A worktree provided for one todo.
#[derive(Debug, Clone)]
pub struct WorktreeLease {
    pub path: std::path::PathBuf,
    pub branch: String,
    /// Commit the branch was created from. `None` when the worktree already existed.
    pub base_sha: Option<String>,
    /// `true` when an existing worktree or branch was reused.
    pub reused: bool,
}

fn safe_member_name(koi_name: &str) -> String {
    koi_name
        .chars()
        .map(|c| {
            if c.is_alphanumeric() || c == '-' || c == '_' {
                c
            } else {
                '_'
            }
        })
        .collect()
}

/// Directory name used for a todo worktree: `<safe-name>-<short-id>`.
pub fn worktree_dir_name(koi_name: &str, todo_id: &str) -> String {
    let short_id: String = todo_id.chars().take(8).collect();
    format!("{}-{}", safe_member_name(koi_name), short_id)
}

/// Default location of a project's worktree root.
pub fn default_worktree_root(project_dir: &Path) -> std::path::PathBuf {
    project_dir
        .parent()
        .unwrap_or(project_dir)
        .join(DEFAULT_WORKTREE_DIR)
}

pub(super) fn git_text(dir: &Path, args: &[&str]) -> Result<String, String> {
    let out = std_git_command()
        .args(args)
        .current_dir(dir)
        .output()
        .map_err(|e| format!("git {}: {e}", args.first().copied().unwrap_or("")))?;
    if out.status.success() {
        Ok(String::from_utf8_lossy(&out.stdout).trim().to_string())
    } else {
        let err = String::from_utf8_lossy(&out.stderr).trim().to_string();
        let msg = if err.is_empty() {
            String::from_utf8_lossy(&out.stdout).trim().to_string()
        } else {
            err
        };
        Err(msg)
    }
}

fn norm_path(p: &str) -> String {
    let mut s = p.trim().replace('\\', "/");
    if let Some(rest) = s.strip_prefix("//?/") {
        s = rest.to_string();
    }
    while s.len() > 1 && s.ends_with('/') {
        s.pop();
    }
    if cfg!(windows) {
        s = s.to_lowercase();
    }
    s
}

/// `(path, branch)` of every worktree registered with the repository.
pub(super) fn registered_worktrees(repo: &Path) -> Vec<(String, Option<String>)> {
    let Ok(text) = git_text(repo, &["worktree", "list", "--porcelain"]) else {
        return Vec::new();
    };
    let mut out: Vec<(String, Option<String>)> = Vec::new();
    for line in text.lines() {
        if let Some(p) = line.strip_prefix("worktree ") {
            out.push((p.trim().to_string(), None));
        } else if let Some(b) = line.strip_prefix("branch ") {
            if let Some(last) = out.last_mut() {
                last.1 = Some(b.trim().trim_start_matches("refs/heads/").to_string());
            }
        }
    }
    out
}

/// Provide an isolated worktree for `todo_id`.
///
/// * A worktree that is already registered for the todo's branch is reused as is,
///   wherever it lives (a retry or a review "changes requested" is a second turn
///   on the same todo, and its earlier work must still be there).
/// * An existing branch without a worktree is checked out into a new one.
/// * Otherwise a new branch is created from `base_ref` (default: the project's HEAD).
///
/// `root` overrides [`default_worktree_root`].
pub fn ensure_todo_worktree(
    project_dir: &Path,
    koi_name: &str,
    todo_id: &str,
    root: Option<&Path>,
    base_ref: Option<&str>,
) -> Result<WorktreeLease, WorktreeError> {
    if !project_dir.join(".git").exists() {
        return Err(WorktreeError::NotARepo);
    }
    if base_ref.is_none() && git_text(project_dir, &["rev-parse", "--verify", "--quiet", "HEAD"]).is_err() {
        return Err(WorktreeError::NoCommits);
    }
    let branch = koi_branch_name(koi_name, todo_id);
    let root_dir = root
        .map(Path::to_path_buf)
        .unwrap_or_else(|| default_worktree_root(project_dir));
    let wt_dir = root_dir.join(worktree_dir_name(koi_name, todo_id));

    // Forget registrations whose directory was deleted by hand.
    let _ = git_text(project_dir, &["worktree", "prune"]);

    let registered = registered_worktrees(project_dir);
    if let Some((path, _)) = registered
        .iter()
        .find(|(_, b)| b.as_deref() == Some(branch.as_str()))
    {
        let p = std::path::PathBuf::from(path);
        if p.exists() {
            return Ok(WorktreeLease {
                path: p,
                branch,
                base_sha: None,
                reused: true,
            });
        }
    }
    let wanted = norm_path(&wt_dir.to_string_lossy());
    if registered.iter().any(|(p, _)| norm_path(p) == wanted) && wt_dir.exists() {
        return Ok(WorktreeLease {
            path: wt_dir,
            branch,
            base_sha: None,
            reused: true,
        });
    }
    if wt_dir.exists() && wt_dir.read_dir().map(|mut d| d.next().is_some()).unwrap_or(true) {
        return Err(WorktreeError::Failed(format!(
            "{} exists but is not a worktree of this repository",
            wt_dir.display()
        )));
    }
    if let Err(e) = std::fs::create_dir_all(&root_dir) {
        return Err(WorktreeError::Failed(format!(
            "cannot create {}: {e}",
            root_dir.display()
        )));
    }

    let base = base_ref.map(str::trim).filter(|s| !s.is_empty());
    let branch_ref = format!("refs/heads/{branch}");
    let branch_exists = git_text(
        project_dir,
        &["rev-parse", "--verify", "--quiet", &branch_ref],
    )
    .is_ok();
    let wt_str = wt_dir.to_string_lossy().to_string();

    let (args, base_sha): (Vec<&str>, Option<String>) = if branch_exists {
        (vec!["worktree", "add", &wt_str, &branch], None)
    } else {
        let sha = git_text(
            project_dir,
            &["rev-parse", "--verify", &format!("{}^{{commit}}", base.unwrap_or("HEAD"))],
        )
        .map_err(|e| {
            WorktreeError::Failed(format!(
                "base '{}' cannot be resolved: {e}",
                base.unwrap_or("HEAD")
            ))
        })?;
        let mut a = vec!["worktree", "add", wt_str.as_str(), "-b", branch.as_str()];
        if let Some(b) = base {
            a.push(b);
        }
        (a, Some(sha))
    };
    match git_text(project_dir, &args) {
        Ok(_) => {
            tracing::info!(target: "pool::git", "worktree ready at {} (branch {branch})", wt_dir.display());
            Ok(WorktreeLease {
                path: wt_dir,
                branch,
                base_sha,
                reused: branch_exists,
            })
        }
        Err(e) => Err(WorktreeError::Failed(e)),
    }
}

/// Create a short-lived git worktree for a Koi to work inside. The
/// worktree lives under `<project_dir>/../.koi-worktrees/<safe-name>-<short-id>`
/// and is placed on the `koi/<safe-name>-<short-id>` branch (reused when it exists).
///
/// Returns `None` when `project_dir` is not a git repository or when git
/// refuses. Prefer [`ensure_todo_worktree`], which says why.
pub fn setup_worktree(
    project_dir: &Path,
    koi_name: &str,
    todo_id: &str,
) -> Option<std::path::PathBuf> {
    match ensure_todo_worktree(project_dir, koi_name, todo_id, None, None) {
        Ok(lease) => Some(lease.path),
        Err(WorktreeError::NotARepo | WorktreeError::NoCommits) => None,
        Err(e) => {
            tracing::warn!(target: "pool::git", "failed to create worktree: {e}");
            None
        }
    }
}

/// The repository a linked worktree belongs to.
fn main_repo_of(worktree_path: &Path) -> Option<std::path::PathBuf> {
    let out = git_text(worktree_path, &["rev-parse", "--git-common-dir"]).ok()?;
    let mut p = std::path::PathBuf::from(out);
    if p.is_relative() {
        p = worktree_path.join(p);
    }
    let p = p.canonicalize().unwrap_or(p);
    if p.file_name().map(|n| n == ".git").unwrap_or(false) {
        p.parent().map(Path::to_path_buf)
    } else {
        Some(p)
    }
}

/// Stage and commit everything in the worktree. A no-op when nothing changed.
pub fn commit_worktree(worktree_path: &Path, message: &str) {
    if !worktree_path.exists() {
        return;
    }
    let _ = git_text(worktree_path, &["add", "-A"]);
    let _ = std_git_command()
        .args(["commit", "-m", message])
        .current_dir(worktree_path)
        .output();
}

/// Remove a todo worktree without touching its branch. Runs git from the owning
/// repository: the worktree's parent directory is usually not a repository, which
/// made the old removal fail every time.
pub fn remove_todo_worktree(worktree_path: &Path) -> Result<(), String> {
    if !worktree_path.exists() {
        return Ok(());
    }
    let repo = main_repo_of(worktree_path)
        .or_else(|| worktree_path.parent().map(Path::to_path_buf))
        .unwrap_or_else(|| worktree_path.to_path_buf());
    git_text(
        &repo,
        &["worktree", "remove", &worktree_path.to_string_lossy(), "--force"],
    )
    .map(|_| ())
}

/// Delete a todo branch. `force` also drops unmerged commits.
pub fn delete_todo_branch(project_dir: &Path, branch: &str, force: bool) -> Result<(), String> {
    git_text(
        project_dir,
        &["branch", if force { "-D" } else { "-d" }, branch],
    )
    .map(|_| ())
}

/// Commit any pending changes inside the worktree and then remove it.
/// Always a best-effort operation — failures are logged at `warn!`
/// because losing a worktree is recoverable from the user's side.
pub fn cleanup_worktree(worktree_path: &Path, koi_name: &str, task: &str) {
    if !worktree_path.exists() {
        return;
    }

    // A linked worktree carries a `.git` *file* pointing back at the owning
    // repository. Anything else — a main working tree (`.git` is a
    // directory) or a plain non-repo fallback dir — must never be
    // auto-committed or removed here: the coordinator falls back to the
    // pool's project directory when worktree setup fails, and treating that
    // as a worktree would commit the user's uncommitted changes and try to
    // `worktree remove` the main repository.
    let git_link = worktree_path.join(".git");
    if !git_link.is_file() {
        tracing::warn!(
            target: "pool::git",
            path = %worktree_path.display(),
            "cleanup_worktree skipped: not a linked worktree (.git {})",
            if git_link.is_dir() {
                "is a directory (main working tree)"
            } else {
                "does not exist (not a git repository)"
            }
        );
        return;
    }

    let task_preview: String = if task.chars().count() > 72 {
        task.chars().take(72).collect()
    } else {
        task.to_string()
    };
    let commit_msg = format!("koi/{}: {}", koi_name, task_preview);

    let mut add = std_git_command();
    let _ = add.args(["add", "-A"]).current_dir(worktree_path).output();
    let mut commit = std_git_command();
    let _ = commit
        .args(["commit", "-m", &commit_msg, "--allow-empty"])
        .current_dir(worktree_path)
        .output();

    match remove_todo_worktree(worktree_path) {
        Ok(()) => {
            tracing::info!(target: "pool::git", "worktree removed: {}", worktree_path.display());
        }
        Err(e) => {
            tracing::warn!(
                target: "pool::git",
                "failed to remove worktree {}: {e}",
                worktree_path.display()
            );
        }
    }
}

/// Merge one `koi/*` branch without ever switching the user's checkout.
///
/// * `base_branch = None`: merge into the branch the project directory has checked out.
///   Refused on a detached HEAD.
/// * `base_branch = Some(b)`: when `b` is the checked-out branch this is the same as above;
///   otherwise the merge runs in a temporary worktree of `b` under `root`
///   (default [`default_worktree_root`]) and the user's checkout is left alone.
///
/// On conflict the merge is aborted and nothing changes.
pub async fn merge_koi_branch_into(
    dir: &Path,
    branch: &str,
    base_branch: Option<&str>,
    root: Option<&Path>,
    cancel: Option<Arc<AtomicBool>>,
) -> anyhow::Result<MergeBranchResult> {
    let branch = branch.trim().to_string();
    let result = |outcome| MergeBranchResult {
        branch: branch.clone(),
        outcome,
    };

    let branch_ref = format!("refs/heads/{branch}");
    let exists = run_git(dir, &["rev-parse", "--verify", "--quiet", &branch_ref], cancel.clone())
        .await?
        .status
        .success();
    if !exists {
        anyhow::bail!("Branch '{}' not found", branch);
    }

    let head = run_git(dir, &["symbolic-ref", "--short", "-q", "HEAD"], cancel.clone()).await?;
    let current = String::from_utf8_lossy(&head.stdout).trim().to_string();
    let target = base_branch
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_string)
        .unwrap_or_else(|| current.clone());
    if target.is_empty() {
        return Ok(result(MergeOutcome::Error {
            message: "the project is on a detached HEAD; check out a branch first".into(),
        }));
    }

    let msg = format!("Merge {branch}");
    let merge_in = |work: std::path::PathBuf, cancel: Option<Arc<AtomicBool>>| {
        let branch = branch.clone();
        let msg = msg.clone();
        async move {
            let out = run_git(&work, &["merge", "--no-ff", &branch, "-m", &msg], cancel.clone()).await;
            match out {
                Ok(o) if o.status.success() => MergeOutcome::Merged,
                Ok(o) => {
                    let _ = run_git(&work, &["merge", "--abort"], cancel).await;
                    let mut message = String::from_utf8_lossy(&o.stderr).trim().to_string();
                    if message.is_empty() {
                        message = String::from_utf8_lossy(&o.stdout).trim().to_string();
                    }
                    MergeOutcome::Conflict { message }
                }
                Err(e) => MergeOutcome::Error {
                    message: e.to_string(),
                },
            }
        }
    };

    if target == current {
        return Ok(result(merge_in(dir.to_path_buf(), cancel).await));
    }

    let root_dir = root
        .map(Path::to_path_buf)
        .unwrap_or_else(|| default_worktree_root(dir));
    let integ = root_dir.join(format!(".integration-{}", safe_member_name(&target)));
    let _ = run_git(dir, &["worktree", "prune"], cancel.clone()).await;
    if let Err(e) = std::fs::create_dir_all(&root_dir) {
        return Ok(result(MergeOutcome::Error {
            message: format!("cannot create {}: {e}", root_dir.display()),
        }));
    }
    let add = run_git(
        dir,
        &["worktree", "add", &integ.to_string_lossy(), &target],
        cancel.clone(),
    )
    .await?;
    if !add.status.success() {
        return Ok(result(MergeOutcome::Error {
            message: format!(
                "cannot open branch '{target}' for merging: {}",
                String::from_utf8_lossy(&add.stderr).trim()
            ),
        }));
    }
    let outcome = merge_in(integ.clone(), cancel.clone()).await;
    let _ = run_git(
        dir,
        &["worktree", "remove", &integ.to_string_lossy(), "--force"],
        cancel,
    )
    .await;
    Ok(result(outcome))
}

async fn list_koi_branches(
    dir: &Path,
    cancel: Option<Arc<AtomicBool>>,
) -> anyhow::Result<Vec<String>> {
    let out = run_git(dir, &["branch", "--list", "koi/*"], cancel).await?;
    if !out.status.success() {
        anyhow::bail!(
            "Failed to list git branches: {}",
            String::from_utf8_lossy(&out.stderr).trim()
        );
    }
    Ok(String::from_utf8_lossy(&out.stdout)
        .lines()
        .map(normalize_branch_list_line)
        .filter(|l| !l.is_empty())
        .collect())
}

fn normalize_branch_list_line(line: &str) -> String {
    line.trim()
        .trim_start_matches("* ")
        .trim_start_matches("+ ")
        .to_string()
}

#[cfg(test)]
mod tests {
    use super::{
        cleanup_worktree, ensure_todo_worktree, merge_koi_branch_into, normalize_branch_list_line,
        setup_worktree, MergeOutcome, WorktreeError,
    };
    use std::path::{Path, PathBuf};
    use std::process::Command;

    fn run(dir: &Path, args: &[&str]) -> std::process::Output {
        Command::new("git")
            .args(args)
            .current_dir(dir)
            .output()
            .expect("spawn git")
    }

    fn scratch_dir(tag: &str) -> PathBuf {
        let nanos = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let dir =
            std::env::temp_dir().join(format!("piscis-wt-{tag}-{}-{nanos}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        dir
    }

    fn git_init_commit(dir: &Path) {
        assert!(run(dir, &["init"]).status.success(), "git init");
        assert!(run(dir, &["config", "user.email", "test@piscis.local"])
            .status
            .success());
        assert!(run(dir, &["config", "user.name", "piscis-test"])
            .status
            .success());
        std::fs::write(dir.join("tracked.txt"), "v1").unwrap();
        assert!(run(dir, &["add", "-A"]).status.success());
        assert!(run(dir, &["commit", "-m", "init"]).status.success());
    }

    fn head_count(dir: &Path) -> String {
        String::from_utf8(run(dir, &["rev-list", "--count", "HEAD"]).stdout)
            .unwrap()
            .trim()
            .to_string()
    }

    #[test]
    fn normalizes_current_and_linked_worktree_branch_markers() {
        assert_eq!(
            normalize_branch_list_line("+ koi/Coder-12345678"),
            "koi/Coder-12345678"
        );
        assert_eq!(
            normalize_branch_list_line("* koi/Reviewer-12345678"),
            "koi/Reviewer-12345678"
        );
        assert_eq!(
            normalize_branch_list_line("  koi/Architect-12345678"),
            "koi/Architect-12345678"
        );
    }

    fn git_available() -> bool {
        std::process::Command::new("git")
            .arg("--version")
            .output()
            .map(|o| o.status.success())
            .unwrap_or(false)
    }

    fn git(dir: &std::path::Path, args: &[&str]) {
        let out = std::process::Command::new("git")
            .args(["-c", "user.name=t", "-c", "user.email=t@t"])
            .args(args)
            .current_dir(dir)
            .output()
            .expect("git runs");
        assert!(
            out.status.success(),
            "git {args:?}: {}",
            String::from_utf8_lossy(&out.stderr)
        );
    }

    /// A repo at `<tmp>/proj` with one commit; worktrees land in `<tmp>/.koi-worktrees`.
    fn temp_repo() -> (tempfile::TempDir, std::path::PathBuf) {
        let tmp = tempfile::tempdir().unwrap();
        let proj = tmp.path().join("proj");
        std::fs::create_dir_all(&proj).unwrap();
        git(&proj, &["init", "-q"]);
        git(&proj, &["config", "user.name", "t"]);
        git(&proj, &["config", "user.email", "t@t"]);
        std::fs::write(proj.join("a.txt"), "one\n").unwrap();
        git(&proj, &["add", "."]);
        git(&proj, &["commit", "-q", "-m", "init"]);
        (tmp, proj)
    }

    /// Finding 1: a second turn for the same todo (retry or review "changes requested")
    /// asks for the same branch again. Before the fix `git worktree add -b` refused it and
    /// `setup_worktree` returned `None`, so the coordinator silently ran in the project dir.
    #[test]
    fn second_setup_for_same_todo_reuses_the_branch() {
        if !git_available() {
            return;
        }
        let (_tmp, proj) = temp_repo();
        let first = setup_worktree(&proj, "Coder", "abcdef1234").expect("first worktree");
        std::fs::write(first.join("b.txt"), "work\n").unwrap();
        cleanup_worktree(&first, "Coder", "task");
        assert!(!first.exists(), "turn-end cleanup removes the directory");

        let second = setup_worktree(&proj, "Coder", "abcdef1234");
        let second = second.expect("second turn must get an isolated worktree again");
        assert!(second.join("b.txt").exists(), "earlier commits are on the reused branch");
        cleanup_worktree(&second, "Coder", "task");
    }

    /// Finding 1b: removal ran git from the worktree root, which is not a repository, so
    /// every removal failed and the directory stayed behind.
    #[test]
    fn cleanup_removes_the_worktree_directory() {
        if !git_available() {
            return;
        }
        let (_tmp, proj) = temp_repo();
        let wt = setup_worktree(&proj, "Coder", "11112222").unwrap();
        cleanup_worktree(&wt, "Coder", "task");
        assert!(!wt.exists());
        let list = super::git_text(&proj, &["worktree", "list"]).unwrap();
        assert_eq!(list.lines().count(), 1, "only the main worktree remains: {list}");
    }

    #[test]
    fn registered_worktree_is_reused_with_uncommitted_files() {
        if !git_available() {
            return;
        }
        let (_tmp, proj) = temp_repo();
        let a = ensure_todo_worktree(&proj, "Coder", "33334444", None, None).unwrap();
        assert!(!a.reused && a.base_sha.is_some());
        std::fs::write(a.path.join("wip.txt"), "x").unwrap();
        let b = ensure_todo_worktree(&proj, "Coder", "33334444", None, None).unwrap();
        assert!(b.reused && b.path == a.path);
        assert!(b.path.join("wip.txt").exists());
    }

    #[test]
    fn custom_root_and_base_ref_are_honoured() {
        if !git_available() {
            return;
        }
        let (tmp, proj) = temp_repo();
        git(&proj, &["branch", "release"]);
        std::fs::write(proj.join("a.txt"), "two\n").unwrap();
        git(&proj, &["commit", "-qam", "second"]);
        let root = tmp.path().join("custom");
        let lease = ensure_todo_worktree(&proj, "Coder", "55556666", Some(&root), Some("release")).unwrap();
        assert!(lease.path.starts_with(&root));
        assert_eq!(std::fs::read_to_string(lease.path.join("a.txt")).unwrap().trim(), "one");
        let release = super::git_text(&proj, &["rev-parse", "release"]).unwrap();
        assert_eq!(lease.base_sha.as_deref(), Some(release.as_str()));
        let bad = ensure_todo_worktree(&proj, "Coder", "77778888", Some(&root), Some("no-such-ref"));
        assert!(matches!(bad, Err(WorktreeError::Failed(_))));
    }

    #[test]
    fn relative_root_is_resolved_against_the_project() {
        let opts = super::WorktreeOptions {
            root: Some(std::path::PathBuf::from(".agentz/worktrees")),
            ..Default::default()
        };
        let proj = std::path::Path::new("/p/proj");
        assert_eq!(opts.resolved_root(proj), Some(proj.join(".agentz/worktrees")));
        assert_eq!(super::WorktreeOptions::default().resolved_root(proj), None);
    }

    #[test]
    fn commits_behind_counts_and_names_new_commits() {
        if !git_available() {
            return;
        }
        let (_tmp, proj) = temp_repo();
        let base = super::git_text(&proj, &["rev-parse", "HEAD"]).unwrap();
        assert_eq!(super::commits_behind(&proj, &base), Some((0, Vec::new())));
        std::fs::write(proj.join("a.txt"), "two\n").unwrap();
        git(&proj, &["commit", "-qam", "second change"]);
        std::fs::write(proj.join("a.txt"), "three\n").unwrap();
        git(&proj, &["commit", "-qam", "third change"]);
        let (n, subjects) = super::commits_behind(&proj, &base).unwrap();
        assert_eq!(n, 2);
        assert_eq!(subjects, vec!["third change".to_string(), "second change".to_string()]);
        assert!(super::commits_behind(&proj, "deadbeef").is_none());
    }

    #[test]
    fn repo_without_commits_is_not_applicable() {
        if !git_available() {
            return;
        }
        let tmp = tempfile::tempdir().unwrap();
        git(tmp.path(), &["init", "-q"]);
        assert_eq!(
            ensure_todo_worktree(tmp.path(), "Coder", "12121212", None, None).unwrap_err(),
            WorktreeError::NoCommits
        );
    }

    #[test]
    fn non_repo_is_reported_as_such() {
        let tmp = tempfile::tempdir().unwrap();
        assert_eq!(
            ensure_todo_worktree(tmp.path(), "Coder", "99990000", None, None).unwrap_err(),
            WorktreeError::NotARepo
        );
    }

    fn commit_on_branch(proj: &std::path::Path, branch: &str, file: &str, body: &str) {
        let (_keep, _) = (0, 0);
        git(proj, &["checkout", "-q", "-b", branch]);
        std::fs::write(proj.join(file), body).unwrap();
        git(proj, &["add", "."]);
        git(proj, &["commit", "-q", "-m", branch]);
    }

    #[tokio::test]
    async fn merge_in_place_keeps_the_checked_out_branch() {
        if !git_available() {
            return;
        }
        let (_tmp, proj) = temp_repo();
        git(&proj, &["branch", "-M", "trunk"]);
        commit_on_branch(&proj, "koi/Coder-aaaaaaaa", "new.txt", "n");
        git(&proj, &["checkout", "-q", "trunk"]);
        let r = merge_koi_branch_into(&proj, "koi/Coder-aaaaaaaa", None, None, None)
            .await
            .unwrap();
        assert!(matches!(r.outcome, MergeOutcome::Merged), "{:?}", r.outcome);
        assert_eq!(super::git_text(&proj, &["symbolic-ref", "--short", "HEAD"]).unwrap(), "trunk");
        assert!(proj.join("new.txt").exists());
    }

    #[tokio::test]
    async fn merge_into_other_branch_leaves_the_user_checkout_alone() {
        if !git_available() {
            return;
        }
        let (_tmp, proj) = temp_repo();
        git(&proj, &["branch", "-M", "trunk"]);
        git(&proj, &["branch", "release"]);
        commit_on_branch(&proj, "koi/Coder-bbbbbbbb", "feat.txt", "f");
        git(&proj, &["checkout", "-q", "trunk"]);
        std::fs::write(proj.join("scratch.txt"), "mine").unwrap();
        let r = merge_koi_branch_into(&proj, "koi/Coder-bbbbbbbb", Some("release"), None, None)
            .await
            .unwrap();
        assert!(matches!(r.outcome, MergeOutcome::Merged), "{:?}", r.outcome);
        assert_eq!(super::git_text(&proj, &["symbolic-ref", "--short", "HEAD"]).unwrap(), "trunk");
        assert!(!proj.join("feat.txt").exists(), "user checkout untouched");
        assert!(proj.join("scratch.txt").exists());
        let shown = super::git_text(&proj, &["show", "release:feat.txt"]).unwrap();
        assert_eq!(shown, "f");
        assert_eq!(super::git_text(&proj, &["worktree", "list"]).unwrap().lines().count(), 1);
    }

    #[tokio::test]
    async fn conflicting_merge_is_aborted() {
        if !git_available() {
            return;
        }
        let (_tmp, proj) = temp_repo();
        git(&proj, &["branch", "-M", "trunk"]);
        commit_on_branch(&proj, "koi/Coder-cccccccc", "a.txt", "theirs\n");
        git(&proj, &["checkout", "-q", "trunk"]);
        std::fs::write(proj.join("a.txt"), "ours\n").unwrap();
        git(&proj, &["commit", "-qam", "ours"]);
        let r = merge_koi_branch_into(&proj, "koi/Coder-cccccccc", None, None, None)
            .await
            .unwrap();
        assert!(matches!(r.outcome, MergeOutcome::Conflict { .. }));
        assert_eq!(std::fs::read_to_string(proj.join("a.txt")).unwrap().trim(), "ours");
        assert!(super::git_text(&proj, &["status", "--porcelain"]).unwrap().is_empty());
    }

    /// Regression (engine root cause behind the test1 "three-branch" blockage):
    /// when worktree setup fails the coordinator falls back to the pool's
    /// project directory — cleanup must NEVER auto-commit the user's dirty
    /// main working tree or try to remove it.
    #[test]
    fn cleanup_worktree_never_touches_main_working_tree() {
        let main = scratch_dir("main-tree");
        git_init_commit(&main);
        std::fs::write(main.join("tracked.txt"), "user-uncommitted").unwrap();
        let commits_before = head_count(&main);

        cleanup_worktree(&main, "AI工程师", "some task");

        assert!(main.exists(), "main working tree must survive cleanup");
        assert_eq!(
            head_count(&main),
            commits_before,
            "cleanup must not auto-commit the main working tree"
        );
        assert_eq!(
            std::fs::read_to_string(main.join("tracked.txt")).unwrap(),
            "user-uncommitted",
            "cleanup must not touch uncommitted user changes"
        );
        let _ = std::fs::remove_dir_all(&main);
    }

    /// A plain non-repo fallback dir (the historical "no .git yet" case that
    /// produced `fatal: not a git repository` at the worktree-remove step)
    /// must be a silent no-op.
    #[test]
    fn cleanup_worktree_is_noop_on_non_repo_dir() {
        let dir = scratch_dir("non-repo");
        std::fs::write(dir.join("plain.txt"), "data").unwrap();

        cleanup_worktree(&dir, "AI工程师", "some task");

        assert!(dir.exists());
        assert_eq!(
            std::fs::read_to_string(dir.join("plain.txt")).unwrap(),
            "data"
        );
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// The happy path: a real linked worktree gets committed + removed while
    /// the owning repository and the koi branch stay intact.
    #[test]
    fn cleanup_worktree_removes_linked_worktree_only() {
        let base = scratch_dir("linked");
        let main = base.join("main-repo");
        std::fs::create_dir_all(&main).unwrap();
        git_init_commit(&main);
        let wt = base.join("wt");
        assert!(
            run(
                &main,
                &[
                    "worktree",
                    "add",
                    "-b",
                    "koi/test-branch",
                    wt.to_str().unwrap()
                ]
            )
            .status
            .success(),
            "git worktree add"
        );
        std::fs::write(wt.join("wt.txt"), "work").unwrap();

        cleanup_worktree(&wt, "AI工程师", "some task");

        assert!(!wt.exists(), "linked worktree must be removed");
        assert!(main.exists(), "main repo must survive");
        assert_eq!(head_count(&main), "1", "main history untouched");
        assert!(
            run(&main, &["rev-parse", "--verify", "koi/test-branch"])
                .status
                .success(),
            "the koi branch survives worktree removal"
        );
        let _ = std::fs::remove_dir_all(&base);
    }
}
