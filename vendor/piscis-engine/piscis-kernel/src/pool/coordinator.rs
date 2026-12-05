//! Kernel-owned coordinator for Koi turns.
//!
//! This module owns Koi todo execution, resume/replace flows, and
//! mention dispatch. It knows how to:
//!
//! 1. Claim a todo + post its `task_claimed` pool message.
//! 2. Set up a git worktree (best-effort) and resolve the final
//!    workspace path.
//! 3. Build a [`KoiTurnRequest`] from the todo + Koi definition + prompt
//!    template.
//! 4. Hand the request to a [`SubagentRuntime`] and await the outcome.
//! 5. Translate the outcome into pool messages, todo-status transitions
//!    (`done` / `blocked` / `needs_review`) and [`PoolEvent`]s.
//! 6. Cleanup the worktree.
//!
//! None of this logic talks to Tauri, Chromium, or any GUI — hosts inject
//! a concrete `SubagentRuntime` implementation (subprocess on desktop /
//! CLI; stub in tests) and the coordinator does the rest.
//!
//! # Entry points
//!
//! * [`execute_todo_turn`] — the happy path called by `assign_koi` and
//!   (indirectly) by `resume_blocked_todo` / `replace_blocked_todo`.
//! * [`handle_mention`] — fan-out triggered by delegated `@!` pool chat
//!   mentions. Plain `@` messages remain chat-only notifications.
//! * [`resume_blocked_todo`] — reactivate a `blocked` / `needs_review`
//!   todo.
//! * [`replace_blocked_todo`] — cancel the original and spawn a fresh
//!   todo for a different owner, then dispatch it immediately.

use std::path::PathBuf;
use std::sync::Arc;
use std::time::Duration;

use chrono::Utc;
use piscis_core::host::{
    KoiTurnExit, KoiTurnOutcome, KoiTurnRequest, PoolEvent, PoolEventSink, SubagentRuntime,
    TodoChangeAction,
};
use piscis_core::models::{KoiDefinition, KoiTodo, PoolMessage, PoolSession};
use serde_json::{json, Value};

use super::git;
pub use super::git::{WorktreeLifetime, WorktreeOptions};
use super::store::PoolStore;

/// Default per-task timeout when no Koi-, pool-, or settings-level
/// override applies. 10 minutes mirrors the desktop default. Callers
/// that want a different global default thread it through
/// [`CoordinatorConfig::default_task_timeout_secs`].
pub const DEFAULT_TASK_TIMEOUT_SECS: u32 = 600;

/// Embedded prompt template owned by the kernel so any host
/// (in-process or subprocess) produces the same system message.
///
/// Placeholders:
/// * `{task}`    — the brief the agent was assigned.
/// * `{name}`    — Koi display name (`KoiDefinition::name`).
/// * `{todo_id}` — short 8-char prefix so the agent can quote it back.
pub const KOI_EXECUTE_TODO_PROMPT: &str = include_str!("./koi_execute_todo.tmpl");

#[derive(Debug, Clone)]
struct MentionTarget {
    koi: KoiDefinition,
}

/// Knobs every host injects when building a coordinator call. Defaults
/// provide conservative desktop-quality behaviour, while hosts can
/// override them from user settings or CLI arguments.
#[derive(Debug, Clone)]
pub struct CoordinatorConfig {
    /// Absolute fallback timeout when neither the Koi, the pool, nor
    /// the per-todo override says otherwise.
    pub default_task_timeout_secs: u32,
    /// Whether to set up and tear down a git worktree per turn when
    /// the pool has a `project_dir`. CLI hosts that test prompts
    /// outside a git repo set this to `false`.
    pub use_worktrees: bool,
    /// Maximum automatic re-dispatches for a todo that failed with a
    /// transient error (timeout / connection / 5xx). `0` disables retries.
    pub max_auto_retries: u32,
}

impl Default for CoordinatorConfig {
    fn default() -> Self {
        Self {
            default_task_timeout_secs: DEFAULT_TASK_TIMEOUT_SECS,
            use_worktrees: true,
            max_auto_retries: 2,
        }
    }
}

/// Outcome surfaced by [`execute_todo_turn`] for `call_koi`,
/// `assign_koi`, and coordinator-facing status messages.
#[derive(Debug, Clone)]
pub struct KoiExecResult {
    pub success: bool,
    pub reply: String,
    pub result_message_id: Option<i64>,
    pub exit_kind: KoiTurnExit,
}

impl KoiExecResult {
    /// A no-op result returned when a duplicate / concurrent dispatch
    /// lost the atomic claim. Carries `success = false` but is not a real
    /// failure — callers that fire-and-forget can ignore it.
    pub fn skipped(reason: impl Into<String>) -> Self {
        Self {
            success: false,
            reply: reason.into(),
            result_message_id: None,
            exit_kind: KoiTurnExit::Cancelled,
        }
    }

    pub fn to_json(&self) -> Value {
        json!({
            "success": self.success,
            "reply": self.reply,
            "result_message_id": self.result_message_id,
            "exit_kind": match self.exit_kind {
                KoiTurnExit::Completed => "completed",
                KoiTurnExit::Cancelled => "cancelled",
                KoiTurnExit::TimedOut => "timed_out",
                KoiTurnExit::Crashed => "crashed",
            },
        })
    }
}

// ─── execute_todo_turn ────────────────────────────────────────────────

/// Input arguments for a single Koi turn. All identifiers are already
/// resolved by the caller (kernel services have `resolve_pool` etc.);
/// the coordinator trusts them.
#[derive(Debug, Clone)]
pub struct ExecuteTodoArgs {
    /// Short Koi identifier (will be looked up via
    /// [`resolve_koi_identifier`](crate::store::Database::resolve_koi_identifier)
    /// so both UUID and display name are accepted).
    pub koi_id: String,
    /// Todo the Koi is about to work on. If its `claimed_by` is `None`
    /// the coordinator claims it under `koi_id`; if it's already
    /// claimed by someone else the call is rejected.
    pub todo_id: String,
    /// When the turn was triggered by a `@mention`, the id of that
    /// mention message — used to link the result back in the pool chat.
    pub assign_msg_id: Option<i64>,
    /// Session id the parent wants propagated to the subagent;
    /// per-task isolation format: `format!("koi_task_{}_{}", koi_id, &todo_id[..8])`.
    pub session_id: String,
    /// Extra tool-profile hints forwarded verbatim to the subagent.
    pub extra_tool_profile: Vec<String>,
    /// Optional `extra_system_context` (continuity / memory snippets
    /// already assembled by the host).
    pub extra_system_context: Option<String>,
}

pub async fn execute_todo_turn(
    store: &PoolStore,
    sink: Arc<dyn PoolEventSink>,
    subagent: Arc<dyn SubagentRuntime>,
    cfg: &CoordinatorConfig,
    args: ExecuteTodoArgs,
) -> anyhow::Result<KoiExecResult> {
    let (koi, todo, pool_session) = resolve_turn_context(store, &args).await?;
    if let Some(pool) = &pool_session {
        ensure_pool_allows_runtime_work(pool, "run Koi work")?;
    }
    let todos = store.read(|db| db.list_koi_todos(None)).await?;
    if !piscis_core::integration::is_todo_dependency_satisfied(&todo, &todos) {
        anyhow::bail!(
            "Todo '{}' cannot start yet: depends_on {:?} is not satisfied (upstream must be done and merged when it produced a git branch).",
            &todo.id[..8.min(todo.id.len())],
            todo.depends_on
        );
    }
    let canonical_pool_id = pool_session.as_ref().map(|p| p.id.clone());

    // Atomic dispatch fence: claim the todo + mark the Koi busy inside a
    // single write closure. The single-writer DB lock makes "is this todo
    // free AND is this Koi idle → take both" indivisible, so concurrent
    // activators (heartbeat, auto-pickup, bootstrap patrol, assign_koi)
    // cannot double-dispatch the same todo, nor run two turns for one Koi.
    let claim_id = todo.id.clone();
    let claim_owner = koi.id.clone();
    let won_claim = store
        .write(move |db| {
            if db.koi_has_other_in_progress_todo(&claim_owner, &claim_id)? {
                return Ok(false);
            }
            let claimed = db.try_claim_koi_todo(&claim_id, &claim_owner)?;
            if claimed {
                db.update_koi_status(&claim_owner, "busy")?;
            }
            Ok(claimed)
        })
        .await?;

    if !won_claim {
        tracing::info!(
            target: "pool::coordinator",
            koi_id = %koi.id,
            todo_id = %todo.id,
            "skipping duplicate dispatch: todo already in_progress or Koi busy"
        );
        return Ok(KoiExecResult::skipped(
            "duplicate dispatch skipped: todo already in progress or Koi busy",
        ));
    }

    announce_claim(
        store,
        sink.as_ref(),
        &koi,
        &todo,
        canonical_pool_id.as_deref(),
        args.assign_msg_id,
    )
    .await?;

    let koi_id_for_restore = koi.id.clone();
    let result =
        execute_todo_turn_inner(store, sink, subagent, cfg, koi, todo, pool_session, args).await;

    // Restore the Koi to idle, but only when the board shows no remaining
    // `in_progress` work for it. Using the board as the source of truth
    // (instead of an unconditional `idle` write) prevents this turn from
    // clobbering a `busy` state owned by a concurrent run it cannot see —
    // e.g. a desktop `call_koi` invocation of the same Koi.
    {
        let _ = store
            .write(move |db| {
                if !db.koi_has_in_progress_todo(&koi_id_for_restore)? {
                    db.update_koi_status(&koi_id_for_restore, "idle")?;
                }
                Ok(())
            })
            .await;
    }

    result
}

