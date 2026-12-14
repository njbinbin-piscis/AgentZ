//! Cross-platform Unix (Linux / macOS) command & sandbox runner for `shell` and `code_run`.
//!
//! Mirrors the 3-tier `SandboxMode` semantics of `proc_windows_sandbox.rs`:
//! - `SandboxMode::Isolated` (`strict`):
//!   - Linux: `bwrap` (bubblewrap) with read-only `/`, writable `workspace_root` & `/tmp`,
//!     `--unshare-net`, `--die-with-parent`, `--new-session`. Fails closed if `bwrap` is absent.
//!   - macOS: `/usr/bin/sandbox-exec` Seatbelt profile with `(deny network*)`, `(deny file-write*)`,
//!     and writes permitted only inside `workspace_root` and `/tmp`. Fails closed if unavailable.
//! - `SandboxMode::Networked` (`balanced`, default):
//!   - Runs as the current user with network/loopback access, `cwd` pinned inside `workspace_root`,
//!     in an isolated session (`setsid`) so timeout/cancellation reaps the whole process group
//!     (`killpg`) and foreground timeouts can hand off to the `BackgroundRegistry`.
//! - `SandboxMode::Disabled` (`dev`):
//!   - No OS sandbox (`bwrap`/`sandbox-exec` not used), `cwd` unrestricted, runs directly as the
//!     current user with process-group cleanup on cancel/timeout.

use std::ffi::OsString;
use std::path::{Path, PathBuf};

/// Build Linux `bwrap` arguments for `strict` mode (`SandboxMode::Isolated`).
/// Kept platform-independent so unit tests can validate the exact sandbox boundary on any OS.
pub fn build_linux_bwrap_args(
    workspace_root: &Path,
    cwd: &Path,
    shell_program: &str,
    command: &str,
) -> Vec<OsString> {
    let ws = workspace_root.as_os_str().to_os_string();
    let cwd_os = cwd.as_os_str().to_os_string();
    vec![
        OsString::from("--ro-bind"),
        OsString::from("/"),
        OsString::from("/"),
        OsString::from("--dev"),
        OsString::from("/dev"),
        OsString::from("--proc"),
        OsString::from("/proc"),
        OsString::from("--tmpfs"),
        OsString::from("/tmp"),
        OsString::from("--bind"),
        ws.clone(),
        ws,
        OsString::from("--chdir"),
        cwd_os,
        OsString::from("--unshare-net"),
        OsString::from("--die-with-parent"),
        OsString::from("--new-session"),
        OsString::from("--"),
        OsString::from(shell_program),
        OsString::from("-c"),
        OsString::from(command),
    ]
}

fn escape_sbpl_string(raw: &str) -> String {
    raw.replace('\\', "\\\\").replace('"', "\\\"")
}

/// Build macOS Seatbelt (`.sb`) policy for `strict` mode (`SandboxMode::Isolated`).
pub fn build_macos_seatbelt_profile(workspace_root: &Path) -> String {
    let ws = escape_sbpl_string(&workspace_root.to_string_lossy());
    format!(
        "(version 1)\n\
         (allow default)\n\
         (deny network*)\n\
         (deny file-write*)\n\
         (allow file-write* (subpath \"{ws}\") (subpath \"/private/tmp\") (subpath \"/tmp\") (literal \"/dev/null\"))\n"
    )
}

/// Locate a binary on `PATH` (or absolute path).
pub fn find_executable_in_path(name: &str) -> Option<PathBuf> {
    let direct = Path::new(name);
    if direct.is_absolute() && direct.is_file() {
        return Some(direct.to_path_buf());
    }
    let path_var = std::env::var_os("PATH")?;
    for dir in std::env::split_paths(&path_var) {
        let candidate = dir.join(name);
        if candidate.is_file() {
            return Some(candidate);
        }
    }
    None
}

#[cfg(unix)]
mod runner {
    use super::*;
    use anyhow::{bail, Result};
    use crate::agent::tool::SandboxMode;
    use crate::background::{BackgroundRegistry, BgEntry, BgOutcome, BgSpec};
    use std::io::Read;
    use std::os::unix::process::CommandExt;
    use std::process::{Command, Stdio};
    use std::sync::atomic::{AtomicBool, Ordering};
    use std::sync::{Arc, Mutex};
    use std::time::{Duration, Instant};

    #[derive(Debug)]
    pub struct UnixCommandOutput {
        pub exit_code: i32,
        pub stdout: Vec<u8>,
        pub stderr: Vec<u8>,
        pub timed_out: bool,
        pub cancelled: bool,
        pub stdout_total_bytes: u64,
        pub stderr_total_bytes: u64,
    }

