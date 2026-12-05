//! Attempt ledger, stale-attempt check, circuit breaker, ask round trip and stale-base guard.

use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex as StdMutex};

use piscis_core::host::{KoiTurnExit, KoiTurnRequest, PoolEvent, PoolEventSink};
use piscis_kernel::pool::coordinator::{
    answer_todo_question, execute_todo_turn, CoordinatorConfig, ExecuteTodoArgs, WorktreeLifetime,
    WorktreeOptions,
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

fn git(dir: &Path, args: &[&str]) -> String {
    let out = std::process::Command::new("git")
        .args(args)
        .current_dir(dir)
        .output()
        .expect("git");
    assert!(out.status.success(), "git {args:?}: {}", String::from_utf8_lossy(&out.stderr));
    String::from_utf8_lossy(&out.stdout).trim().to_string()
}

#[derive(Clone, Copy)]
enum Mode {
    Done,
    Crash,
}

struct Fixture {
    _tmp: tempfile::TempDir,
    proj: PathBuf,
    store: PoolStore,
    todo_id: String,
    requests: Arc<StdMutex<Vec<KoiTurnRequest>>>,
    mode: Arc<StdMutex<Mode>>,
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
    store.set_worktree_options(WorktreeOptions {
        lifetime: WorktreeLifetime::PerTodo,
        ..Default::default()
    });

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
            name: "att".into(),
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

    let requests: Arc<StdMutex<Vec<KoiTurnRequest>>> = Arc::new(StdMutex::new(Vec::new()));
    let mode = Arc::new(StdMutex::new(Mode::Done));
    let (rq, md) = (requests.clone(), mode.clone());
    let subagent = Arc::new(StubSubagentRuntime::new(move |req| {
        rq.lock().unwrap().push(req.clone());
        match *md.lock().unwrap() {
            Mode::Done => StubOutcome::Completed("done".into()),
            Mode::Crash => StubOutcome::Explicit {
                exit_kind: KoiTurnExit::Crashed,
                response_text: String::new(),
                error: Some("connection reset by peer".into()),
            },
        }
    })) as Arc<dyn piscis_core::host::SubagentRuntime>;

    Fixture { _tmp: tmp, proj, store, todo_id: todo.id, requests, mode, subagent }
}

impl Fixture {
    async fn run_turn(&self, context: Option<String>) -> piscis_kernel::pool::coordinator::KoiExecResult {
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
            &CoordinatorConfig { max_auto_retries: 10, ..CoordinatorConfig::default() },
            ExecuteTodoArgs {
                koi_id: "koi-alpha".into(),
                todo_id: self.todo_id.clone(),
                assign_msg_id: None,
                session_id: format!("koi_task_koi-alpha_{short}"),
                extra_tool_profile: Vec::new(),
                extra_system_context: context,
            },
        )
        .await
        .unwrap()
    }

    async fn attempts(&self) -> Vec<piscis_core::models::TodoAttempt> {
        let id = self.todo_id.clone();
        self.store.read(move |db| db.list_todo_attempts(&id)).await.unwrap()
    }

    async fn status(&self) -> String {
        let id = self.todo_id.clone();
        self.store.read(move |db| db.get_koi_todo(&id)).await.unwrap().unwrap().status
    }

    fn caller(&self) -> CallerContext<'static> {
        CallerContext {
            memory_owner_id: "koi-alpha",
            session_id: "s2",
            session_source: Some("test"),
            pool_session_id: None,
            cancel: None,
        }
    }
}

#[tokio::test]
async fn every_turn_writes_one_attempt_and_the_prompt_names_it() {
    let f = fixture().await;
    f.run_turn(None).await;
    f.run_turn(None).await;
    let attempts = f.attempts().await;
    assert_eq!(attempts.len(), 2);
    assert!(attempts.iter().all(|a| a.outcome.as_deref() == Some("completed")), "{attempts:?}");
    assert!(attempts[0].branch.as_deref().is_some_and(|b| b.starts_with("koi/")));
    assert!(attempts[0].base_sha.is_some());
    let prompt = f.requests.lock().unwrap()[1].user_prompt.clone();
    assert!(prompt.contains(&attempts[1].id), "prompt must carry the attempt id");
}