async fn execute_todo_turn_inner(
    store: &PoolStore,
    sink: Arc<dyn PoolEventSink>,
    subagent: Arc<dyn SubagentRuntime>,
    cfg: &CoordinatorConfig,
    koi: KoiDefinition,
    todo: KoiTodo,
    pool_session: Option<PoolSession>,
    args: ExecuteTodoArgs,
) -> anyhow::Result<KoiExecResult> {
    let canonical_pool_id = pool_session.as_ref().map(|p| p.id.clone());

    let wt_opts = store.worktree_options();
    let mut lease: Option<git::WorktreeLease> = None;
    match maybe_setup_worktree(store, cfg, &wt_opts, canonical_pool_id.as_deref(), &koi, &todo)
        .await
    {
        TurnWorktree::Ready(l) => lease = Some(l),
        TurnWorktree::NotApplicable => {}
        TurnWorktree::Failed(reason) => {
            if !wt_opts.allow_fallback {
                let text = format!(
                    "Isolated workspace unavailable for \"{}\": {reason}. The todo is blocked; fix the repository and resume it.",
                    todo.title
                );
                block_for_isolation_failure(store, sink.as_ref(), &koi, &todo, canonical_pool_id.as_deref(), &text)
                    .await;
                return Ok(KoiExecResult {
                    success: false,
                    reply: text,
                    result_message_id: None,
                    exit_kind: KoiTurnExit::Crashed,
                });
            }
            tracing::warn!(target: "pool::coordinator", todo_id = %todo.id, "worktree unavailable, running in the project directory: {reason}");
            notify_isolation_fallback(store, sink.as_ref(), &koi, &todo, canonical_pool_id.as_deref(), &reason)
                .await;
        }
    }
    if let (Some(l), Some(hooks), Some(dir)) = (
        lease.as_ref().filter(|l| !l.reused),
        super::setup::worktree_hooks(),
        pool_session.as_ref().and_then(|p| p.project_dir.clone()).filter(|d| !d.trim().is_empty()),
    ) {
        let project = PathBuf::from(&dir);
        let setup = hooks.setup(&project);
        let (worktree, wt_project) = (l.path.clone(), project.clone());
        let report = tokio::task::spawn_blocking(move || super::setup::apply_worktree_setup(&wt_project, &worktree, &setup))
            .await
            .unwrap_or_default();
        for (name, why) in &report.skipped {
            tracing::warn!(target: "pool::coordinator", todo_id = %todo.id, "worktree setup skipped {name}: {why}");
        }
        let ctx = super::setup::WorktreeHookContext {
            project_dir: project,
            worktree: l.path.clone(),
            branch: l.branch.clone(),
            member: koi.name.clone(),
            todo_id: todo.id.clone(),
        };
        if let Err(reason) = hooks.after_create(&ctx).await {
            // A half-prepared worktree is worse than none: drop it (the branch stays) and block.
            let _ = git::remove_todo_worktree(&l.path);
            let text = format!(
                "Worktree setup failed for \"{}\": {reason}. The todo is blocked; fix the setup script and resume it.",
                todo.title
            );
            block_with_notice(store, sink.as_ref(), &koi, &todo, canonical_pool_id.as_deref(), &text, "worktree_setup_failed")
                .await;
            return Ok(KoiExecResult {
                success: false,
                reply: text,
                result_message_id: None,
                exit_kind: KoiTurnExit::Crashed,
            });
        }
    }
    let mut workspace = lease.as_ref().map(|l| l.path.clone());
    if let Some(l) = lease.as_ref() {
        let todo_id = todo.id.clone();
        let path = l.path.to_string_lossy().to_string();
        let base_sha = l.base_sha.clone();
        let _ = store
            .write(move |db| db.record_todo_worktree(&todo_id, &path, base_sha.as_deref()))
            .await;
    }
    // When worktrees are disabled or git worktree setup fails (e.g. no
    // `.git` yet), run inside the pool's project directory instead of
    // leaving workspace unset — the desktop runtime would otherwise fall
    // back to the global settings workspace_root.
    if workspace.is_none() {
        workspace = pool_session
            .as_ref()
            .and_then(|p| p.project_dir.as_ref())
            .filter(|d| !d.trim().is_empty())
            .map(PathBuf::from);
    }

    if workspace.is_some() {
        let branch = git::koi_branch_name(&koi.name, &todo.id);
        let todo_id = todo.id.clone();
        let _ = store
            .write(move |db| db.set_koi_todo_git_branch(&todo_id, &branch))
            .await;
    }

    let project_dir = pool_session.as_ref().and_then(|p| p.project_dir.as_deref());

    // Stale-base guard: how far the project moved since this todo's branch was created.
    let mut base_hint: Option<String> = None;
    let mut recorded_base: Option<String> = None;
    if let (Some(_), Some(dir)) = (lease.as_ref(), project_dir) {
        let todo_id = todo.id.clone();
        recorded_base = store
            .read(move |db| db.get_todo_worktree(&todo_id))
            .await
            .ok()
            .flatten()
            .and_then(|w| w.base_sha);
        if let Some((behind, subjects)) = recorded_base
            .as_deref()
            .and_then(|sha| git::commits_behind(std::path::Path::new(dir), sha))
        {
            if behind > 0 {
                if wt_opts.stale_base_threshold.is_some_and(|limit| limit > 0 && behind >= limit) {
                    let text = format!(
                        "\"{}\" started {behind} commits ago and the project has moved on ({}). \
                         The todo is blocked; discard it or merge the current branch into the member branch, then resume.",
                        todo.title,
                        subjects.join("; ")
                    );
                    if let (git::WorktreeLifetime::PerTurn, Some(l)) = (wt_opts.lifetime, lease.as_ref()) {
                        git::cleanup_worktree(&l.path, &koi.name, &todo.title);
                    }
                    block_with_notice(store, sink.as_ref(), &koi, &todo, canonical_pool_id.as_deref(), &text, "stale_base")
                        .await;
                    return Ok(KoiExecResult {
                        success: false,
                        reply: text,
                        result_message_id: None,
                        exit_kind: KoiTurnExit::Cancelled,
                    });
                }
                base_hint = Some(format!(
                    "[Project moved] The project has {behind} new commit(s) since your workspace was created. Newest: {}. \
                     Re-read files that may have changed before you edit them.",
                    subjects.join("; ")
                ));
            }
        }
    }

    // One ledger row per run. An attempt is also what `complete_todo` is checked against.
    let attempt_id = {
        let todo_id = todo.id.clone();
        let member = koi.id.clone();
        let session = args.session_id.clone();
        let branch = workspace
            .as_ref()
            .map(|_| git::koi_branch_name(&koi.name, &todo.id));
        let base = recorded_base.clone();
        store
            .write(move |db| {
                db.start_todo_attempt(&todo_id, &member, &session, branch.as_deref(), base.as_deref())
            })
            .await
            .ok()
    };

    let task = todo.title.clone();
    let mut prompt = render_execute_prompt(&koi, &todo, project_dir);
    if let Some(hint) = base_hint {
        prompt.push_str("\n\n");
        prompt.push_str(&hint);
    }
    if let Some(id) = attempt_id.as_deref() {
        prompt.push_str(&format!(
            "\n\n[Attempt] This run is attempt {id}. When you call pool_org complete_todo, pass attempt_id=\"{id}\" and, if you changed files, files_modified (a list of paths). A completion that names an older attempt is rejected."
        ));
    }
    let timeout_secs = cfg.default_task_timeout_secs.max(koi_timeout_for_todo(
        &koi,
        todo.task_timeout_secs,
        cfg.default_task_timeout_secs,
    ));

    let request = KoiTurnRequest {
        pool_id: canonical_pool_id.clone().unwrap_or_default(),
        koi_id: koi.id.clone(),
        session_id: args.session_id.clone(),
        todo_id: Some(todo.id.clone()),
        system_prompt: koi.system_prompt.clone(),
        user_prompt: prompt,
        workspace: workspace.as_ref().map(|p| p.to_string_lossy().into_owned()),
        task_timeout_secs: Some(timeout_secs),
        extra_tool_profile: args.extra_tool_profile.clone(),
        extra_system_context: args.extra_system_context.clone(),
    };

    let outcome = run_subagent_turn(subagent, request, timeout_secs).await?;

    let (success, raw_reply) = match outcome.exit_kind {
        KoiTurnExit::Completed => (true, outcome.response_text.clone()),
        KoiTurnExit::Cancelled => (
            false,
            outcome
                .error
                .clone()
                .unwrap_or_else(|| "Koi turn cancelled".into()),
        ),
        KoiTurnExit::TimedOut => (
            false,
            format!(
                "Koi '{}' timed out after {timeout_secs} seconds on task: {}",
                koi.name, task
            ),
        ),
        KoiTurnExit::Crashed => (
            false,
            outcome
                .error
                .clone()
                .unwrap_or_else(|| format!("Koi '{}' subagent crashed", koi.name)),
        ),
    };

    // D4.5: cleanup must run even when record_turn_outcome fails, otherwise a
    // stale worktree keeps holding the koi/* branch and blocks future checkout
    // / merge. Capture the result, always clean up, then propagate the error.
    let outcome_result = record_turn_outcome(
        store,
        sink.as_ref(),
        canonical_pool_id.as_deref(),
        &koi,
        &todo,
        args.assign_msg_id,
        success,
        &raw_reply,
        cfg.max_auto_retries,
    )
    .await;

    // Only a worktree this turn was given is ever committed or removed. When the turn
    // fell back to the project directory there is no lease, and committing "everything"
    // there would sweep the user's own uncommitted work into a commit.
    if let Some(l) = lease.as_ref() {
        match wt_opts.lifetime {
            git::WorktreeLifetime::PerTurn => git::cleanup_worktree(&l.path, &koi.name, &task),
            git::WorktreeLifetime::PerTodo => {
                let preview: String = task.chars().take(72).collect();
                git::commit_worktree(&l.path, &format!("koi/{}: {}", koi.name, preview));
            }
        }
    }

    if let Some(id) = attempt_id.as_deref() {
        finish_attempt(
            store,
            sink.as_ref(),
            &koi,
            &todo,
            canonical_pool_id.as_deref(),
            id,
            outcome.exit_kind,
            &raw_reply,
        )
        .await;
    }

    let result_msg_id = outcome_result?;

    Ok(KoiExecResult {
        success,
        reply: raw_reply,
        result_message_id: result_msg_id,
        exit_kind: outcome.exit_kind,
    })
}

async fn run_subagent_turn(
    subagent: Arc<dyn SubagentRuntime>,
    request: KoiTurnRequest,
    timeout_secs: u32,
) -> anyhow::Result<KoiTurnOutcome> {
    let handle = subagent.spawn_koi_turn(request).await?;
    let wait = subagent.clone();
    let h2 = handle.clone();

    let outcome = tokio::select! {
        res = wait.wait_koi_turn(&h2) => res?,
        _ = tokio::time::sleep(Duration::from_secs(timeout_secs as u64)) => {
            tracing::warn!(
                target: "pool::coordinator",
                koi_id = %h2.koi_id,
                pool_id = %h2.pool_id,
                "host-side timeout after {timeout_secs}s — cancelling subagent"
            );
            // Best-effort cancel; then synthesise a TimedOut outcome so
            // the caller doesn't have to await the cancel round-trip.
            let _ = subagent.cancel_koi_turn(&h2).await;
            KoiTurnOutcome {
                handle: h2.clone(),
                exit_kind: KoiTurnExit::TimedOut,
                response_text: String::new(),
                error: Some(format!("host timeout after {timeout_secs}s")),
                exit_code: None,
            }
        }
    };
    Ok(outcome)
}