    impl UnixCommandOutput {
        pub fn recovery_report(
            &self,
            operation_id: String,
        ) -> Result<crate::tool_recovery::RecoveryReport> {
            crate::tool_recovery::RecoveryReport::confirmed_result(
                operation_id,
                self.exit_code,
                self.timed_out,
                self.cancelled,
                self.stdout_total_bytes,
                self.stdout.len() as u64,
                self.stderr_total_bytes,
                self.stderr.len() as u64,
            )
            .map_err(anyhow::Error::msg)
        }
    }

    pub struct UnixManagedBackground {
        pub registry: Arc<BackgroundRegistry>,
        pub spec: BgSpec,
        pub detached: bool,
    }

    pub enum UnixManagedResult {
        Completed(UnixCommandOutput),
        Detached {
            entry: Arc<BgEntry>,
            stdout_so_far: Vec<u8>,
            stderr_so_far: Vec<u8>,
        },
    }

    fn libc_setsid() -> i32 {
        extern "C" {
            fn setsid() -> i32;
        }
        unsafe { setsid() }
    }

    fn libc_killpg(pgid: i32) {
        extern "C" {
            fn killpg(pgrp: i32, sig: i32) -> i32;
        }
        unsafe {
            killpg(pgid, 9);
        }
    }

    /// Construct the concrete `std::process::Command` for the requested `SandboxMode`.
    #[allow(clippy::disallowed_methods)]
    pub fn build_unix_command(
        shell_program: &str,
        command: &str,
        workspace_root: &Path,
        cwd: &Path,
        env_overrides: &[(OsString, OsString)],
        sandbox_mode: SandboxMode,
    ) -> Result<Command> {
        let mut cmd = match sandbox_mode {
            SandboxMode::Isolated => {
                #[cfg(target_os = "linux")]
                {
                    let Some(bwrap) = find_executable_in_path("bwrap") else {
                        bail!(
                            "Strict mode requires Linux bubblewrap (`bwrap`), which was not found in PATH. \
                             Install bubblewrap (e.g. `sudo apt install bubblewrap`) or switch Settings → Security level to `balanced` or `dev`."
                        );
                    };
                    let mut c = Command::new(bwrap);
                    c.args(build_linux_bwrap_args(
                        workspace_root,
                        cwd,
                        shell_program,
                        command,
                    ));
                    c.current_dir(cwd);
                    c
                }
                #[cfg(target_os = "macos")]
                {
                    let sandbox_exec = Path::new("/usr/bin/sandbox-exec");
                    if !sandbox_exec.is_file() {
                        bail!(
                            "Strict mode requires macOS `/usr/bin/sandbox-exec`, which is unavailable. \
                             Switch Settings → Security level to `balanced` or `dev`."
                        );
                    }
                    let profile = build_macos_seatbelt_profile(workspace_root);
                    let mut c = Command::new(sandbox_exec);
                    c.arg("-p")
                        .arg(profile)
                        .arg(shell_program)
                        .arg("-c")
                        .arg(command)
                        .current_dir(cwd);
                    c
                }
                #[cfg(not(any(target_os = "linux", target_os = "macos")))]
                {
                    let _ = (shell_program, command, workspace_root, cwd);
                    bail!(
                        "Strict mode operating-system containment is unavailable on this Unix target. \
                         Switch Settings → Security level to `balanced` or `dev`."
                    );
                }
            }
            SandboxMode::Networked | SandboxMode::Disabled => {
                let mut c = Command::new(shell_program);
                c.arg("-c").arg(command).current_dir(cwd);
                c
            }
        };

        for (k, v) in env_overrides {
            cmd.env(k, v);
        }
        Ok(cmd)
    }

    struct CaptureBuffer {
        bytes: Vec<u8>,
        total: u64,
        limit: usize,
    }

    impl CaptureBuffer {
        fn new(limit: usize) -> Self {
            Self {
                bytes: Vec::new(),
                total: 0,
                limit,
            }
        }

        fn push(&mut self, chunk: &[u8]) {
            self.total = self.total.saturating_add(chunk.len() as u64);
            if self.bytes.len() < self.limit {
                let remaining = self.limit - self.bytes.len();
                let take = remaining.min(chunk.len());
                self.bytes.extend_from_slice(&chunk[..take]);
            }
        }
    }