#[tokio::test]
async fn completion_with_a_stale_attempt_is_rejected_and_a_missing_one_is_accepted() {
    let f = fixture().await;
    let id = f.todo_id.clone();
    let first = f
        .store
        .write(move |db| db.start_todo_attempt(&id, "koi-alpha", "s", None, None))
        .await
        .unwrap();
    let id = f.todo_id.clone();
    let second = f
        .store
        .write(move |db| db.start_todo_attempt(&id, "koi-alpha", "s", None, None))
        .await
        .unwrap();
    assert_ne!(first, second);
    let id = f.todo_id.clone();
    f.store
        .write(move |db| db.update_koi_todo(&id, None, None, Some("in_progress"), None))
        .await
        .unwrap();

    let stale = services::complete_todo_with(
        &f.store,
        &Sink,
        &f.caller(),
        &f.todo_id,
        "did it",
        services::CompleteTodoOptions { attempt_id: Some(first.clone()), files_modified: vec![] },
    )
    .await;
    assert!(stale.unwrap_err().to_string().contains("Stale attempt"));
    assert_eq!(f.status().await, "in_progress", "a stale report must not close the todo");

    let unknown = services::complete_todo_with(
        &f.store,
        &Sink,
        &f.caller(),
        &f.todo_id,
        "did it",
        services::CompleteTodoOptions { attempt_id: Some("nope".into()), files_modified: vec![] },
    )
    .await;
    assert!(unknown.unwrap_err().to_string().contains("attempt"));
    assert_eq!(f.status().await, "in_progress");

    services::complete_todo_with(
        &f.store,
        &Sink,
        &f.caller(),
        &f.todo_id,
        "did it",
        services::CompleteTodoOptions {
            attempt_id: Some(second.clone()),
            files_modified: vec!["a.txt".into()],
        },
    )
    .await
    .unwrap();
    assert_eq!(f.status().await, "done");
    let attempts = f.attempts().await;
    let reported = attempts.iter().find(|a| a.id == second).unwrap();
    assert_eq!(reported.summary.as_deref(), Some("did it"));
    assert_eq!(reported.files_modified, vec!["a.txt".to_string()]);

    // No attempt id at all behaves as before.
    let id = f.todo_id.clone();
    f.store
        .write(move |db| db.update_koi_todo(&id, None, None, Some("in_progress"), None))
        .await
        .unwrap();
    services::complete_todo(&f.store, &Sink, &f.caller(), &f.todo_id, "again").await.unwrap();
}

#[tokio::test]
async fn three_infrastructure_failures_in_a_row_block_the_todo() {
    let f = fixture().await;
    *f.mode.lock().unwrap() = Mode::Crash;
    f.run_turn(None).await;
    f.run_turn(None).await;
    assert_ne!(f.status().await, "blocked", "two failures are still retried");
    // A turn that finishes resets the streak.
    *f.mode.lock().unwrap() = Mode::Done;
    f.run_turn(None).await;
    *f.mode.lock().unwrap() = Mode::Crash;
    f.run_turn(None).await;
    f.run_turn(None).await;
    assert_ne!(f.status().await, "blocked");
    f.run_turn(None).await;
    assert_eq!(f.status().await, "blocked");
    let attempts = f.attempts().await;
    assert_eq!(attempts.last().unwrap().failure_count, 3);
    assert_eq!(attempts.last().unwrap().outcome.as_deref(), Some("crashed"));
}