async fn resolve_turn_context(
    store: &PoolStore,
    args: &ExecuteTodoArgs,
) -> anyhow::Result<(KoiDefinition, KoiTodo, Option<PoolSession>)> {
    let koi_lookup = args.koi_id.clone();
    let todo_lookup = args.todo_id.clone();

    let (koi_opt, todo_opt) = store
        .read(move |db| {
            let koi = db.resolve_koi_identifier(&koi_lookup)?;
            let todo = db.get_koi_todo(&todo_lookup)?;
            Ok::<_, anyhow::Error>((koi, todo))
        })
        .await?;
    let todo = todo_opt.ok_or_else(|| anyhow::anyhow!("Todo '{}' not found", args.todo_id))?;
    let koi = match koi_opt {
        Some(k) => k,
        None => {
            let fallback = todo.owner_id.clone();
            store
                .read(move |db| db.resolve_koi_identifier(&fallback))
                .await?
                .ok_or_else(|| anyhow::anyhow!("Koi '{}' not found", args.koi_id))?
        }
    };

    let pool_session = match todo.pool_session_id.as_deref() {
        Some(pid) => {
            let pid = pid.to_string();
            store
                .read(move |db| db.resolve_pool_session_identifier(&pid))
                .await?
        }
        None => None,
    };

    Ok((koi, todo, pool_session))
}

fn ensure_pool_allows_runtime_work(pool: &PoolSession, action: &str) -> anyhow::Result<()> {
    if pool.status == "active" {
        return Ok(());
    }
    anyhow::bail!(
        "Pool '{}' is {} and cannot {} until it is resumed",
        pool.name,
        pool.status,
        action
    )
}

/// Emit the post-claim side effects (UI `TodoChanged` snapshot + the
/// `task_claimed` pool message). The atomic claim itself already happened
/// in [`execute_todo_turn`]; this only broadcasts it.
async fn announce_claim(
    store: &PoolStore,
    sink: &dyn PoolEventSink,
    koi: &KoiDefinition,
    todo: &KoiTodo,
    pool_id: Option<&str>,
    assign_msg_id: Option<i64>,
) -> anyhow::Result<()> {
    // Re-read so the TodoChanged snapshot reflects the claimed_by /
    // claimed_at / status update.
    let todo_id = todo.id.clone();
    if let Some(refreshed) = store.read(move |db| db.get_koi_todo(&todo_id)).await? {
        sink.emit_pool(&PoolEvent::TodoChanged {
            pool_id: pool_id.map(String::from).unwrap_or_default(),
            action: TodoChangeAction::Claimed,
            todo: (&refreshed).into(),
        });
    }

    if let Some(psid) = pool_id {
        let content = format!("{} 接受了任务: {}", koi.name, todo.title);
        let psid_owned = psid.to_string();
        let koi_id = koi.id.clone();
        let todo_id = todo.id.clone();
        let msg = store
            .write(move |db| {
                db.insert_pool_message_ext(
                    &psid_owned,
                    &koi_id,
                    &content,
                    "task_claimed",
                    "{}",
                    Some(&todo_id),
                    assign_msg_id,
                    Some("task_claimed"),
                )
            })
            .await?;
        sink.emit_pool(&PoolEvent::MessageAppended {
            pool_id: psid.to_string(),
            message: (&msg).into(),
        });
    }
    Ok(())
}

/// What the worktree step produced for one turn.
enum TurnWorktree {
    /// Worktrees are off, the pool has no project directory, or it is not a git repository.
    NotApplicable,
    Ready(git::WorktreeLease),
    Failed(String),
}

async fn maybe_setup_worktree(
    store: &PoolStore,
    cfg: &CoordinatorConfig,
    opts: &git::WorktreeOptions,
    pool_id: Option<&str>,
    koi: &KoiDefinition,
    todo: &KoiTodo,
) -> TurnWorktree {
    if !cfg.use_worktrees {
        return TurnWorktree::NotApplicable;
    }
    let Some(psid) = pool_id.map(str::to_string) else {
        return TurnWorktree::NotApplicable;
    };
    let Some(project_dir) = store
        .read(move |db| db.get_pool_session(&psid))
        .await
        .ok()
        .flatten()
        .and_then(|s| s.project_dir)
    else {
        return TurnWorktree::NotApplicable;
    };
    let todo_id = todo.id.clone();
    let base_ref = store
        .read(move |db| db.get_todo_worktree(&todo_id))
        .await
        .ok()
        .flatten()
        .and_then(|w| w.base_ref);
    let dir = PathBuf::from(&project_dir);
    match git::ensure_todo_worktree(&dir, &koi.name, &todo.id, opts.resolved_root(&dir).as_deref(), base_ref.as_deref()) {
        Ok(lease) => TurnWorktree::Ready(lease),
        Err(git::WorktreeError::NotARepo | git::WorktreeError::NoCommits) => TurnWorktree::NotApplicable,
        Err(git::WorktreeError::Failed(m)) => TurnWorktree::Failed(m),
    }
}

async fn post_pool_notice(
    store: &PoolStore,
    sink: &dyn PoolEventSink,
    koi: &KoiDefinition,
    todo: &KoiTodo,
    pool_id: Option<&str>,
    text: String,
    event: &'static str,
) {
    let Some(psid) = pool_id.map(str::to_string) else {
        return;
    };
    let koi_id = koi.id.clone();
    let todo_id = todo.id.clone();
    let psid_for_event = psid.clone();
    if let Ok(msg) = store
        .write(move |db| {
            db.insert_pool_message_ext(&psid, &koi_id, &text, event, "{}", Some(&todo_id), None, Some(event))
        })
        .await
    {
        sink.emit_pool(&PoolEvent::MessageAppended {
            pool_id: psid_for_event,
            message: (&msg).into(),
        });
    }
}

async fn notify_isolation_fallback(
    store: &PoolStore,
    sink: &dyn PoolEventSink,
    koi: &KoiDefinition,
    todo: &KoiTodo,
    pool_id: Option<&str>,
    reason: &str,
) {
    let text = format!(
        "{} is working in the project directory for \"{}\" because an isolated worktree could not be created: {reason}",
        koi.name, todo.title
    );
    post_pool_notice(store, sink, koi, todo, pool_id, text, "worktree_fallback").await;
}

/// Infrastructure failures in a row after which a todo is blocked instead of retried again.
pub const CIRCUIT_BREAKER_FAILURES: u32 = 3;

/// Close the running attempt of a turn and trip the circuit breaker when the member keeps
/// failing for reasons that are not its own work (crash, timeout). A member that finishes and
/// reports failure is not counted: that is a result, not an outage.
#[allow(clippy::too_many_arguments)]
async fn finish_attempt(
    store: &PoolStore,
    sink: &dyn PoolEventSink,
    koi: &KoiDefinition,
    todo: &KoiTodo,
    pool_id: Option<&str>,
    attempt_id: &str,
    exit: KoiTurnExit,
    raw_reply: &str,
) {
    let waiting = exit == KoiTurnExit::Completed
        && refresh_todo(store, &todo.id)
            .await
            .ok()
            .flatten()
            .is_some_and(|t| t.status == "blocked");
    let (outcome, infra) = match exit {
        KoiTurnExit::Completed if waiting => ("blocked", false),
        KoiTurnExit::Completed => ("completed", false),
        KoiTurnExit::Cancelled => ("cancelled", false),
        KoiTurnExit::TimedOut => ("timed_out", true),
        KoiTurnExit::Crashed => ("crashed", true),
    };
    let id = attempt_id.to_string();
    let summary = truncate_chars(raw_reply, 2000);
    let streak = store
        .write(move |db| db.end_todo_attempt(&id, outcome, Some(&summary), infra))
        .await
        .unwrap_or(0);
    if streak < CIRCUIT_BREAKER_FAILURES {
        return;
    }
    let still_open = refresh_todo(store, &todo.id)
        .await
        .ok()
        .flatten()
        .is_some_and(|t| !matches!(t.status.as_str(), "done" | "cancelled" | "blocked"));
    if still_open {
        let text = format!(
            "{} failed {streak} times in a row on \"{}\" ({outcome}). The todo is blocked; check the model and network, then resume it.",
            koi.name, todo.title
        );
        block_with_notice(store, sink, koi, todo, pool_id, &text, "circuit_breaker").await;
    }
}

async fn block_for_isolation_failure(
    store: &PoolStore,
    sink: &dyn PoolEventSink,
    koi: &KoiDefinition,
    todo: &KoiTodo,
    pool_id: Option<&str>,
    text: &str,
) {
    block_with_notice(store, sink, koi, todo, pool_id, text, "worktree_blocked").await;
}

async fn block_with_notice(
    store: &PoolStore,
    sink: &dyn PoolEventSink,
    koi: &KoiDefinition,
    todo: &KoiTodo,
    pool_id: Option<&str>,
    text: &str,
    event: &'static str,
) {
    let todo_id = todo.id.clone();
    let reason = text.to_string();
    let _ = store
        .write(move |db| db.block_koi_todo(&todo_id, &reason))
        .await;
    let todo_id = todo.id.clone();
    if let Ok(Some(refreshed)) = store.read(move |db| db.get_koi_todo(&todo_id)).await {
        sink.emit_pool(&PoolEvent::TodoChanged {
            pool_id: pool_id.map(String::from).unwrap_or_default(),
            action: TodoChangeAction::Blocked,
            todo: (&refreshed).into(),
        });
    }
    post_pool_notice(store, sink, koi, todo, pool_id, text.to_string(), event).await;
}