    /// Run a Unix command with process-group isolation (`setsid`/`killpg`),
    /// bounded output capture, cooperative cancellation, and optional
    /// timeout-to-background handoff.
    #[allow(clippy::too_many_arguments)]
    pub fn run_unix_command_managed(
        shell_program: &str,
        command: &str,
        workspace_root: &Path,
        cwd: &Path,
        timeout: Duration,
        cancel: Arc<AtomicBool>,
        env_overrides: &[(OsString, OsString)],
        max_output_bytes: usize,
        sandbox_mode: SandboxMode,
        mut managed: Option<UnixManagedBackground>,
    ) -> Result<UnixManagedResult> {
        let mut cmd = build_unix_command(
            shell_program,
            command,
            workspace_root,
            cwd,
            env_overrides,
            sandbox_mode,
        )?;

        // If caller explicitly requested detached background execution, delegate directly
        // to BackgroundRegistry with the already-configured (sandboxed or unsandboxed) Command.
        if let Some(bg) = managed.as_ref() {
            if bg.detached {
                let entry = crate::tools::background_process::spawn_command_detached(
                    &bg.registry,
                    bg.spec.clone(),
                    cmd,
                )
                .map_err(anyhow::Error::msg)?;
                return Ok(UnixManagedResult::Detached {
                    entry,
                    stdout_so_far: Vec::new(),
                    stderr_so_far: Vec::new(),
                });
            }
        }

        cmd.stdin(Stdio::null())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped());
        unsafe {
            cmd.pre_exec(|| {
                if libc_setsid() == -1 {
                    return Err(std::io::Error::last_os_error());
                }
                Ok(())
            });
        }

        let mut child = cmd.spawn()?;
        let pid = child.id();

        let out_buf = Arc::new(Mutex::new(CaptureBuffer::new(max_output_bytes)));
        let err_buf = Arc::new(Mutex::new(CaptureBuffer::new(max_output_bytes)));
        // Optional stream mirror targets attached if this process is promoted to background on timeout.
        let promoted_entry: Arc<Mutex<Option<Arc<BgEntry>>>> = Arc::new(Mutex::new(None));

        let mut out_thread = child.stdout.take().map(|mut pipe| {
            let cap = Arc::clone(&out_buf);
            let promoted = Arc::clone(&promoted_entry);
            std::thread::spawn(move || {
                let mut buf = [0u8; 8192];
                loop {
                    match pipe.read(&mut buf) {
                        Ok(0) | Err(_) => break,
                        Ok(n) => {
                            let slice = &buf[..n];
                            if let Ok(mut guard) = cap.lock() {
                                guard.push(slice);
                            }
                            if let Ok(guard) = promoted.lock() {
                                if let Some(entry) = guard.as_ref() {
                                    entry.stdout.append(slice);
                                }
                            }
                        }
                    }
                }
            })
        });

        let mut err_thread = child.stderr.take().map(|mut pipe| {
            let cap = Arc::clone(&err_buf);
            let promoted = Arc::clone(&promoted_entry);
            std::thread::spawn(move || {
                let mut buf = [0u8; 8192];
                loop {
                    match pipe.read(&mut buf) {
                        Ok(0) | Err(_) => break,
                        Ok(n) => {
                            let slice = &buf[..n];
                            if let Ok(mut guard) = cap.lock() {
                                guard.push(slice);
                            }
                            if let Ok(guard) = promoted.lock() {
                                if let Some(entry) = guard.as_ref() {
                                    entry.stderr.append(slice);
                                }
                            }
                        }
                    }
                }
            })
        });

        let started = Instant::now();
        let mut timed_out = false;
        let mut cancelled = false;
        let mut exit_code: i32 = -1;