#[tokio::test]
async fn ask_blocks_the_todo_and_the_answer_resumes_the_member_with_it() {
    let f = fixture().await;
    f.run_turn(None).await; // attempt 1
    let id = f.todo_id.clone();
    f.store
        .write(move |db| db.update_koi_todo(&id, None, None, Some("in_progress"), None))
        .await
        .unwrap();
    services::ask_todo(
        &f.store,
        &Sink,
        &f.caller(),
        &f.todo_id,
        "Which database?",
        &["sqlite".to_string(), "postgres".to_string()],
    )
    .await
    .unwrap();
    assert_eq!(f.status().await, "blocked");
    let id = f.todo_id.clone();
    let q = f
        .store
        .read(move |db| db.latest_todo_message(&id, "task_question"))
        .await
        .unwrap()
        .unwrap();
    assert!(q.metadata.contains("postgres"));

    let before = f.requests.lock().unwrap().len();
    answer_todo_question(
        &f.store,
        Arc::new(Sink),
        f.subagent.clone(),
        &CoordinatorConfig { max_auto_retries: 0, ..CoordinatorConfig::default() },
        &f.todo_id,
        "sqlite",
        "user",
    )
    .await
    .unwrap();
    // The resumed turn runs in the background.
    for _ in 0..100 {
        if f.requests.lock().unwrap().len() > before {
            break;
        }
        tokio::time::sleep(std::time::Duration::from_millis(50)).await;
    }
    let reqs = f.requests.lock().unwrap();
    assert!(reqs.len() > before, "the member was resumed");
    let ctx = reqs.last().unwrap().extra_system_context.clone().unwrap_or_default();
    assert!(ctx.contains("sqlite") && ctx.contains("Which database?"), "{ctx}");
}

#[tokio::test]
async fn stale_base_guard_blocks_far_behind_branches_and_warns_closer_ones() {
    let f = fixture().await;
    f.store.set_worktree_options(WorktreeOptions {
        lifetime: WorktreeLifetime::PerTodo,
        stale_base_threshold: Some(3),
        ..Default::default()
    });
    f.run_turn(None).await; // creates the worktree at the current HEAD
    for n in 1..=2 {
        std::fs::write(f.proj.join("a.txt"), format!("v{n}\n")).unwrap();
        git(&f.proj, &["commit", "-qam", &format!("main change {n}")]);
    }
    let before = f.requests.lock().unwrap().len();
    f.run_turn(None).await;
    let prompt = f.requests.lock().unwrap()[before].user_prompt.clone();
    assert!(prompt.contains("2 new commit"), "{prompt}");
    assert!(prompt.contains("main change 2"));

    std::fs::write(f.proj.join("a.txt"), "v3\n").unwrap();
    git(&f.proj, &["commit", "-qam", "main change 3"]);
    let before = f.requests.lock().unwrap().len();
    let res = f.run_turn(None).await;
    assert!(!res.success);
    assert_eq!(f.requests.lock().unwrap().len(), before, "no turn was started");
    assert_eq!(f.status().await, "blocked");
}

/// An older database (no ledger tables) opens and gets them; a newer database opens under code
/// that does not know the tables because they are only ever added, never altered.
#[test]
fn old_database_gains_the_ledger_tables_on_open_and_keeps_its_data() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("piscis.db");
    {
        let db = Database::open(&path).unwrap();
        db.upsert_koi_with_id("koi-alpha", "Alpha").unwrap();
    }
    {
        let raw = rusqlite::Connection::open(&path).unwrap();
        raw.execute_batch("DROP TABLE todo_attempts; DROP TABLE todo_worktrees;").unwrap();
    }
    let db = Database::open(&path).unwrap();
    assert!(db.list_todo_attempts("none").unwrap().is_empty());
    assert!(db.get_todo_worktree("none").unwrap().is_none());
    let id = db.start_todo_attempt("t", "koi-alpha", "s", None, None).unwrap();
    assert_eq!(db.open_todo_attempt("t").unwrap().unwrap().id, id);
    // A second start supersedes the open one: at most one attempt is open per todo.
    let next = db.start_todo_attempt("t", "koi-alpha", "s", None, None).unwrap();
    let all = db.list_todo_attempts("t").unwrap();
    assert_eq!(all.len(), 2);
    assert_eq!(all[0].outcome.as_deref(), Some("superseded"));
    assert_eq!(db.open_todo_attempt("t").unwrap().unwrap().id, next);
}