/// Remove the worktree a todo kept (see [`git::WorktreeLifetime::PerTodo`]) and forget its
/// path. The branch stays unless `delete_branch` is set (discarded work).
/// Hosts call this after a merge or a discard; it is a no-op when no worktree was recorded.
pub async fn release_todo_worktree(
    store: &PoolStore,
    todo_id: &str,
    delete_branch: bool,
) -> anyhow::Result<()> {
    let id = todo_id.to_string();
    let (rec, todo, project_dir) = store
        .read(move |db| {
            let rec = db.get_todo_worktree(&id)?;
            let todo = db.get_koi_todo(&id)?;
            let project_dir = match todo.as_ref().and_then(|t| t.pool_session_id.clone()) {
                Some(p) => db.get_pool_session(&p)?.and_then(|s| s.project_dir),
                None => None,
            };
            Ok((rec, todo, project_dir))
        })
        .await?;
    if let Some(path) = rec.and_then(|r| r.worktree_path) {
        // Shared-directory links must go first: deleting through one would erase the
        // primary checkout's copy.
        if let Some(hooks) = super::setup::worktree_hooks() {
            let wt = PathBuf::from(&path);
            let project = project_dir.as_deref().map(PathBuf::from).unwrap_or_default();
            let setup = hooks.setup(&project);
            super::setup::detach_shared_dirs(&wt, &setup);
            hooks
                .before_remove(&super::setup::WorktreeHookContext {
                    project_dir: project,
                    worktree: wt,
                    branch: todo.as_ref().and_then(|t| t.git_branch.clone()).unwrap_or_default(),
                    member: todo.as_ref().and_then(|t| t.claimed_by.clone()).unwrap_or_default(),
                    todo_id: todo_id.to_string(),
                })
                .await;
        }
        git::remove_todo_worktree(std::path::Path::new(&path))
            .map_err(|e| anyhow::anyhow!("cannot remove worktree {path}: {e}"))?;
    }
    if delete_branch {
        if let (Some(dir), Some(branch)) = (
            project_dir,
            todo.and_then(|t| t.git_branch).filter(|b| !b.trim().is_empty()),
        ) {
            git::delete_todo_branch(std::path::Path::new(&dir), &branch, true)
                .map_err(|e| anyhow::anyhow!("cannot delete branch {branch}: {e}"))?;
        }
    }
    let id = todo_id.to_string();
    store.write(move |db| db.clear_todo_worktree_path(&id)).await
}

fn render_execute_prompt(koi: &KoiDefinition, todo: &KoiTodo, project_dir: Option<&str>) -> String {
    let short: String = todo.id.chars().take(8).collect();
    let project_dir_str =
        project_dir.unwrap_or("(not set — this is a global pool without a project directory)");
    KOI_EXECUTE_TODO_PROMPT
        .replace("{task}", &todo.title)
        .replace("{name}", &koi.name)
        .replace("{todo_id}", &short)
        .replace("{project_dir}", project_dir_str)
}

fn koi_timeout_for_todo(koi: &KoiDefinition, todo_timeout_secs: u32, default_secs: u32) -> u32 {
    if todo_timeout_secs > 0 {
        todo_timeout_secs
    } else if koi.task_timeout_secs > 0 {
        koi.task_timeout_secs
    } else {
        default_secs
    }
}

/// Board states that already satisfy the Stop Gate without `complete_todo`.
fn is_todo_board_reconciled(status: &str) -> bool {
    matches!(status, "done" | "blocked" | "cancelled" | "needs_review")
}

async fn refresh_todo(store: &PoolStore, todo_id: &str) -> anyhow::Result<Option<KoiTodo>> {
    let lookup = todo_id.to_string();
    store.read(move |db| db.get_koi_todo(&lookup)).await
}

#[allow(clippy::too_many_arguments)]
async fn record_turn_outcome(
    store: &PoolStore,
    sink: &dyn PoolEventSink,
    pool_id: Option<&str>,
    koi: &KoiDefinition,
    todo: &KoiTodo,
    assign_msg_id: Option<i64>,
    run_success: bool,
    raw_reply: &str,
    max_auto_retries: u32,
) -> anyhow::Result<Option<i64>> {
    // Re-read the todo to see if the subagent already called
    // `pool_org(action="complete_todo")` — that tool sets `status="done"`
    // directly, so we must not overwrite it with `needs_review`.
    let mut current = refresh_todo(store, &todo.id).await?;
    let mut todo_already_done = current
        .as_ref()
        .map(|t| t.status == "done")
        .unwrap_or(false);
    let mut todo_already_reconciled = current
        .as_ref()
        .map(|t| is_todo_board_reconciled(&t.status))
        .unwrap_or(false);

    let explicitly_completed = if let Some(psid) = pool_id {
        if run_success && raw_reply.trim().is_empty() {
            let psid_owned = psid.to_string();
            let koi_id = koi.id.clone();
            store
                .read(move |db| db.get_latest_unlinked_result_message_id(&psid_owned, &koi_id))
                .await?
                .is_some()
        } else {
            false
        }
    } else {
        false
    };
    let test_mode_completed =
        run_success && pool_id.is_none() && raw_reply.starts_with("[TestMode]");
    let mut completion_recorded = explicitly_completed || test_mode_completed;

    let result_msg_id = if let Some(psid) = pool_id {
        if run_success && raw_reply.trim().is_empty() && explicitly_completed {
            let psid_owned = psid.to_string();
            let koi_id = koi.id.clone();
            let todo_id = todo.id.clone();
            let existing = store
                .write(move |db| {
                    let id = db.get_latest_unlinked_result_message_id(&psid_owned, &koi_id)?;
                    if let Some(msg_id) = id {
                        let _ = db.link_pool_message_to_todo(msg_id, &todo_id);
                    }
                    Ok::<_, anyhow::Error>(id)
                })
                .await?;
            if let Some(msg_id) = existing {
                // The Koi posted a pool result but exited on a tool call without
                // calling `complete_todo`. Close the loop instead of leaving the
                // todo stuck in `in_progress`.
                if current
                    .as_ref()
                    .map(|t| t.status == "in_progress")
                    .unwrap_or(false)
                {
                    let todo_id_complete = todo.id.clone();
                    store
                        .write(move |db| db.complete_koi_todo(&todo_id_complete, Some(msg_id)))
                        .await?;
                    current = refresh_todo(store, &todo.id).await?;
                    todo_already_done = current
                        .as_ref()
                        .map(|t| t.status == "done")
                        .unwrap_or(false);
                    todo_already_reconciled = current
                        .as_ref()
                        .map(|t| is_todo_board_reconciled(&t.status))
                        .unwrap_or(false);
                    completion_recorded = true;
                }
                let psid_lookup = psid.to_string();
                if let Some(msg) = store
                    .read(move |db| db.get_pool_message_by_id(msg_id))
                    .await
                    .ok()
                    .flatten()
                {
                    sink.emit_pool(&PoolEvent::MessageAppended {
                        pool_id: psid_lookup,
                        message: (&msg).into(),
                    });
                }
                Some(msg_id)
            } else {
                None
            }
        } else if !run_success {
            let summary = truncate_chars(raw_reply, 5000);
            let metadata = json!({
                "todo_id": todo.id,
                "success": false,
            })
            .to_string();
            let msg = insert_ext_message(
                store,
                psid,
                &koi.id,
                &summary,
                "status_update",
                &metadata,
                Some(&todo.id),
                assign_msg_id,
                Some("task_failed"),
            )
            .await?;
            sink.emit_pool(&PoolEvent::MessageAppended {
                pool_id: psid.to_string(),
                message: (&msg).into(),
            });
            Some(msg.id)
        } else if !todo_already_done && !completion_recorded && !todo_already_reconciled {
            let koi_output = if raw_reply.chars().count() > 5000 {
                format!("{}...", truncate_chars(raw_reply, 5000))
            } else {
                raw_reply.to_string()
            };
            if !koi_output.trim().is_empty() {
                let meta = json!({
                    "todo_id": todo.id,
                    "auto_captured": true,
                })
                .to_string();
                let output_msg = insert_ext_message(
                    store,
                    psid,
                    &koi.id,
                    &koi_output,
                    "status_update",
                    &meta,
                    Some(&todo.id),
                    assign_msg_id,
                    Some("task_progress"),
                )
                .await?;
                sink.emit_pool(&PoolEvent::MessageAppended {
                    pool_id: psid.to_string(),
                    message: (&output_msg).into(),
                });
            }
            let reminder = format!(
                "[ProtocolReminder] {} finished executing on '{}' without calling complete_todo. \
                 The task output has been captured above. Todo status set to needs_review.",
                koi.name, todo.title
            );
            let meta = json!({
                "todo_id": todo.id,
                "protocol_reminder": "missing_complete_todo",
            })
            .to_string();
            let msg = insert_ext_message(
                store,
                psid,
                "system",
                &reminder,
                "status_update",
                &meta,
                Some(&todo.id),
                assign_msg_id,
                Some("protocol_reminder"),
            )
            .await?;
            sink.emit_pool(&PoolEvent::MessageAppended {
                pool_id: psid.to_string(),
                message: (&msg).into(),
            });
            Some(msg.id)
        } else {
            None
        }
    } else {
        None
    };

    // The Koi may have reconciled the board during the turn (Waiter:
    // `blocked` / `cancel_todo`). Re-read before applying the safety net.
    if !todo_already_reconciled {
        current = refresh_todo(store, &todo.id).await?;
        todo_already_reconciled = current
            .as_ref()
            .map(|t| is_todo_board_reconciled(&t.status))
            .unwrap_or(false);
        todo_already_done = current
            .as_ref()
            .map(|t| t.status == "done")
            .unwrap_or(false);
    }

    // Transient failures (timeout / connection reset / 5xx) are requeued with
    // backoff instead of blocking the board forever. Permanent failures
    // (auth / quota / unknown) still block and wait for Piscis.
    let retry_scheduled = !run_success
        && !todo_already_done
        && !todo_already_reconciled
        && max_auto_retries > 0
        && todo.retry_count < max_auto_retries
        && crate::llm::error_class::classify_error(raw_reply).is_retryable();
    if retry_scheduled {
        let backoff_secs = 30u64 * 2u64.saturating_pow(todo.retry_count);
        let next_retry_at = Utc::now() + chrono::Duration::seconds(backoff_secs as i64);
        let todo_id = todo.id.clone();
        let reply_for_retry = raw_reply.to_string();
        store
            .write(move |db| {
                db.schedule_koi_todo_retry(&todo_id, &reply_for_retry, next_retry_at)
            })
            .await?;
        if let Some(psid) = pool_id {
            let note = format!(
                "[AutoRetry] {} transient failure on '{}' (attempt {}/{}). Requeued with {}s backoff: {}",
                koi.name,
                todo.title,
                todo.retry_count + 1,
                max_auto_retries,
                backoff_secs,
                truncate_chars(raw_reply, 300),
            );
            let meta = json!({
                "todo_id": todo.id,
                "auto_retry": true,
                "retry_count": todo.retry_count + 1,
            })
            .to_string();
            let msg = insert_ext_message(
                store,
                psid,
                "system",
                &note,
                "status_update",
                &meta,
                Some(&todo.id),
                assign_msg_id,
                Some("auto_retry"),
            )
            .await?;
            sink.emit_pool(&PoolEvent::MessageAppended {
                pool_id: psid.to_string(),
                message: (&msg).into(),
            });
        }
    }

    if !retry_scheduled && !todo_already_done && !todo_already_reconciled {
        let todo_id = todo.id.clone();
        let reply_for_block = raw_reply.to_string();
        let rmid = result_msg_id;
        store
            .write(move |db| {
                if !run_success {
                    db.block_koi_todo(&todo_id, &reply_for_block)?;
                } else if test_mode_completed {
                    db.complete_koi_todo(&todo_id, rmid)?;
                } else if !completion_recorded {
                    db.mark_koi_todo_needs_review(
                        &todo_id,
                        "Agent finished without calling complete_todo",
                    )?;
                }
                Ok::<_, anyhow::Error>(())
            })
            .await?;
    }

    let action = if todo_already_done || completion_recorded {
        TodoChangeAction::Completed
    } else if retry_scheduled {
        TodoChangeAction::Resumed
    } else if !run_success
        || current
            .as_ref()
            .map(|t| t.status == "blocked")
            .unwrap_or(false)
    {
        TodoChangeAction::Blocked
    } else {
        TodoChangeAction::Updated
    };

    let todo_id = todo.id.clone();
    if let Some(refreshed) = store.read(move |db| db.get_koi_todo(&todo_id)).await? {
        sink.emit_pool(&PoolEvent::TodoChanged {
            pool_id: pool_id.map(String::from).unwrap_or_default(),
            action,
            todo: (&refreshed).into(),
        });
    }

    Ok(result_msg_id)
}