        loop {
            if cancel.load(Ordering::Relaxed) {
                cancelled = true;
                libc_killpg(pid as i32);
                let _ = child.kill();
                let _ = child.wait();
                break;
            }
            match child.try_wait() {
                Ok(Some(status)) => {
                    exit_code = status.code().unwrap_or(-1);
                    break;
                }
                Ok(None) => {
                    if started.elapsed() >= timeout {
                        // Foreground timeout: if BackgroundRegistry is configured, promote the
                        // still-running process instead of killing it (matches Windows behavior).
                        if let Some(bg) = managed.take() {
                            if let Ok(entry) = bg.registry.create(bg.spec) {
                                entry.set_pid(pid);
                                let stdout_so_far = out_buf
                                    .lock()
                                    .map(|g| g.bytes.clone())
                                    .unwrap_or_default();
                                let stderr_so_far = err_buf
                                    .lock()
                                    .map(|g| g.bytes.clone())
                                    .unwrap_or_default();
                                if !stdout_so_far.is_empty() {
                                    entry.stdout.append(&stdout_so_far);
                                }
                                if !stderr_so_far.is_empty() {
                                    entry.stderr.append(&stderr_so_far);
                                }
                                if let Ok(mut slot) = promoted_entry.lock() {
                                    *slot = Some(entry.clone());
                                }
                                let bg_out_thread = out_thread.take();
                                let bg_err_thread = err_thread.take();
                                let reg = bg.registry.clone();
                                bg.registry.spawn_exec(entry.clone(), move |e| {
                                    let bg_started = Instant::now();
                                    let outcome = loop {
                                        if e.is_killed() {
                                            libc_killpg(pid as i32);
                                            let _ = child.kill();
                                            let _ = child.wait();
                                            break BgOutcome::Exited(130);
                                        }
                                        if bg_started.elapsed() >= e.max_runtime {
                                            libc_killpg(pid as i32);
                                            let _ = child.kill();
                                            let _ = child.wait();
                                            break BgOutcome::Failed(format!(
                                                "background task exceeded max runtime ({}s)",
                                                e.max_runtime.as_secs()
                                            ));
                                        }
                                        reg.probe_ready(&e);
                                        match child.try_wait() {
                                            Ok(Some(st)) => {
                                                break BgOutcome::Exited(st.code().unwrap_or(-1))
                                            }
                                            Ok(None) => {
                                                std::thread::sleep(Duration::from_millis(100))
                                            }
                                            Err(err) => {
                                                break BgOutcome::Failed(format!(
                                                    "wait failed: {err}"
                                                ))
                                            }
                                        }
                                    };
                                    let drain_deadline = Instant::now() + Duration::from_secs(5);
                                    for t in [bg_out_thread, bg_err_thread].into_iter().flatten() {
                                        while !t.is_finished() && Instant::now() < drain_deadline {
                                            std::thread::sleep(Duration::from_millis(50));
                                        }
                                        if t.is_finished() {
                                            let _ = t.join();
                                        }
                                    }
                                    outcome
                                });
                                return Ok(UnixManagedResult::Detached {
                                    entry,
                                    stdout_so_far,
                                    stderr_so_far,
                                });
                            }
                        }
                        timed_out = true;
                        libc_killpg(pid as i32);
                        let _ = child.kill();
                        let _ = child.wait();
                        break;
                    }
                    std::thread::sleep(Duration::from_millis(25));
                }
                Err(e) => {
                    libc_killpg(pid as i32);
                    let _ = child.kill();
                    let _ = child.wait();
                    bail!("wait failed: {e}");
                }
            }
        }

        // Always terminate any lingering grandchildren in the process group on exit.
        libc_killpg(pid as i32);

        let drain_deadline = Instant::now() + Duration::from_secs(2);
        for t in [out_thread, err_thread].into_iter().flatten() {
            while !t.is_finished() && Instant::now() < drain_deadline {
                std::thread::sleep(Duration::from_millis(20));
            }
            if t.is_finished() {
                let _ = t.join();
            }
        }

        let (stdout, stdout_total_bytes) = out_buf
            .lock()
            .map(|g| (g.bytes.clone(), g.total))
            .unwrap_or_default();
        let (stderr, stderr_total_bytes) = err_buf
            .lock()
            .map(|g| (g.bytes.clone(), g.total))
            .unwrap_or_default();

        Ok(UnixManagedResult::Completed(UnixCommandOutput {
            exit_code,
            stdout,
            stderr,
            timed_out,
            cancelled,
            stdout_total_bytes,
            stderr_total_bytes,
        }))
    }
}

#[cfg(unix)]
pub use runner::{
    build_unix_command, run_unix_command_managed, UnixCommandOutput, UnixManagedBackground,
    UnixManagedResult,
};

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn linux_bwrap_args_enforce_ro_root_workspace_bind_and_no_net() {
        let ws = Path::new("/home/dev/project");
        let cwd = Path::new("/home/dev/project/src");
        let args: Vec<String> = build_linux_bwrap_args(ws, cwd, "/bin/sh", "echo hi")
            .into_iter()
            .map(|s| s.to_string_lossy().into_owned())
            .collect();
        assert!(args.windows(3).any(|w| w == ["--ro-bind", "/", "/"]));
        assert!(args
            .windows(3)
            .any(|w| w == ["--bind", "/home/dev/project", "/home/dev/project"]));
        assert!(args.contains(&"--unshare-net".to_string()));
        assert!(args.contains(&"--die-with-parent".to_string()));
        assert!(args.ends_with(&["/bin/sh".into(), "-c".into(), "echo hi".into()]));
    }

    #[test]
    fn macos_seatbelt_profile_denies_network_and_restricts_writes_to_workspace() {
        let profile = build_macos_seatbelt_profile(Path::new("/Users/dev/project"));
        assert!(profile.contains("(deny network*)"));
        assert!(profile.contains("(deny file-write*)"));
        assert!(profile.contains("(subpath \"/Users/dev/project\")"));
    }
}
