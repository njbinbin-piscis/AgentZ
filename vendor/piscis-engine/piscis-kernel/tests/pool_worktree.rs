//! Worktree lifecycle through the coordinator: reuse across turns, per-todo lifetime,
//! blocking when isolation is required, and never committing the user's own checkout.

use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex as StdMutex};

use piscis_core::host::{KoiTurnRequest, PoolEvent, PoolEventSink};
use piscis_kernel::pool::coordinator::{
    execute_todo_turn, release_todo_worktree, CoordinatorConfig, ExecuteTodoArgs,
    WorktreeLifetime, WorktreeOptions,
};
use piscis_kernel::pool::{
    services, store::PoolStore, CallerContext, CreatePoolArgs, StubOutcome, StubSubagentRuntime,
};
use piscis_kernel::store::Database;
use tokio::sync::Mutex;

#[derive(Default)]
struct Sink;
impl PoolEventSink for Sink {
    fn emit_pool(&self, _event: &PoolEvent) {}
}

fn git_ok() -> bool {
    std::process::Command::new("git")
        .arg("--version")
        .output()
        .map(|o| o.status.success())
        .unwrap_or(false)
}

fn git(dir: &Path, args: &[&str]) -> String {
    let out = std::process::Command::new("git")
        .args(args)
        .current_dir(dir)
        .output()
        .expect("git");
    assert!(out.status.success(), "git {args:?}: {}", String::from_utf8_lossy(&out.stderr));
    String::from_utf8_lossy(&out.stdout).trim().to_string()
}

struct Fixture {
    _tmp: tempfile::TempDir,
    proj: PathBuf,
    store: PoolStore,
    todo_id: String,
    requests: Arc<StdMutex<Vec<KoiTurnRequest>>>,
    subagent: Arc<dyn piscis_core::host::SubagentRuntime>,
}

async fn fixture() -> Fixture {
    let tmp = tempfile::tempdir().unwrap();
    let proj = tmp.path().join("proj");
    std::fs::create_dir_all(&proj).unwrap();
    git(&proj, &["init", "-q"]);
    git(&proj, &["config", "user.name", "t"]);
    git(&proj, &["config", "user.email", "t@t"]);
    std::fs::write(proj.join("a.txt"), "one\n").unwrap();
    git(&proj, &["add", "."]);
    git(&proj, &["commit", "-q", "-m", "init"]);

    let db = Database::open_in_memory().unwrap();
    db.upsert_koi_with_id("piscis", "Piscis").unwrap();
    db.upsert_koi_with_id("koi-alpha", "Alpha").unwrap();
    let store = PoolStore::new(Arc::new(Mutex::new(db)));

    let caller = CallerContext {
        memory_owner_id: "piscis",
        session_id: "s",
        session_source: Some("test"),
        pool_session_id: None,
        cancel: None,
    };
    let value = services::create_pool(
        &store,
        &Sink,
        &caller,
        CreatePoolArgs {
            name: "wt".into(),
            project_dir: Some(proj.to_string_lossy().to_string()),
            org_spec: None,
            task_timeout_secs: 0,
            origin_im_binding_key: None,
        },
    )
    .await
    .unwrap();
    let pool_id = value["pool"]["id"].as_str().unwrap().to_string();
    let p = pool_id.clone();
    let todo = store
        .write(move |db| {
            db.create_koi_todo("koi-alpha", "work", "", "medium", "piscis", Some(&p), "koi", None, 0)
        })
        .await
        .unwrap();

    // Each turn drops a file into the directory the member was given.
    let requests: Arc<StdMutex<Vec<KoiTurnRequest>>> = Arc::new(StdMutex::new(Vec::new()));
    let rq = requests.clone();
    let subagent = Arc::new(StubSubagentRuntime::new(move |req| {
        let n = {
            let mut g = rq.lock().unwrap();
            g.push(req.clone());
            g.len()
        };
        if let Some(ws) = &req.workspace {
            let _ = std::fs::write(Path::new(ws).join(format!("turn{n}.txt")), "x");
        }
        StubOutcome::Completed("done".into())
    })) as Arc<dyn piscis_core::host::SubagentRuntime>;

    Fixture { _tmp: tmp, proj, store, todo_id: todo.id, requests, subagent }
}

impl Fixture {
    async fn run_turn(&self) -> piscis_kernel::pool::coordinator::KoiExecResult {
        // A review "changes requested" puts the todo back on the board.
        let id = self.todo_id.clone();
        self.store
            .write(move |db| db.update_koi_todo(&id, None, None, Some("todo"), None))
            .await
            .unwrap();
        let short = &self.todo_id[..8.min(self.todo_id.len())];
        execute_todo_turn(
            &self.store,
            Arc::new(Sink),
            self.subagent.clone(),
            &CoordinatorConfig::default(),
            ExecuteTodoArgs {
                koi_id: "koi-alpha".into(),
                todo_id: self.todo_id.clone(),
                assign_msg_id: None,
                session_id: format!("koi_task_koi-alpha_{short}"),
                extra_tool_profile: Vec::new(),
                extra_system_context: None,
            },
        )
        .await
        .unwrap()
    }