fn truncate_chars(s: &str, n: usize) -> String {
    if s.chars().count() <= n {
        s.to_string()
    } else {
        s.chars().take(n).collect()
    }
}

#[allow(clippy::too_many_arguments)]
async fn insert_ext_message(
    store: &PoolStore,
    pool_id: &str,
    sender_id: &str,
    content: &str,
    msg_type: &str,
    metadata: &str,
    todo_id: Option<&str>,
    reply_to: Option<i64>,
    event_type: Option<&str>,
) -> anyhow::Result<PoolMessage> {
    let pool_id = pool_id.to_string();
    let sender_id = sender_id.to_string();
    let content = content.to_string();
    let msg_type = msg_type.to_string();
    let metadata = metadata.to_string();
    let todo_id = todo_id.map(|s| s.to_string());
    let event_type = event_type.map(|s| s.to_string());
    store
        .write(move |db| {
            db.insert_pool_message_ext(
                &pool_id,
                &sender_id,
                &content,
                &msg_type,
                &metadata,
                todo_id.as_deref(),
                reply_to,
                event_type.as_deref(),
            )
        })
        .await
}

// ─── resume_blocked_todo / replace_blocked_todo ──────────────────────

/// Reactivate a `blocked` / `needs_review` todo by running a fresh
/// subagent turn for the original owner. Emits a `TodoChanged{Resumed}`
/// event plus the usual `task_claimed` / result messages.
pub async fn resume_blocked_todo(
    store: &PoolStore,
    sink: Arc<dyn PoolEventSink>,
    subagent: Arc<dyn SubagentRuntime>,
    cfg: &CoordinatorConfig,
    todo_id: &str,
    triggered_by: &str,
) -> anyhow::Result<KoiTodo> {
    resume_blocked_todo_with(store, sink, subagent, cfg, todo_id, triggered_by, None).await
}

/// Like [`resume_blocked_todo`], and hands the member `input` (review feedback, an answer, a
/// message from the user) as extra context of the new attempt. The member keeps the same
/// session and, with [`git::WorktreeLifetime::PerTodo`], the same workspace.
pub async fn resume_blocked_todo_with(
    store: &PoolStore,
    sink: Arc<dyn PoolEventSink>,
    subagent: Arc<dyn SubagentRuntime>,
    cfg: &CoordinatorConfig,
    todo_id: &str,
    triggered_by: &str,
    input: Option<String>,
) -> anyhow::Result<KoiTodo> {
    let todo_lookup = todo_id.to_string();
    let todo = store
        .read(move |db| db.get_koi_todo(&todo_lookup))
        .await?
        .ok_or_else(|| anyhow::anyhow!("Todo '{}' not found", todo_id))?;

    if !matches!(todo.status.as_str(), "blocked" | "needs_review") {
        anyhow::bail!(
            "Todo '{}' is '{}' and cannot be resumed. Only blocked/needs_review todos are resumable.",
            todo.id,
            todo.status
        );
    }

    let owner_lookup = todo.owner_id.clone();
    let owner = store
        .read(move |db| db.resolve_koi_identifier(&owner_lookup))
        .await?
        .ok_or_else(|| anyhow::anyhow!("Owner '{}' not found", todo.owner_id))?;

    let pool_session = match todo.pool_session_id.as_deref() {
        Some(pid) => {
            let pid = pid.to_string();
            let lookup = pid.clone();
            let pool = store
                .read(move |db| db.resolve_pool_session_identifier(&lookup))
                .await?
                .ok_or_else(|| anyhow::anyhow!("Pool '{}' not found", pid))?;
            ensure_pool_allows_runtime_work(&pool, "resume Koi work")?;
            Some(pool)
        }
        None => None,
    };

    // NOTE: we intentionally do NOT pre-flip the todo to `in_progress`
    // here. The atomic claim inside `execute_todo_turn` performs the
    // `blocked|needs_review → in_progress` transition; pre-flipping would
    // make the claim's `status <> 'in_progress'` guard reject the resume.
    // The optimistic `TodoChanged(Resumed)` event below keeps the UI
    // snappy without mutating durable state ahead of the claim.

    if let Some(pool) = &pool_session {
        let reminder = format!(
            "[Task Resumed] {} resumed '{}' for {}.",
            triggered_by, todo.title, owner.name
        );
        let meta = json!({
            "todo_id": todo.id,
            "resumed_by": triggered_by,
            "owner_id": owner.id,
        })
        .to_string();
        let msg = insert_ext_message(
            store,
            &pool.id,
            triggered_by,
            &reminder,
            "status_update",
            &meta,
            Some(&todo.id),
            None,
            Some("task_resumed"),
        )
        .await?;
        sink.as_ref().emit_pool(&PoolEvent::MessageAppended {
            pool_id: pool.id.clone(),
            message: (&msg).into(),
        });
    }

    // Fire-and-forget subagent turn. We return the freshly-resumed
    // todo without waiting for the execution to finish so the UI snaps
    // back immediately — the result arrives via PoolEvents later.
    let todo_for_run = {
        let mut t = todo.clone();
        t.status = "in_progress".into();
        t.claimed_by = Some(owner.id.clone());
        t.claimed_at = Some(Utc::now());
        t.blocked_reason = None;
        t.updated_at = Utc::now();
        t
    };
    sink.as_ref().emit_pool(&PoolEvent::TodoChanged {
        pool_id: pool_session
            .as_ref()
            .map(|p| p.id.clone())
            .unwrap_or_default(),
        action: TodoChangeAction::Resumed,
        todo: (&todo_for_run).into(),
    });

    let store_cl = store.clone();
    let sink_cl = sink.clone();
    let subagent_cl = subagent.clone();
    let cfg_cl = cfg.clone();
    let owner_id = owner.id.clone();
    let todo_id = todo.id.clone();
    let session_id = format!("koi_task_{}_{}", owner.id, &todo.id[..8.min(todo.id.len())]);
    let pool_id_for_task = pool_session.as_ref().map(|p| p.id.clone());
    tokio::spawn(async move {
        let args = ExecuteTodoArgs {
            koi_id: owner_id,
            todo_id: todo_id.clone(),
            assign_msg_id: None,
            session_id,
            extra_tool_profile: Vec::new(),
            extra_system_context: input,
        };
        if let Err(e) = execute_todo_turn(&store_cl, sink_cl, subagent_cl, &cfg_cl, args).await {
            tracing::warn!(
                target: "pool::coordinator",
                pool_id = ?pool_id_for_task,
                todo_id = %todo_id,
                "resume_blocked_todo execution failed: {e}"
            );
        }
    });

    let todo_id = todo.id.clone();
    store
        .read(move |db| db.get_koi_todo(&todo_id))
        .await?
        .ok_or_else(|| anyhow::anyhow!("Todo '{}' disappeared after resume", todo.id))
}

/// Answer the open question of a blocked todo and resume the member with the answer.
pub async fn answer_todo_question(
    store: &PoolStore,
    sink: Arc<dyn PoolEventSink>,
    subagent: Arc<dyn SubagentRuntime>,
    cfg: &CoordinatorConfig,
    todo_id: &str,
    answer: &str,
    answered_by: &str,
) -> anyhow::Result<KoiTodo> {
    let answer = answer.trim();
    if answer.is_empty() {
        anyhow::bail!("The answer is empty.");
    }
    let lookup = todo_id.to_string();
    let (todo, question) = store
        .read(move |db| {
            let todo = db.get_koi_todo(&lookup)?;
            let question = db.latest_todo_message(&lookup, "task_question")?;
            Ok((todo, question))
        })
        .await?;
    let todo = todo.ok_or_else(|| anyhow::anyhow!("Todo '{}' not found", todo_id))?;
    if todo.status != "blocked" {
        anyhow::bail!("Todo '{}' is '{}' and is not waiting for an answer.", todo.id, todo.status);
    }
    let question = question.ok_or_else(|| anyhow::anyhow!("Todo '{}' has no open question.", todo.id))?;
    if let Some(pool_id) = todo.pool_session_id.as_deref() {
        let meta = json!({ "todo_id": todo.id, "question_message_id": question.id }).to_string();
        let msg = insert_ext_message(
            store,
            pool_id,
            answered_by,
            answer,
            "answer",
            &meta,
            Some(&todo.id),
            Some(question.id),
            Some("task_answer"),
        )
        .await?;
        sink.as_ref().emit_pool(&PoolEvent::MessageAppended {
            pool_id: pool_id.to_string(),
            message: (&msg).into(),
        });
    }
    let input = format!(
        "[Answer] You asked: {}\nAnswer from {answered_by}: {answer}\nContinue the task from where you stopped.",
        question.content
    );
    resume_blocked_todo_with(store, sink, subagent, cfg, &todo.id, answered_by, Some(input)).await
}

/// Cancel the original todo and create a fresh one for a different
/// owner, then dispatch that fresh todo immediately. Returns the
/// replacement `KoiTodo` so the caller can post a pool message about
/// the swap.
#[allow(clippy::too_many_arguments)]
pub async fn replace_blocked_todo(
    store: &PoolStore,
    sink: Arc<dyn PoolEventSink>,
    subagent: Arc<dyn SubagentRuntime>,
    cfg: &CoordinatorConfig,
    todo_id: &str,
    new_owner_id: &str,
    task: &str,
    reason: &str,
    triggered_by: &str,
    task_timeout_secs: Option<u32>,
) -> anyhow::Result<KoiTodo> {
    let task = task.trim();
    let reason = reason.trim();
    if task.is_empty() {
        anyhow::bail!("Replacement task cannot be empty.");
    }
    if reason.is_empty() {
        anyhow::bail!("Replacement reason cannot be empty.");
    }

    let todo_lookup = todo_id.to_string();
    let original = store
        .read(move |db| db.get_koi_todo(&todo_lookup))
        .await?
        .ok_or_else(|| anyhow::anyhow!("Todo '{}' not found", todo_id))?;
    if matches!(original.status.as_str(), "done" | "cancelled") {
        anyhow::bail!(
            "Todo '{}' is '{}' and cannot be replaced.",
            original.id,
            original.status
        );
    }

    let owner_lookup = new_owner_id.to_string();
    let new_owner = store
        .read(move |db| db.resolve_koi_identifier(&owner_lookup))
        .await?
        .ok_or_else(|| anyhow::anyhow!("Koi '{}' not found", new_owner_id))?;

    let pool_session = match original.pool_session_id.as_deref() {
        Some(pid) => {
            let pid = pid.to_string();
            let lookup = pid.clone();
            let pool = store
                .read(move |db| db.resolve_pool_session_identifier(&lookup))
                .await?
                .ok_or_else(|| anyhow::anyhow!("Pool '{}' not found", pid))?;
            ensure_pool_allows_runtime_work(&pool, "replace Koi todo")?;
            Some(pool)
        }
        None => None,
    };

    let replacement_description =
        format!("Replacement for '{}' because: {}", original.title, reason);
    let replacement = {
        let original = original.clone();
        let new_owner_id = new_owner.id.clone();
        let task = task.to_string();
        let desc = replacement_description.clone();
        let triggered_by = triggered_by.to_string();
        let source_type = todo_source_type(&triggered_by);
        let reason = reason.to_string();
        store
            .write(move |db| {
                db.replace_koi_todo(
                    &original,
                    &new_owner_id,
                    &task,
                    &desc,
                    &triggered_by,
                    source_type,
                    &reason,
                    task_timeout_secs,
                )
            })
            .await?
    };

    sink.as_ref().emit_pool(&PoolEvent::TodoChanged {
        pool_id: pool_session
            .as_ref()
            .map(|p| p.id.clone())
            .unwrap_or_default(),
        action: TodoChangeAction::Cancelled,
        todo: (&original).into(),
    });
    sink.as_ref().emit_pool(&PoolEvent::TodoChanged {
        pool_id: pool_session
            .as_ref()
            .map(|p| p.id.clone())
            .unwrap_or_default(),
        action: TodoChangeAction::Replaced,
        todo: (&replacement).into(),
    });

    if let Some(pool) = &pool_session {
        let content = format!(
            "[Task Replaced] '{}' was replaced by '{}' for {}. Reason: {}",
            original.title, replacement.title, new_owner.name, reason
        );
        let meta = json!({
            "todo_id": original.id,
            "replacement_todo_id": replacement.id,
            "new_owner_id": new_owner.id,
        })
        .to_string();
        let msg = insert_ext_message(
            store,
            &pool.id,
            triggered_by,
            &content,
            "status_update",
            &meta,
            Some(&original.id),
            None,
            Some("task_replaced"),
        )
        .await?;
        sink.as_ref().emit_pool(&PoolEvent::MessageAppended {
            pool_id: pool.id.clone(),
            message: (&msg).into(),
        });
    }

    let store_cl = store.clone();
    let sink_cl = sink.clone();
    let subagent_cl = subagent.clone();
    let cfg_cl = cfg.clone();
    let owner_id = new_owner.id.clone();
    let replacement_id = replacement.id.clone();
    let session_id = format!(
        "koi_task_{}_{}",
        new_owner.id,
        &replacement.id[..8.min(replacement.id.len())]
    );
    let pool_id_for_task = pool_session.as_ref().map(|p| p.id.clone());
    tokio::spawn(async move {
        let args = ExecuteTodoArgs {
            koi_id: owner_id,
            todo_id: replacement_id.clone(),
            assign_msg_id: None,
            session_id,
            extra_tool_profile: Vec::new(),
            extra_system_context: None,
        };
        if let Err(e) = execute_todo_turn(&store_cl, sink_cl, subagent_cl, &cfg_cl, args).await {
            tracing::warn!(
                target: "pool::coordinator",
                pool_id = ?pool_id_for_task,
                todo_id = %replacement_id,
                "replace_blocked_todo execution failed: {e}"
            );
        }
    });

    Ok(replacement)
}

fn todo_source_type(actor: &str) -> &'static str {
    match actor {
        "piscis" => "piscis",
        "user" => "user",
        "system" => "system",
        _ => "koi",
    }
}

// ─── handle_mention ───────────────────────────────────────────────────

/// Fan-out when a pool chat message mentions one or more Kois.
///
/// Semantics:
/// - `@KoiName` / `@all` is a chat-only notification. It does not create
///   todos and does not start Koi execution.
/// - `@!KoiName` / `@!all` is a forced delegation. It creates (or
///   reuses) a board todo and dispatches the Koi turn immediately.
pub async fn handle_mention(
    store: &PoolStore,
    sink: Arc<dyn PoolEventSink>,
    subagent: Arc<dyn SubagentRuntime>,
    cfg: &CoordinatorConfig,
    sender_id: &str,
    pool_session_id: &str,
    content: &str,
) -> anyhow::Result<()> {
    let kois = store.read(|db| db.list_kois()).await.unwrap_or_default();

    // ── @!Piscis: Handle Piscis self-targeting ──────────────────────────
    // Piscis is NOT a Koi; it does not appear in the Koi list. But users
    // expect @!Piscis to work just like any other delegated mention.
    if sender_id != "piscis" && has_live_delegated_mention(content, "Piscis") {
        let title: String = content.chars().take(120).collect();
        let desc = content.to_string();
        let assigned_by = sender_id.to_string();
        let pool_id = pool_session_id.to_string();
        let todo = store
            .write(move |db| {
                // The koi_todos.owner_id column references kois(id) via a
                // FOREIGN KEY constraint. "piscis" is a synthetic owner that
                // is not created by `ensure_starter_kois`, so we must
                // upsert it here to avoid a cryptic
                // "FOREIGN KEY constraint failed" error on INSERT.
                // `upsert_koi_with_id` uses `INSERT OR IGNORE` so calling
                // it on every mention is idempotent and cheap.
                if let Err(e) = db.upsert_koi_with_id("piscis", "Piscis") {
                    tracing::warn!(
                        target: "pool::coordinator",
                        "@!Piscis: failed to upsert sentinel kois row: {e}"
                    );
                }
                db.create_koi_todo(
                    "piscis",
                    &title,
                    &desc,
                    "medium",
                    &assigned_by,
                    Some(&pool_id),
                    "mention",
                    None,
                    0,
                )
            })
            .await?;
        sink.as_ref().emit_pool(&PoolEvent::TodoChanged {
            pool_id: pool_session_id.to_string(),
            action: TodoChangeAction::Created,
            todo: (&todo).into(),
        });
        tracing::info!(
            target: "pool::coordinator",
            pool_id = %pool_session_id,
            todo_id = %todo.id,
            "@!Piscis mention recorded as board todo (Piscis handles it in main loop)"
        );
    }

    for target in parse_mention_targets(&kois, sender_id, content) {
        // Always create a new todo for the mention, even if the Koi is busy.
        // This ensures the task appears on the board and will be auto-picked
        // when the Koi becomes idle (via release_managed_run_slot → activate_pending_todos).
        let owner = target.koi.id.clone();
        let title: String = content.chars().take(120).collect();
        let desc = content.to_string();
        let assigned_by = sender_id.to_string();
        let pool_id = pool_session_id.to_string();
        let todo = store
            .write(move |db| {
                db.create_koi_todo(
                    &owner,
                    &title,
                    &desc,
                    "medium",
                    &assigned_by,
                    Some(&pool_id),
                    "mention",
                    None,
                    0,
                )
            })
            .await?;
        sink.as_ref().emit_pool(&PoolEvent::TodoChanged {
            pool_id: pool_session_id.to_string(),
            action: TodoChangeAction::Created,
            todo: (&todo).into(),
        });

        if target.koi.status != "idle" {
            tracing::info!(
                target: "pool::coordinator",
                koi_id = %target.koi.id,
                status = %target.koi.status,
                todo_id = %todo.id,
                "delegated mention queued but not activated because Koi is not idle"
            );
            continue;
        }

        let store_cl = store.clone();
        let subagent_cl = subagent.clone();
        let cfg_cl = cfg.clone();
        let owner_id = target.koi.id.clone();
        let todo_id = todo.id.clone();
        let session_id = format!(
            "koi_task_{}_{}",
            target.koi.id,
            &todo.id[..8.min(todo.id.len())]
        );
        let sink_cl = sink.clone();
        tokio::spawn(async move {
            let args = ExecuteTodoArgs {
                koi_id: owner_id.clone(),
                todo_id: todo_id.clone(),
                assign_msg_id: None,
                session_id,
                extra_tool_profile: Vec::new(),
                extra_system_context: None,
            };
            if let Err(e) = execute_todo_turn(&store_cl, sink_cl, subagent_cl, &cfg_cl, args).await
            {
                tracing::warn!(
                    target: "pool::coordinator",
                    koi_id = %owner_id,
                    todo_id = %todo_id,
                    "delegated mention dispatch failed: {e}"
                );
            }
        });
    }

    Ok(())
}

// ─── activate_pending_todos ───────────────────────────────────────────