    fn workspace_of(&self, turn: usize) -> PathBuf {
        PathBuf::from(self.requests.lock().unwrap()[turn].workspace.clone().unwrap())
    }
}

#[tokio::test]
async fn second_turn_on_the_same_todo_stays_isolated_and_keeps_earlier_work() {
    if !git_ok() {
        return;
    }
    let f = fixture().await;
    f.run_turn().await;
    f.run_turn().await;
    let (w1, w2) = (f.workspace_of(0), f.workspace_of(1));
    assert_ne!(w1, f.proj);
    assert_ne!(w2, f.proj, "the second turn must not fall back to the project directory");
    assert!(w2.to_string_lossy().contains(".koi-worktrees"));
    assert!(!f.proj.join("turn1.txt").exists(), "nothing leaked into the user's checkout");
    let branch = git(&f.proj, &["branch", "--list", "koi/*", "--format=%(refname:short)"]);
    let files = git(&f.proj, &["ls-tree", "-r", "--name-only", branch.lines().next().unwrap()]);
    assert!(files.contains("turn1.txt") && files.contains("turn2.txt"), "{files}");
    assert!(!w1.exists() && !w2.exists(), "per-turn cleanup now actually removes the directories");
}

#[tokio::test]
async fn per_todo_lifetime_keeps_the_worktree_and_release_removes_it() {
    if !git_ok() {
        return;
    }
    let f = fixture().await;
    let root = f._tmp.path().join("wt-root");
    f.store.set_worktree_options(WorktreeOptions {
        lifetime: WorktreeLifetime::PerTodo,
        root: Some(root.clone()),
        allow_fallback: false,
        ..Default::default()
    });
    f.run_turn().await;
    let first = f.workspace_of(0);
    assert!(first.starts_with(&root));
    assert!(first.exists(), "kept after the turn");
    assert!(first.join("turn1.txt").exists());

    f.run_turn().await;
    let second = f.workspace_of(1);
    assert_eq!(first, second, "the same directory is reused");
    assert!(second.join("turn1.txt").exists(), "earlier work is still there");

    let id = f.todo_id.clone();
    let rec = f.store.read(move |db| db.get_todo_worktree(&id)).await.unwrap().unwrap();
    assert!(rec.base_sha.is_some());
    assert!(rec.worktree_path.is_some());

    // Work was committed on the branch at the end of each turn.
    let branch = f
        .store
        .read({
            let id = f.todo_id.clone();
            move |db| Ok(db.get_koi_todo(&id)?.unwrap().git_branch)
        })
        .await
        .unwrap()
        .unwrap();
    let files = git(&f.proj, &["ls-tree", "-r", "--name-only", &branch]);
    assert!(files.contains("turn1.txt") && files.contains("turn2.txt"), "{files}");

    release_todo_worktree(&f.store, &f.todo_id, false).await.unwrap();
    assert!(!first.exists());
    let id = f.todo_id.clone();
    let rec = f.store.read(move |db| db.get_todo_worktree(&id)).await.unwrap().unwrap();
    assert!(rec.worktree_path.is_none());
    assert!(rec.base_sha.is_some(), "base facts survive for review diffs");
}

fn obstructed_root(f: &Fixture) -> PathBuf {
    // A file where the root directory should be: git cannot create worktrees there.
    let p = f._tmp.path().join("not-a-dir");
    std::fs::write(&p, "x").unwrap();
    p
}

#[tokio::test]
async fn failed_isolation_blocks_the_todo_when_fallback_is_off() {
    if !git_ok() {
        return;
    }
    let f = fixture().await;
    f.store.set_worktree_options(WorktreeOptions {
        lifetime: WorktreeLifetime::PerTodo,
        root: Some(obstructed_root(&f)),
        allow_fallback: false,
        ..Default::default()
    });
    let res = f.run_turn().await;
    assert!(!res.success);
    assert!(res.reply.contains("Isolated workspace unavailable"), "{}", res.reply);
    assert!(f.requests.lock().unwrap().is_empty(), "no member turn is started");
    let id = f.todo_id.clone();
    let todo = f.store.read(move |db| db.get_koi_todo(&id)).await.unwrap().unwrap();
    assert_eq!(todo.status, "blocked");
    assert!(todo.blocked_reason.unwrap_or_default().contains("Isolated workspace"));
}

#[tokio::test]
async fn fallback_runs_in_the_project_and_never_commits_the_users_changes() {
    if !git_ok() {
        return;
    }
    let f = fixture().await;
    f.store.set_worktree_options(WorktreeOptions {
        lifetime: WorktreeLifetime::PerTurn,
        root: Some(obstructed_root(&f)),
        allow_fallback: true,
        ..Default::default()
    });
    std::fs::write(f.proj.join("mine.txt"), "uncommitted").unwrap();
    let res = f.run_turn().await;
    assert!(res.exit_kind == piscis_core::host::KoiTurnExit::Completed);
    assert_eq!(f.workspace_of(0), f.proj);
    assert_eq!(git(&f.proj, &["rev-list", "--count", "HEAD"]), "1", "no commit was made");
    assert!(git(&f.proj, &["status", "--porcelain"]).contains("mine.txt"));
}