/// Scan for todos stuck in the `todo` state with no `claimed_by` owner
/// and dispatch one fresh subagent turn per todo.
///
/// The `pool_session_id` parameter controls scope:
/// * `Some(psid)` — only touch todos whose pool session matches `psid`.
///   The pool must be `active` (archived pools are skipped by design).
/// * `None`       — only touch pool-free todos (direct-assign backlog);
///   pool-scoped todos are left alone so each pool owns its own recovery
///   cadence (heartbeat drives the per-pool path).
///
/// The number of turns successfully *spawned* is returned. Individual
/// turn failures are logged and counted as successful dispatches (the
/// coordinator already handles translating them into `failed` / `blocked`
/// todo transitions downstream).
pub async fn activate_pending_todos(
    store: &PoolStore,
    sink: Arc<dyn PoolEventSink>,
    subagent: Arc<dyn SubagentRuntime>,
    cfg: &CoordinatorConfig,
    pool_session_id: Option<&str>,
) -> anyhow::Result<u32> {
    use std::collections::HashSet;

    let (todos, active_pool_ids) = store
        .read(|db| {
            let todos = db.list_koi_todos(None)?;
            let active_pool_ids: HashSet<String> = db
                .list_pool_sessions()?
                .into_iter()
                .filter(|p| p.status == "active")
                .map(|p| p.id)
                .collect();
            Ok((todos, active_pool_ids))
        })
        .await?;

    let now = Utc::now();
    let pending: Vec<&KoiTodo> = todos
        .iter()
        .filter(|t| {
            if t.status != "todo" || t.claimed_by.is_some() {
                return false;
            }
            // Retry backoff: a requeued transient failure waits out its delay.
            if t.next_retry_at.is_some_and(|at| at > now) {
                return false;
            }
            match pool_session_id {
                Some(psid) => {
                    t.pool_session_id.as_deref() == Some(psid) && active_pool_ids.contains(psid)
                }
                // Global patrol is pool-free by design — every pool
                // schedules its own recovery through the heartbeat path.
                None => t.pool_session_id.is_none(),
            }
        })
        .collect();

    let mut activated = 0u32;
    for todo in pending {
        if !piscis_core::integration::is_todo_dependency_satisfied(todo, &todos) {
            // D1.2: a depends_on hint that resolves to no existing todo is a
            // permanent dead-end, not a transient wait. Surface it as blocked
            // with a reason instead of silently skipping forever.
            let unresolved = todo
                .depends_on
                .as_deref()
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .is_some_and(|hint| {
                    piscis_core::integration::resolve_todo_dependency(hint, &todos).is_none()
                });
            if unresolved {
                let tid = todo.id.clone();
                let reason = format!(
                    "depends_on '{}' does not match any todo; fix or clear the dependency",
                    todo.depends_on.as_deref().unwrap_or("")
                );
                let _ = store
                    .write(move |db| db.block_koi_todo(&tid, &reason))
                    .await;
                tracing::warn!(
                    target: "pool::coordinator",
                    "todo {} blocked: unresolved dependency", todo.id
                );
            }
            continue;
        }
        let owner_id = todo.owner_id.clone();
        let koi_status = store
            .read(move |db| {
                Ok(db
                    .get_koi(&owner_id)?
                    .map(|k| k.status)
                    .unwrap_or_else(|| "offline".into()))
            })
            .await
            .unwrap_or_else(|_| "offline".into());
        if koi_status != "idle" {
            continue;
        }

        let args = ExecuteTodoArgs {
            koi_id: todo.owner_id.clone(),
            todo_id: todo.id.clone(),
            assign_msg_id: None,
            session_id: format!(
                "koi_task_{}_{}",
                todo.owner_id,
                &todo.id[..8.min(todo.id.len())]
            ),
            extra_tool_profile: Vec::new(),
            extra_system_context: None,
        };
        match execute_todo_turn(store, sink.clone(), subagent.clone(), cfg, args).await {
            Ok(_) => activated += 1,
            Err(e) => tracing::warn!(
                target: "pool::coordinator",
                todo_id = %todo.id,
                owner_id = %todo.owner_id,
                "activate_pending_todos: turn dispatch failed: {e}"
            ),
        }
    }

    Ok(activated)
}

// ─── watchdog_recover ─────────────────────────────────────────────────

/// Roll back stale `busy` Kois and `in_progress` todos whose last
/// heartbeat is older than `max_busy_secs`. Returns `(koi_count,
/// todo_count)`. This is a pure DB pass-through (no subprocess I/O),
/// but lives on the coordinator so hosts only need to depend on one
/// kernel module for pool-level recovery.
///
/// Runtime-specific cancellation and process/task cleanup is handled by
/// the host-provided [`SubagentRuntime`]; this watchdog only restores
/// durable DB state so the pool can make progress after crashes or
/// abandoned turns.
///
/// `max_busy_secs <= 0` is refused: an unconditional reset would clobber
/// turns that are legitimately running (e.g. a second app instance sharing
/// the project DB). Hosts must pass a real staleness threshold.
pub async fn watchdog_recover(store: &PoolStore, max_busy_secs: i64) -> (u32, u32) {
    if max_busy_secs <= 0 {
        tracing::warn!(
            target: "pool::coordinator",
            "watchdog_recover refused unconditional reset (max_busy_secs={max_busy_secs}); pass a positive threshold"
        );
        return (0, 0);
    }
    let koi_count = store
        .write(|db| Ok(db.recover_stale_busy_kois(max_busy_secs).unwrap_or(0)))
        .await
        .unwrap_or(0);
    let todo_count = store
        .write(|db| {
            Ok(db
                .recover_stale_in_progress_todos(max_busy_secs)
                .unwrap_or(0))
        })
        .await
        .unwrap_or(0);
    if koi_count > 0 || todo_count > 0 {
        tracing::warn!(
            target: "pool::coordinator",
            "watchdog recovered {koi_count} stale Koi, {todo_count} stale todo (threshold {max_busy_secs}s)"
        );
    }
    (koi_count, todo_count)
}

// ─── assign_and_execute (direct-assign, no pool) ──────────────────────

/// Combine "create a fresh todo for the Koi" + "run it". Used by the
/// desktop's `dispatch_koi_task` command when no `pool_session_id` is
/// provided. Pool-scoped dispatches should go through
/// [`handle_mention`] instead, which deduplicates against existing
/// todos.
#[allow(clippy::too_many_arguments)]
pub async fn assign_and_execute(
    store: &PoolStore,
    sink: Arc<dyn PoolEventSink>,
    subagent: Arc<dyn SubagentRuntime>,
    cfg: &CoordinatorConfig,
    koi_id: &str,
    task: &str,
    assigned_by: &str,
    priority: &str,
    task_timeout_secs: Option<u32>,
) -> anyhow::Result<KoiExecResult> {
    let koi_id_in = koi_id.to_string();
    let koi_def = store
        .read(move |db| {
            db.resolve_koi_identifier(&koi_id_in)?
                .ok_or_else(|| anyhow::anyhow!("Koi '{}' not found", koi_id_in))
        })
        .await?;

    let owner_id = koi_def.id.clone();
    let task_owned = task.to_string();
    let assigned_by_owned = assigned_by.to_string();
    let priority_owned = priority.to_string();
    let timeout_override = task_timeout_secs.unwrap_or(0);
    let todo = store
        .write(move |db| {
            db.create_koi_todo(
                &owner_id,
                &task_owned,
                "",
                &priority_owned,
                &assigned_by_owned,
                None,
                &assigned_by_owned,
                None,
                timeout_override,
            )
        })
        .await?;

    let args = ExecuteTodoArgs {
        koi_id: koi_def.id.clone(),
        todo_id: todo.id.clone(),
        assign_msg_id: None,
        session_id: format!(
            "koi_task_{}_{}",
            koi_def.id,
            &todo.id[..8.min(todo.id.len())]
        ),
        extra_tool_profile: Vec::new(),
        extra_system_context: None,
    };
    execute_todo_turn(store, sink, subagent, cfg, args).await
}

fn parse_mention_targets(
    kois: &[KoiDefinition],
    sender_id: &str,
    content: &str,
) -> Vec<MentionTarget> {
    let delegate_all = has_live_delegated_mention(content, "all");
    kois.iter()
        .filter(|koi| koi.status != "offline" && koi.id != sender_id)
        .filter_map(|koi| {
            let delegate = delegate_all || has_live_delegated_mention(content, &koi.name);
            if delegate {
                Some(MentionTarget { koi: koi.clone() })
            } else {
                None
            }
        })
        .collect()
}

fn has_live_delegated_mention(content: &str, name: &str) -> bool {
    let needle = format!("@!{name}");
    let needle_lower = needle.to_lowercase();
    content.lines().any(|line| {
        let line = line.trim_start();
        // case-insensitive prefix match: @!piscis and @!Piscis both work
        let line_lower = line.to_lowercase();
        if !line_lower.starts_with(&needle_lower) {
            return false;
        }
        // check delimiter char AFTER the needle in the original line
        line[needle.len()..]
            .chars()
            .next()
            .map(|ch| ch.is_whitespace() || matches!(ch, ':' | '：' | '-' | '—' | ',' | '，' | '.'))
            .unwrap_or(true)
    })
}

#[allow(dead_code)]
async fn find_active_todo_for_koi(
    store: &PoolStore,
    koi_id: &str,
    pool_session_id: &str,
) -> Option<KoiTodo> {
    let koi_id = koi_id.to_string();
    let psid = pool_session_id.to_string();
    store
        .read(move |db| db.list_koi_todos(Some(&koi_id)))
        .await
        .ok()?
        .into_iter()
        .find(|t| {
            t.pool_session_id.as_deref() == Some(psid.as_str())
                && matches!(t.status.as_str(), "todo" | "in_progress")
        })
}

#[cfg(test)]
mod tests {
    use super::*;
    use piscis_core::host::NullPoolEventSink;

    #[test]
    fn render_execute_prompt_substitutes_all_fields() {
        let koi = KoiDefinition {
            id: "koi-alpha".into(),
            name: "Alpha".into(),
            role: "worker".into(),
            icon: "🐟".into(),
            color: "#abc".into(),
            system_prompt: "sys".into(),
            description: "".into(),
            status: "idle".into(),
            llm_provider_id: None,
            max_iterations: 0,
            task_timeout_secs: 0,
            created_at: Utc::now(),
            updated_at: Utc::now(),
        };
        let todo = KoiTodo {
            id: "aaaaaaaa-bbbb".into(),
            owner_id: koi.id.clone(),
            title: "fix the thing".into(),
            description: "".into(),
            status: "todo".into(),
            priority: "medium".into(),
            assigned_by: "piscis".into(),
            pool_session_id: None,
            claimed_by: None,
            claimed_at: None,
            depends_on: None,
            blocked_reason: None,
            git_branch: None,
            integration_status: None,
            result_message_id: None,
            source_type: "koi".into(),
            task_timeout_secs: 0,
            retry_count: 0,
            next_retry_at: None,
            created_at: Utc::now(),
            updated_at: Utc::now(),
        };
        let text = render_execute_prompt(&koi, &todo, None);
        assert!(text.contains("fix the thing"));
        assert!(text.contains("Alpha"));
        assert!(text.contains("aaaaaaaa"));
        // Short form is the first 8 chars only.
        assert!(!text.contains("aaaaaaaa-bbbb"));
    }

    #[test]
    fn timeout_picks_most_specific_override() {
        let mut koi = KoiDefinition {
            id: "koi".into(),
            name: "K".into(),
            role: "".into(),
            icon: "".into(),
            color: "".into(),
            system_prompt: "".into(),
            description: "".into(),
            status: "idle".into(),
            llm_provider_id: None,
            max_iterations: 0,
            task_timeout_secs: 90,
            created_at: Utc::now(),
            updated_at: Utc::now(),
        };
        assert_eq!(koi_timeout_for_todo(&koi, 0, 600), 90);
        assert_eq!(koi_timeout_for_todo(&koi, 30, 600), 30);
        koi.task_timeout_secs = 0;
        assert_eq!(koi_timeout_for_todo(&koi, 0, 600), 600);
    }

    #[test]
    fn null_sink_is_send_sync() {
        fn assert_send_sync<T: Send + Sync>() {}
        assert_send_sync::<NullPoolEventSink>();
    }

    #[test]
    fn source_type_buckets() {
        assert_eq!(todo_source_type("piscis"), "piscis");
        assert_eq!(todo_source_type("user"), "user");
        assert_eq!(todo_source_type("system"), "system");
        assert_eq!(todo_source_type("koi-alpha"), "koi");
    }

    fn test_koi(id: &str, name: &str, status: &str) -> KoiDefinition {
        KoiDefinition {
            id: id.into(),
            name: name.into(),
            role: "worker".into(),
            icon: "".into(),
            color: "".into(),
            system_prompt: "".into(),
            description: "".into(),
            status: status.into(),
            llm_provider_id: None,
            max_iterations: 0,
            task_timeout_secs: 0,
            created_at: Utc::now(),
            updated_at: Utc::now(),
        }
    }

    #[test]
    fn plain_mentions_do_not_dispatch_koi_turns() {
        let kois = vec![
            test_koi("a", "Alpha", "idle"),
            test_koi("b", "Beta", "idle"),
        ];

        assert!(parse_mention_targets(&kois, "piscis", "@all 请同步一下").is_empty());
        assert!(parse_mention_targets(&kois, "piscis", "@Alpha 看一下").is_empty());
    }

    #[test]
    fn piscis_delegated_mention_is_detected() {
        let kois: Vec<KoiDefinition> = vec![
            test_koi("a", "Alpha", "idle"),
            test_koi("b", "Beta", "idle"),
        ];
        // @!Piscis should NOT be returned by parse_mention_targets
        // (Piscis is not a Koi; it is handled separately in handle_mention).
        let targets = parse_mention_targets(&kois, "user", "@!Piscis 帮我做报告");
        assert!(
            targets.is_empty(),
            "@!Piscis should not appear in Koi-iteration targets"
        );
        // But has_live_delegated_mention detects it directly.
        assert!(has_live_delegated_mention("@!Piscis 帮我做报告", "Piscis"));
        assert!(has_live_delegated_mention("@!piscis do task", "Piscis"));
        assert!(!has_live_delegated_mention("@Piscis chat", "Piscis"));
    }

    #[test]
    fn delegated_mentions_dispatch_only_targeted_kois() {
        let kois = vec![
            test_koi("a", "Alpha", "idle"),
            test_koi("b", "Beta", "offline"),
            test_koi("c", "Gamma", "busy"),
        ];

        let one = parse_mention_targets(&kois, "piscis", "@!Alpha 请实现");
        assert_eq!(one.len(), 1);
        assert_eq!(one[0].koi.id, "a");

        let all = parse_mention_targets(&kois, "piscis", "@!all 请分工");
        let ids: Vec<&str> = all.iter().map(|target| target.koi.id.as_str()).collect();
        assert_eq!(ids, vec!["a", "c"]);
    }

    #[test]
    fn delegated_mentions_only_dispatch_when_live_at_line_start() {
        let kois = vec![
            test_koi("a", "Alpha", "idle"),
            test_koi("b", "Beta", "idle"),
        ];

        let future_plan = parse_mention_targets(
            &kois,
            "piscis",
            "@!Alpha implement the module. When done, hand off review to @!Beta.",
        );
        let ids: Vec<&str> = future_plan
            .iter()
            .map(|target| target.koi.id.as_str())
            .collect();
        assert_eq!(
            ids,
            vec!["a"],
            "future delegated mentions embedded in prose must not wake downstream Kois early"
        );

        let multiline =
            parse_mention_targets(&kois, "piscis", "Context first\n  @!Beta: review it");
        let ids: Vec<&str> = multiline
            .iter()
            .map(|target| target.koi.id.as_str())
            .collect();
        assert_eq!(ids, vec!["b"]);
    }

    #[test]
    fn board_reconciled_treats_blocked_waiter_exit_as_terminal() {
        assert!(is_todo_board_reconciled("blocked"));
        assert!(is_todo_board_reconciled("cancelled"));
        assert!(is_todo_board_reconciled("done"));
        assert!(is_todo_board_reconciled("needs_review"));
        assert!(!is_todo_board_reconciled("in_progress"));
        assert!(!is_todo_board_reconciled("todo"));
    }

    // ─── transient-failure auto retry ─────────────────────────────────

    struct NoopSubagent;

    #[async_trait::async_trait]
    impl SubagentRuntime for NoopSubagent {
        async fn spawn_koi_turn(
            &self,
            _request: KoiTurnRequest,
        ) -> anyhow::Result<piscis_core::host::KoiTurnHandle> {
            anyhow::bail!("noop subagent must not be dispatched in this test")
        }
        async fn cancel_koi_turn(
            &self,
            _handle: &piscis_core::host::KoiTurnHandle,
        ) -> anyhow::Result<()> {
            Ok(())
        }
        async fn wait_koi_turn(
            &self,
            _handle: &piscis_core::host::KoiTurnHandle,
        ) -> anyhow::Result<KoiTurnOutcome> {
            anyhow::bail!("noop subagent must not be dispatched in this test")
        }
    }

    fn retry_test_store() -> (PoolStore, KoiDefinition, KoiTodo) {
        let db = crate::store::db::Database::open_in_memory().unwrap();
        db.upsert_koi_with_id("koi-r", "RetryKoi").unwrap();
        let todo = db
            .create_koi_todo("koi-r", "retry me", "", "medium", "piscis", None, "pool", None, 600)
            .unwrap();
        db.claim_koi_todo(&todo.id, "koi-r").unwrap();
        let koi = db.get_koi("koi-r").unwrap().unwrap();
        let todo = db.get_koi_todo(&todo.id).unwrap().unwrap();
        (PoolStore::new(std::sync::Arc::new(tokio::sync::Mutex::new(db))), koi, todo)
    }

    #[tokio::test]
    async fn transient_failure_requeues_with_backoff() {
        let (store, koi, todo) = retry_test_store();
        record_turn_outcome(
            &store,
            &NullPoolEventSink,
            None,
            &koi,
            &todo,
            None,
            false,
            "Koi 'RetryKoi' timed out after 600 seconds on task: retry me",
            2,
        )
        .await
        .unwrap();
        let after = store
            .read(|db| Ok(db.get_koi_todo(&todo.id).unwrap().unwrap()))
            .await
            .unwrap();
        assert_eq!(after.status, "todo");
        assert_eq!(after.retry_count, 1);
        assert!(after.claimed_by.is_none());
        assert!(after.next_retry_at.is_some_and(|at| at > Utc::now()));
    }

    #[tokio::test]
    async fn permanent_failure_still_blocks() {
        let (store, koi, todo) = retry_test_store();
        record_turn_outcome(
            &store,
            &NullPoolEventSink,
            None,
            &koi,
            &todo,
            None,
            false,
            "OpenAI API error 401 Unauthorized: invalid api key",
            2,
        )
        .await
        .unwrap();
        let after = store
            .read(|db| Ok(db.get_koi_todo(&todo.id).unwrap().unwrap()))
            .await
            .unwrap();
        assert_eq!(after.status, "blocked");
        assert_eq!(after.retry_count, 0);
    }

    #[tokio::test]
    async fn retry_budget_exhaustion_blocks() {
        let (store, koi, mut todo) = retry_test_store();
        todo.retry_count = 2;
        record_turn_outcome(
            &store,
            &NullPoolEventSink,
            None,
            &koi,
            &todo,
            None,
            false,
            "connection reset by peer",
            2,
        )
        .await
        .unwrap();
        let after = store
            .read(|db| Ok(db.get_koi_todo(&todo.id).unwrap().unwrap()))
            .await
            .unwrap();
        assert_eq!(after.status, "blocked");
    }

    #[tokio::test]
    async fn watchdog_refuses_unconditional_reset() {
        let (store, _koi, todo) = retry_test_store();
        // todo is in_progress and fresh; a 0-threshold reset must NOT touch it.
        let (kois, todos) = watchdog_recover(&store, 0).await;
        assert_eq!((kois, todos), (0, 0));
        let after = store
            .read(|db| Ok(db.get_koi_todo(&todo.id).unwrap().unwrap()))
            .await
            .unwrap();
        assert_eq!(after.status, "in_progress");
    }

    #[tokio::test]
    async fn backoff_window_delays_redispatch() {
        let (store, _koi, todo) = retry_test_store();
        let future = Utc::now() + chrono::Duration::seconds(3600);
        store
            .write(|db| Ok(db.schedule_koi_todo_retry(&todo.id, "timeout", future).unwrap()))
            .await
            .unwrap();
        let cfg = CoordinatorConfig::default();
        let activated = activate_pending_todos(
            &store,
            Arc::new(NullPoolEventSink),
            Arc::new(NoopSubagent),
            &cfg,
            None,
        )
        .await
        .unwrap();
        assert_eq!(activated, 0, "todo inside its backoff window must not dispatch");
        let after = store
            .read(|db| Ok(db.get_koi_todo(&todo.id).unwrap().unwrap()))
            .await
            .unwrap();
        assert_eq!(after.status, "todo");
        assert_eq!(after.retry_count, 1);
    }
}
