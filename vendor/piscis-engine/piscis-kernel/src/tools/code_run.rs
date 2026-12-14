use super::output::extract_error_lines;
use crate::agent::tool::{Tool, ToolContext, ToolResult};
use anyhow::Result;
use async_trait::async_trait;
use serde_json::{json, Value};
use std::ffi::OsString;
#[cfg(windows)]
use std::path::PathBuf;
use std::time::{Duration, Instant};

const DEFAULT_TIMEOUT_SECS: u64 = 60;
const MAX_TIMEOUT_SECS: u64 = 300;
/// Keep head + tail of each stream; long build logs are rarely useful in full.
const MAX_STREAM_BYTES: usize = 64 * 1024; // 64 KB capture per stream (presentation truncates lower)

#[derive(Default)]
pub struct CodeRunTool {
    pub background_registry: Option<std::sync::Arc<crate::background::BackgroundRegistry>>,
}

#[async_trait]
impl Tool for CodeRunTool {
    fn name(&self) -> &str {
        "code_run"
    }

    fn description(&self) -> &str {
        #[cfg(windows)]
        return "Run commands on Windows. Network and isolation follow the user's security level in Settings: strict = Windows AppContainer with no network and filesystem limited to the workspace; balanced = current user with network, working directory pinned inside the workspace; dev = sandbox disabled, current user. The command is cmd.exe syntax, passed through unchanged with UTF-8 output: double quotes work as usual (python -c \"print('hi')\", node -e \"console.log(1)\"), && / || / & / | / > chain and redirect, %VAR% expands, ! is literal. For PowerShell syntax use the shell tool. Set cwd to the workspace root with \".\", not a drive-letter path. Examples: command=\"cargo test\", cwd=\".\" ; command=\"python main.py\", cwd=\".\" ; command=\"npm run build\", cwd=\".\".";

        #[cfg(not(windows))]
        "Run build, test, and script commands via /bin/sh. Network and isolation follow the user's security level in Settings: strict = OS sandbox (Linux bubblewrap / macOS Seatbelt) with no network and writes limited to workspace_root and /tmp; balanced = current user with network, working directory pinned inside workspace_root; dev = sandbox disabled, current user, working directory may leave workspace_root. Examples: command=\"cargo test\", cwd=\".\" ; command=\"python3 main.py\", cwd=\".\" ; command=\"npm run build\", cwd=\".\"."
    }

    fn input_schema(&self) -> Value {
        // The tool description is cfg-gated, and this schema is not. Keep the
        // Windows shell rules out of the string Linux and macOS models read.
        let command_description = if cfg!(windows) {
            "cmd.exe command, for example \"cargo test\", \"python main.py\", \"npm run build\". Not PowerShell: `$variables` and `@'` here-strings fail here; use the shell tool with interpreter powershell. Do not pass a file path to `python -m unittest`; use `python -m unittest discover -s <directory>` or `python <file.py>`."
        } else {
            "Command executed via /bin/sh, for example \"cargo test\", \"python3 main.py\", or \"npm run build\". Do not pass a file path to `python -m unittest`; use `python -m unittest discover -s <directory>` or `python <file.py>`."
        };
        json!({
            "type": "object",
            "properties": {
                "command": {
                    "type": "string",
                    "description": command_description
                },
                "cwd": {
                    "type": "string",
                    "description": "Working directory — should be the project root. Defaults to workspace_root."
                },
                "timeout_secs": {
                    "type": "integer",
                    "description": "Foreground timeout in seconds (default 60, max 300). On timeout the still-running command is moved to the background registry instead of being killed."
                },
                "background": {
                    "type": "boolean",
                    "description": "Start in the background registry and return immediately with a bg_id. Use for slow builds/tests and servers. Manage it with process_wait/process_output/process_kill. Output is captured automatically (process_output, and the user's background panel), so redirecting it to a file is usually unnecessary; redirect only when you need the file itself."
                },
                "service": {
                    "type": "boolean",
                    "description": "With background=true: a long-lived process (dev server, watcher). No runtime cap; it lives until killed, the session is deleted, or the app exits. Notified when ready (if ready_port/ready_log is set) and again only on unexpected exit."
                },
                "notify_on": {
                    "type": "string",
                    "enum": ["exit", "ready"],
                    "description": "For background tasks: notify the session on exit (default) or when the readiness condition (ready_port/ready_log) first fires."
                },
                "ready_port": {
                    "type": "integer",
                    "description": "Readiness condition: a TCP connect to 127.0.0.1 on this port succeeds (dev servers)."
                },
                "ready_log": {
                    "type": "string",
                    "description": "Readiness condition: output contains this substring (dev servers)."
                },
                "env": {
                    "type": "object",
                    "description": "Extra environment variables (key-value string pairs)"
                }
            },
            "required": ["command"]
        })
    }

    fn needs_confirmation(&self, _input: &Value) -> bool {
        true
    }

    async fn call(&self, input: Value, ctx: &ToolContext) -> Result<ToolResult> {
        let command = match input["command"].as_str() {
            Some(c) if !c.trim().is_empty() => c,
            _ => return recovery_error("Missing required parameter: command", ctx, false),
        };

        // #29: catch PowerShell-only syntax / multi-line inline scripts before
        // cmd.exe rejects them with a bare exit-255, and point at the right tool.
        #[cfg(windows)]
        if let Some(hint) = prelaunch_shell_mismatch(command) {
            return recovery_error(hint, ctx, false);
        }

        let cwd = if let Some(cwd_str) = input["cwd"].as_str() {
            if std::path::Path::new(cwd_str).is_absolute() {
                std::path::PathBuf::from(cwd_str)
            } else {
                ctx.workspace_root.join(cwd_str)
            }
        } else {
            ctx.workspace_root.clone()
        };

        if !cwd.exists() {
            return recovery_error(
                format!(
                    "Working directory does not exist: {}",
                    crate::path_text::display_path(&cwd)
                ),
                ctx,
                false,
            );
        }

        let timeout_secs = input["timeout_secs"]
            .as_u64()
            .unwrap_or(DEFAULT_TIMEOUT_SECS)
            .min(MAX_TIMEOUT_SECS);

        #[cfg(not(windows))]
        let (exit_code, stdout_bytes, stderr_bytes, duration_ms, mut report) = {
            let workspace_root = match ctx.workspace_root.canonicalize() {
                Ok(root) => root,
                Err(error) => {
                    return recovery_error(
                        format!("Sandbox workspace is unavailable: {error}"),
                        ctx,
                        false,
                    )
                }
            };
            let sandbox_mode = ctx.settings.sandbox_mode;
            let sandbox_disabled = sandbox_mode == crate::agent::tool::SandboxMode::Disabled;
            let cwd = match cwd.canonicalize() {
                Ok(cwd)
                    if cwd.is_dir()
                        && (sandbox_disabled || cwd.starts_with(&workspace_root)) =>
                {
                    cwd
                }
                Ok(_) => {
                    return recovery_error(
                        "Sandbox working directory must be an existing directory inside workspace_root.",
                        ctx,
                        false,
                    )
                }
                Err(error) => {
                    return recovery_error(
                        format!("Sandbox working directory is unavailable: {error}"),
                        ctx,
                        false,
                    )
                }
            };
            let env_overrides = input["env"]
                .as_object()
                .map(|values| {
                    values
                        .iter()
                        .filter_map(|(key, value)| {
                            value
                                .as_str()
                                .map(|value| (OsString::from(key), OsString::from(value)))
                        })
                        .collect::<Vec<_>>()
                })
                .unwrap_or_default();
            let timeout = Duration::from_secs(timeout_secs);
            let cancel = ctx.cancel.clone();
            let bg_params = super::background_process::parse_bg_params(&input);
            let bg_registry = self.background_registry.clone();
            if bg_params.detached && bg_registry.is_none() {
                return recovery_error(
                    "Background execution is not configured by this host; run the command in the foreground instead.",
                    ctx,
                    false,
                );
            }
            let bg_spec = super::background_process::bg_spec(
                ctx,
                command.chars().take(200).collect::<String>(),
                cwd.to_string_lossy().into_owned(),
                &bg_params,
            );
            let bg_detached = bg_params.detached;
            let managed = bg_registry.map(|registry| {
                crate::proc::unix_sandbox::UnixManagedBackground {
                    registry,
                    spec: bg_spec,
                    detached: bg_detached,
                }
            });
            let command_owned = command.to_string();
            let worker_workspace_root = workspace_root.clone();
            let worker_cwd = cwd.clone();
            let start = Instant::now();
            let receipt = match ctx.owned_completion().register() {
                Ok(receipt) => receipt,
                Err(error) => return recovery_error(error, ctx, false),
            };
            let (tx, rx) = tokio::sync::oneshot::channel();
            let spawn_res = std::thread::Builder::new()
                .name("code-run-unix".to_string())
                .stack_size(8 * 1024 * 1024)
                .spawn(move || {
                    let result = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
                        crate::proc::unix_sandbox::run_unix_command_managed(
                            "/bin/sh",
                            &command_owned,
                            &worker_workspace_root,
                            &worker_cwd,
                            timeout,
                            cancel,
                            &env_overrides,
                            MAX_STREAM_BYTES,
                            sandbox_mode,
                            managed,
                        )
                    }))
                    .unwrap_or_else(|_| {
                        Err(anyhow::anyhow!("code_run worker panicked unexpectedly"))
                    });
                    receipt.complete(
                        result
                            .as_ref()
                            .map(|_| ())
                            .map_err(|_| "code_run cleanup unconfirmed".into()),
                    );
                    let _ = tx.send(result);
                });
            if let Err(error) = spawn_res {
                return recovery_error(
                    format!("Failed to spawn code_run worker thread: {error}"),
                    ctx,
                    false,
                );
            }
            let run_result = rx.await;
            let duration_ms = start.elapsed().as_millis() as u64;
            if let Ok(Ok(crate::proc::unix_sandbox::UnixManagedResult::Detached {
                entry,
                stdout_so_far,
                stderr_so_far,
            })) = &run_result
            {
                return Ok(super::background_process::detached_result(
                    entry,
                    bg_detached,
                    stdout_so_far,
                    stderr_so_far,
                ));
            }
            let output = match run_result {
                Ok(Ok(crate::proc::unix_sandbox::UnixManagedResult::Completed(output))) => output,
                Ok(Ok(crate::proc::unix_sandbox::UnixManagedResult::Detached { .. })) => {
                    unreachable!("detached handled above")
                }
                Ok(Err(error)) => {
                    return recovery_error(
                        sandbox_mode.setup_failure(format!("{error:#}")),
                        ctx,
                        false,
                    )
                }
                Err(error) => {
                    return recovery_error(
                        format!("Command worker failed: {error}"),
                        ctx,
                        true,
                    )
                }
            };
            let report = output.recovery_report(recovery_operation_id(ctx))?;
            if output.timed_out {
                return report
                    .attach(ToolResult::err(format!(
                        "Command timed out after {timeout_secs}s; {}.",
                        sandbox_mode.stop_note()
                    )))
                    .map_err(anyhow::Error::msg);
            }
            if output.cancelled {
                return report
                    .attach(ToolResult::err(format!(
                        "Command was cancelled; {}.",
                        sandbox_mode.stop_note()
                    )))
                    .map_err(anyhow::Error::msg);
            }
            (
                output.exit_code,
                output.stdout,
                output.stderr,
                duration_ms,
                report,
            )
        };

        #[cfg(windows)]
        let (exit_code, stdout_bytes, stderr_bytes, duration_ms, mut report) = {
            let workspace_root = match ctx.workspace_root.canonicalize() {
                Ok(root) => root,
                Err(error) => {
                    return recovery_error(
                        format!("Sandbox workspace is unavailable: {error}"),
                        ctx,
                        false,
                    )
                }
            };
            let sandbox_disabled =
                ctx.settings.sandbox_mode == crate::agent::tool::SandboxMode::Disabled;
            let cwd = match cwd.canonicalize() {
                Ok(cwd)
                    if cwd.is_dir()
                        && (sandbox_disabled || cwd.starts_with(&workspace_root)) =>
                {
                    cwd
                }
                Ok(_) => {
                    return recovery_error(
                        "Sandbox working directory must be an existing directory inside workspace_root.", ctx, false)
                }
                Err(error) => {
                    return recovery_error(format!(
                        "Sandbox working directory is unavailable: {error}"
                    ), ctx, false)
                }
            };
            let program = match std::env::var_os("WINDIR") {
                Some(windir) => PathBuf::from(windir).join("System32\\cmd.exe"),
                None => return recovery_error(
                    "Cannot locate the Windows command interpreter; refusing unsandboxed fallback.",
                    ctx,
                    false,
                ),
            };
            let args = super::shell::cmd_utf8_args();
            let mut env_overrides = input["env"]
                .as_object()
                .map(|values| {
                    values
                        .iter()
                        .filter_map(|(key, value)| {
                            value
                                .as_str()
                                .map(|value| (OsString::from(key), OsString::from(value)))
                        })
                        .collect::<Vec<_>>()
                })
                .unwrap_or_default();
            super::shell::add_utf8_env_defaults(&mut env_overrides);
            env_overrides.push((
                OsString::from(super::shell::CMD_LINE_ENV),
                OsString::from(command),
            ));
            let timeout = Duration::from_secs(timeout_secs);
            let cancel = ctx.cancel.clone();
            let sandbox_mode = ctx.settings.sandbox_mode;
            let bg_params = super::background_process::parse_bg_params(&input);
            let bg_registry = self.background_registry.clone();
            if bg_params.detached && bg_registry.is_none() {
                return recovery_error(
                    "Background execution is not configured by this host; run the command in the foreground instead.",
                    ctx,
                    false,
                );
            }
            let bg_spec = super::background_process::bg_spec(
                ctx,
                command.chars().take(200).collect::<String>(),
                cwd.to_string_lossy().into_owned(),
                &bg_params,
            );
            let bg_detached = bg_params.detached;
            let worker_workspace_root = workspace_root.clone();
            let start = Instant::now();
            let receipt = match ctx.owned_completion().register() {
                Ok(receipt) => receipt,
                Err(error) => return recovery_error(error, ctx, false),
            };
            let (tx, rx) = tokio::sync::oneshot::channel();
            let spawn_res = std::thread::Builder::new()
                .name("code-run-sandbox".to_string())
                .stack_size(8 * 1024 * 1024)
                .spawn(move || {
                    let result = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
                        match bg_registry {
                            Some(registry) => crate::proc::windows_sandbox::run_sandboxed_command_managed(
                                program.as_os_str(),
                                &args,
                                &worker_workspace_root,
                                &cwd,
                                timeout,
                                cancel,
                                &env_overrides,
                                MAX_STREAM_BYTES,
                                sandbox_mode,
                                crate::proc::windows_sandbox::ManagedBackground {
                                    registry,
                                    spec: bg_spec,
                                    detached: bg_detached,
                                },
                            ),
                            None => crate::proc::windows_sandbox::run_sandboxed_command(
                                program.as_os_str(),
                                &args,
                                &worker_workspace_root,
                                &cwd,
                                timeout,
                                cancel,
                                &env_overrides,
                                MAX_STREAM_BYTES,
                                sandbox_mode,
                            )
                            .map(crate::proc::windows_sandbox::ManagedSandboxed::Completed),
                        }
                    }))
                    .unwrap_or_else(|_| {
                        Err(anyhow::anyhow!("sandbox worker panicked unexpectedly"))
                    });
                    receipt.complete(
                        result
                            .as_ref()
                            .map(|_| ())
                            .map_err(|_| "sandbox cleanup unconfirmed".into()),
                    );
                    let _ = tx.send(result);
                });
            if let Err(error) = spawn_res {
                return recovery_error(
                    format!("Failed to spawn sandbox worker thread: {error}"),
                    ctx,
                    false,
                );
            }
            let run_result = rx.await;
            let duration_ms = start.elapsed().as_millis() as u64;
            if let Ok(Ok(crate::proc::windows_sandbox::ManagedSandboxed::Detached {
                entry,
                stdout_so_far,
                stderr_so_far,
            })) = &run_result
            {
                return Ok(super::background_process::detached_result(
                    entry,
                    bg_detached,
                    stdout_so_far,
                    stderr_so_far,
                ));
            }
            let output = match run_result {
                Ok(Ok(crate::proc::windows_sandbox::ManagedSandboxed::Completed(output))) => output,
                Ok(Ok(crate::proc::windows_sandbox::ManagedSandboxed::Detached { .. })) => {
                    unreachable!("detached handled above")
                }
                Ok(Err(error)) => {
                    return recovery_error(sandbox_mode.setup_failure(format!("{error:#}")), ctx, true)
                }
                Err(error) => {
                    return recovery_error(format!(
                        "Sandbox command worker failed: {error}"
                    ), ctx, true)
                }
            };
            let report = output.recovery_report(recovery_operation_id(ctx))?;
            if output.timed_out {
                return report.attach(ToolResult::err(format!(
                    "Command timed out after {timeout_secs}s; {}.",
                    sandbox_mode.stop_note()
                ))).map_err(anyhow::Error::msg);
            }
            if output.cancelled {
                return report
                    .attach(ToolResult::err(format!(
                        "Command was cancelled; {}.",
                        sandbox_mode.stop_note()
                    )))
                    .map_err(anyhow::Error::msg);
            }
            (
                output.exit_code,
                output.stdout,
                output.stderr,
                duration_ms,
                report,
            )
        };

        {
            let stdout_raw = super::output::decode_process_output(&stdout_bytes);
            let stderr_raw = super::output::decode_process_output(&stderr_bytes);
            // Balanced presentation: per-line elision + whole-line head/tail
            // (see tools::output::smart_truncate), far below the capture cap.
            let (stdout, stdout_meta) = crate::tools::output::smart_truncate(
                stdout_raw.trim(),
                16 * 1024,
                crate::tools::output::TruncateStrategy::HeadTail,
            );
            let (stderr, stderr_meta) = crate::tools::output::smart_truncate(
                stderr_raw.trim(),
                8 * 1024,
                crate::tools::output::TruncateStrategy::HeadTail,
            );
            let stdout_trimmed = stdout_meta.truncated;
            let stderr_trimmed = stderr_meta.truncated;
            report.note_presentation_truncation(stdout_trimmed, stderr_trimmed);
            let status_label = if exit_code == 0 { "SUCCESS" } else { "FAILED" };
            let mut parts = vec![format!(
                "exit_code: {} ({})  duration: {}ms  cwd: {}",
                exit_code,
                status_label,
                duration_ms,
                crate::path_text::display_path(&cwd)
            )];
            if !stdout.is_empty() {
                parts.push(format!("--- stdout ---\n{}", stdout));
            }
            if !stderr.is_empty() {
                parts.push(format!("--- stderr ---\n{}", stderr));
            }
            if stdout.is_empty() && stderr.is_empty() {
                parts.push("(no output)".to_string());
            }
            if stdout_trimmed || stderr_trimmed {
                if let Some(path) = crate::tools::output::spill_tool_output(
                    &ctx.workspace_root,
                    "code_run",
                    &stdout_raw,
                    &stderr_raw,
                ) {
                    parts.push(format!(
                        "Full output saved to {} — inspect omitted parts with file_read (offset/limit) or file_search instead of re-running.",
                        crate::path_text::display_path(&path)
                    ));
                }
            }
            if exit_code != 0 {
                let combined = format!("{}{}", stdout_raw, stderr_raw);
                if let Some(hint) = diagnose(&combined, command) {
                    parts.push(format!("--- diagnosis ---\n{}", hint));
                }
                let errors = extract_error_lines(&stdout_raw, &stderr_raw);
                if !errors.is_empty() {
                    parts.push(format!("--- errors ---\n{}", errors.join("\n")));
                }
            }
            report
                .attach(ToolResult::ok(parts.join("\n\n")))
                .map_err(anyhow::Error::msg)
        }
    }
}

/// Heuristic diagnosis for common build/test failure patterns.
/// `No module named 'C:\...\file.py'` is a path passed to `python -m`, not a missing package.
fn quoted_module_looks_like_path(output: &str) -> bool {
    let lower = output.to_ascii_lowercase();
    let Some(at) = lower.find("no module named") else {
        return false;
    };
    let tail = &output[at..];
    let bytes = tail.as_bytes();
    let Some(open) = bytes.iter().position(|b| *b == b'\'' || *b == b'"') else {
        return false;
    };
    let quote = bytes[open];
    let rest = &tail[open + 1..];
    let name = rest
        .find(quote as char)
        .map(|end| &rest[..end])
        .unwrap_or(rest);
    let name = name.to_ascii_lowercase();
    name.contains('\\') || name.contains('/') || name.contains(':') || name.ends_with(".py")
}

/// cmd.exe does not treat these as syntax; they are PowerShell.
fn looks_like_powershell(text: &str) -> bool {
    text.contains('$') || text.contains("@'") || text.contains("@\"")
}

/// #29: detect, BEFORE launching cmd.exe, commands that use PowerShell-only
/// syntax or a multi-line inline `python -c` script. cmd.exe rejects these at
/// parse time (instant exit 255 with no useful output), so the agent wastes
/// retry rounds. Return a structured hint pointing at the right tool instead.
/// Conservative: only flag unambiguous PowerShell constructs to avoid blocking
/// legitimate cmd.exe commands.
#[cfg(any(windows, test))]
fn prelaunch_shell_mismatch(command: &str) -> Option<String> {
    let lower = command.to_ascii_lowercase();

    // Multi-line inline interpreter scripts: a newline inside a quoted -c/-e
    // argument breaks cmd.exe parsing. Tell the agent to use a script file.
    if (lower.contains("python -c") || lower.contains("python3 -c") || lower.contains("node -e"))
        && command.contains('\n')
    {
        return Some(
            "This inline script spans multiple lines, which cmd.exe cannot parse. \
             Write the script to a file (e.g. .tmp-script.py) and run `python .tmp-script.py` instead."
                .to_string(),
        );
    }

    // Unambiguous PowerShell cmdlets / operators that cmd.exe does not understand.
    const PS_MARKERS: &[&str] = &[
        "select-object",
        "select-string",
        "foreach-object",
        "where-object",
        "get-childitem",
        "get-content",
        "set-content",
        "out-string",
        "out-file",
        "write-host",
        "write-output",
        "invoke-expression",
        "invoke-webrequest",
        "new-object",
        "measure-object",
        "sort-object",
        "group-object",
        "format-table",
        "format-list",
        "$env:",
        "@'",
        "@\"",
    ];
    // Cmdlet names inside a quoted argument are data (`git commit -m "fix
    // Select-Object bug"`, `rg "Get-Content"`), not syntax cmd.exe must parse.
    // A here-string needs a newline right after the opener.
    let unquoted = blank_quoted_text(&lower);
    let here_string = lower.contains("@'\n")
        || lower.contains("@\"\n")
        || lower.contains("@'\r\n")
        || lower.contains("@\"\r\n");
    if here_string
        || PS_MARKERS
            .iter()
            .filter(|m| !m.starts_with('@'))
            .any(|m| unquoted.contains(m))
    {
        return Some(
            "This looks like PowerShell (cmdlets such as Select-Object/ForEach-Object, `$env:`, or here-strings), \
             but code_run executes cmd.exe and fails instantly on them. \
             Use the shell tool with interpreter \"powershell\" for this command."
                .to_string(),
        );
    }

    // A bare `$variable` token (PowerShell), but not cmd's %VAR% or a literal $
    // inside a quoted program argument like a regex. Flag `$word` at a command
    // position (start, or after a pipe/semicolon/&&).
    if has_powershell_variable_token(command) {
        return Some(
            "This uses PowerShell `$variable` syntax, but code_run executes cmd.exe. \
             Use the shell tool with interpreter \"powershell\", or cmd.exe `%VAR%` expansion."
                .to_string(),
        );
    }

    None
}

/// `text` with everything inside single or double quotes replaced by spaces.
#[cfg(any(windows, test))]
fn blank_quoted_text(text: &str) -> String {
    let mut quote: Option<char> = None;
    text.chars()
        .map(|c| match quote {
            Some(q) if c == q => {
                quote = None;
                c
            }
            Some(_) => ' ',
            None if c == '\'' || c == '"' => {
                quote = Some(c);
                c
            }
            None => c,
        })
        .collect()
}

/// True when a `$identifier` appears at a command position (not merely inside a
/// quoted argument), which is PowerShell rather than cmd.exe.
#[cfg(any(windows, test))]
fn has_powershell_variable_token(command: &str) -> bool {
    let bytes = command.as_bytes();
    let mut in_single = false;
    let mut in_double = false;
    let mut at_cmd_pos = true;
    let mut i = 0;
    while i < bytes.len() {
        let c = bytes[i] as char;
        match c {
            '\'' if !in_double => in_single = !in_single,
            '"' if !in_single => in_double = !in_double,
            '|' | ';' | '&' if !in_single && !in_double => at_cmd_pos = true,
            '$' if !in_single && at_cmd_pos => {
                // `$` followed by an identifier char or '{' at a command position.
                if let Some(&n) = bytes.get(i + 1) {
                    let n = n as char;
                    if n.is_alphanumeric() || n == '_' || n == '{' {
                        return true;
                    }
                }
            }
            _ => {
                if !c.is_whitespace() && !in_single && !in_double {
                    at_cmd_pos = false;
                }
            }
        }
        i += 1;
    }
    false
}

fn diagnose(output: &str, command: &str) -> Option<String> {
    let out_lower = output.to_lowercase();
    let cmd_lower = command.to_lowercase();

    // Rust / Cargo
    if cmd_lower.contains("cargo") {
        if out_lower.contains("error[e") {
            let error_count = output.matches("error[E").count() + output.matches("error[e").count();
            return Some(format!(
                "Rust compilation failed with ~{} error(s). \
                 Fix each `error[Exxxx]` in order — later errors often cascade from earlier ones.",
                error_count
            ));
        }
        if out_lower.contains("test failed") || out_lower.contains("failures:") {
            let failed = output
                .lines()
                .filter(|l| l.trim_start().starts_with("FAILED"))
                .count();
            return Some(format!(
                "{} test(s) failed. Check the `failures:` section above for panic messages and expected vs actual values.",
                failed.max(1)
            ));
        }
        if out_lower.contains("warning:") && !out_lower.contains("error") {
            return Some(
                "Build succeeded with warnings. Run `cargo clippy` for detailed lint suggestions."
                    .to_string(),
            );
        }
    }

    // Python
    if cmd_lower.contains("python") || cmd_lower.contains("pytest") || cmd_lower.contains("pip") {
        if out_lower.contains("syntaxerror") {
            return Some(
                "Python SyntaxError detected. Check the file and line number shown above."
                    .to_string(),
            );
        }
        if out_lower.contains("modulenotfounderror") || out_lower.contains("importerror") {
            if quoted_module_looks_like_path(output) {
                return Some(
                    "The name Python could not import is a file path, not a module. `python -m unittest` takes a module name. Run `python -m unittest discover -s <directory>`, or run the file directly with `python <file.py>`. This is not a missing package."
                        .to_string(),
                );
            }
            return Some("Missing Python module. Run `pip install <module>` or check your virtual environment is activated.".to_string());
        }
        if out_lower.contains("failed") && cmd_lower.contains("pytest") {
            return Some(
                "pytest failures detected. Check the FAILED lines and assertion errors above."
                    .to_string(),
            );
        }
    }

    // Node / npm
    if cmd_lower.contains("npm") || cmd_lower.contains("node") || cmd_lower.contains("yarn") {
        if out_lower.contains("err!") || out_lower.contains("npm error") {
            return Some("npm error detected. Check for missing dependencies (`npm install`) or script errors above.".to_string());
        }
        if out_lower.contains("typeerror") || out_lower.contains("syntaxerror") {
            return Some(
                "JavaScript/TypeScript error detected. Check the file and line shown above."
                    .to_string(),
            );
        }
    }

    // Generic
    if out_lower.contains("permission denied") || out_lower.contains("access is denied") {
        return Some(
            "Permission denied. Check workspace access and the sandbox capability; elevated execution is unavailable."
                .to_string(),
        );
    }
    if out_lower.contains("command not found") || out_lower.contains("is not recognized") {
        if cfg!(windows) && (looks_like_powershell(command) || looks_like_powershell(output)) {
            return Some(
                "This looks like PowerShell (`$variables` or `@'` here-strings), but code_run executes cmd.exe. Use the shell tool with interpreter \"powershell\"."
                    .to_string(),
            );
        }
        return Some(
            "Command not found. Ensure the tool is installed and on PATH, or use an absolute path."
                .to_string(),
        );
    }

    None
}

fn recovery_operation_id(ctx: &ToolContext) -> String {
    ctx.tool_use_id
        .clone()
        .unwrap_or_else(|| uuid::Uuid::new_v4().to_string())
}

fn recovery_error(
    content: impl Into<String>,
    ctx: &ToolContext,
    launched: bool,
) -> Result<ToolResult> {
    use crate::tool_recovery::RecoveryReport;
    let report = if launched {
        RecoveryReport::unknown_failure(recovery_operation_id(ctx))
    } else {
        RecoveryReport::refused_before_launch(recovery_operation_id(ctx))
    }
    .map_err(anyhow::Error::msg)?;
    report
        .attach(ToolResult::err(content))
        .map_err(anyhow::Error::msg)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn code_run_discloses_supported_os_sandbox_boundary() {
        let tool = CodeRunTool::default();
        let description = tool.description();
        assert!(description.contains("security level in Settings"));
        assert!(description.contains("sandbox disabled"));
        if cfg!(windows) {
            assert!(description.contains("Windows AppContainer"));
        } else {
            assert!(description.contains("bubblewrap"));
            assert!(description.contains("Seatbelt"));
        }
        let command = tool.input_schema()["properties"]["command"]["description"]
            .as_str()
            .unwrap()
            .to_string();
        if cfg!(windows) {
            assert!(command.contains("cmd.exe"));
        } else {
            assert!(!command.contains("cmd.exe"));
            assert!(command.contains("/bin/sh"));
        }
    }

    #[cfg(windows)]
    #[tokio::test]
    async fn code_run_uses_appcontainer_and_rejects_out_of_workspace_cwd() {
        use crate::agent::tool::ToolSettings;
        use std::sync::atomic::AtomicBool;
        use std::sync::Arc;

        let temp = tempfile::tempdir().expect("create tool workspace");
        let workspace = temp.path().join("workspace");
        let outside_file = temp.path().join("outside-secret.txt");
        std::fs::create_dir_all(&workspace).expect("create tool workspace root");
        std::fs::write(&outside_file, "must-not-leak-code-run").expect("write outside canary");
        let ctx = ToolContext {
            session_id: "code-run-appcontainer-test".into(),
            workspace_root: workspace,
            bypass_permissions: false,
            settings: Arc::new(ToolSettings {
                sandbox_mode: crate::agent::tool::SandboxMode::Isolated,
                ..ToolSettings::default()
            }),
            max_iterations: None,
            memory_owner_id: "test".into(),
            pool_session_id: None,
            tool_use_id: None,
            cancel: Arc::new(AtomicBool::new(false)),
            loop_halt: None,
        };
        let result = CodeRunTool::default()
            .call(
                json!({"command": "echo code-run-appcontainer", "timeout_secs": 10}),
                &ctx,
            )
            .await
            .expect("call code_run");
        assert!(!result.is_error, "{}", result.content);
        assert!(result.content.contains("code-run-appcontainer"));
        assert!(result.content.contains("\"outcome\":\"completed\""));
        assert!(result
            .content
            .contains("\"termination\":\"tree_terminated\""));

        let outside_read = format!("type \"{}\"", outside_file.display());
        let result = CodeRunTool::default()
            .call(json!({"command": outside_read, "timeout_secs": 10}), &ctx)
            .await
            .expect("call code_run with out-of-scope file read");
        assert!(result.is_error, "{}", result.content);
        assert!(
            result.content.contains("exit_code: 1 (FAILED)"),
            "{}",
            result.content
        );
        assert!(!result.content.contains("must-not-leak-code-run"));
        assert!(result.content.contains("\"outcome\":\"tool_failed\""));

        let outside = temp.path().to_string_lossy().to_string();
        let result = CodeRunTool::default()
            .call(
                json!({"command": "echo must-not-run", "cwd": outside}),
                &ctx,
            )
            .await
            .expect("call code_run with out-of-scope cwd");
        assert!(result.is_error);
        assert!(result.content.contains("inside workspace_root"));
        assert!(result.content.contains("\"termination\":\"not_started\""));
    }

    #[test]
    fn diagnose_does_not_call_a_path_a_missing_package() {
        let output = "ModuleNotFoundError: No module named 'C:\\\\Temp\\\\test_tasks'";
        let hint = diagnose(output, "python -m unittest -v C:\\Temp\\test_tasks.py").unwrap();
        assert!(hint.contains("file path"));
        assert!(!hint.to_ascii_lowercase().contains("pip install"));
    }

    #[test]
    fn diagnose_still_suggests_pip_for_a_real_module_name() {
        let hint = diagnose(
            "ModuleNotFoundError: No module named 'requests'",
            "python app.py",
        )
        .unwrap();
        assert!(hint.contains("pip install"));
    }

    #[test]
    fn diagnose_points_powershell_syntax_at_the_shell_tool() {
        let hint = diagnose(
            "'$root' is not recognized as an internal or external command",
            "$root='C:\\work'; @'\nhello\n'@",
        )
        .unwrap();
        if cfg!(windows) {
            assert!(hint.contains("powershell"));
            assert!(!hint.contains("on PATH"));
        } else {
            // code_run does not run cmd.exe here, so PowerShell syntax is not the diagnosis.
            assert!(hint.contains("on PATH"));
        }
    }

    #[test]
    fn diagnose_keeps_path_advice_for_a_missing_program() {
        let hint = diagnose(
            "'cargo' is not recognized as an internal or external command",
            "cargo test",
        )
        .unwrap();
        assert!(hint.contains("on PATH"));
    }

    /// #29: PowerShell-only constructs must be caught BEFORE launch with a
    /// structured pointer to the shell tool, not after a bare exit-255 failure.
    #[test]
    fn prelaunch_flags_powershell_syntax() {
        for cmd in [
            "npx vitest run | Select-Object -Last 5",
            "Get-ChildItem | ForEach-Object { $_.Name }",
            "$env:PATH",
            "@'\nhello\n'@",
            "cargo test 2>&1 | Select-String error",
        ] {
            let hint = prelaunch_shell_mismatch(cmd);
            assert!(hint.is_some(), "should flag: {cmd}");
            let h = hint.unwrap();
            assert!(h.contains("powershell"), "{cmd}: {h}");
            assert!(h.contains("shell"), "{cmd}: {h}");
        }
    }

    /// #29: a multi-line `python -c` script fails cmd.exe parsing; tell the agent
    /// to write a script file instead of retrying inline variants.
    #[test]
    fn prelaunch_flags_multiline_inline_python() {
        let cmd = "python -c \"import os\nprint(os.getcwd())\"";
        let hint = prelaunch_shell_mismatch(cmd).expect("should flag multiline -c");
        assert!(hint.to_ascii_lowercase().contains("script"), "{hint}");
        assert!(hint.contains(".py"), "{hint}");
    }

    /// Ordinary cmd.exe commands must NOT be flagged (no false positives that
    /// would block legitimate runs).
    #[test]
    fn prelaunch_allows_plain_cmd_commands() {
        for cmd in [
            "cargo test --offline",
            "python main.py",
            "python -c \"print('hi')\"",
            "npm run build && echo done",
            "git status -sb",
            "echo %PATH%",
            // Cmdlet names as data inside quotes are not PowerShell syntax.
            "git commit -m \"fix Select-Object bug\"",
            "rg \"Get-Content\" src",
            "findstr /c:\"$env:\" notes.txt",
        ] {
            assert!(prelaunch_shell_mismatch(cmd).is_none(), "false positive: {cmd}");
        }
    }

    /// #29 end-to-end: a PowerShell command through code_run returns the
    /// structured hint and never launches (not_started), instead of exit 255.
    #[cfg(windows)]
    #[tokio::test]
    async fn code_run_refuses_powershell_before_launch() {
        use crate::agent::tool::ToolSettings;
        use std::sync::atomic::AtomicBool;
        use std::sync::Arc;

        let temp = tempfile::tempdir().expect("create tool workspace");
        let ctx = ToolContext {
            session_id: "code-run-ps-refuse".into(),
            workspace_root: temp.path().to_path_buf(),
            bypass_permissions: false,
            settings: Arc::new(ToolSettings::default()),
            max_iterations: None,
            memory_owner_id: "test".into(),
            pool_session_id: None,
            tool_use_id: None,
            cancel: Arc::new(AtomicBool::new(false)),
            loop_halt: None,
        };
        let result = CodeRunTool::default()
            .call(
                json!({"command": "Get-ChildItem | Select-Object -First 3"}),
                &ctx,
            )
            .await
            .expect("call code_run");
        assert!(result.is_error, "{}", result.content);
        assert!(result.content.contains("powershell"), "{}", result.content);
        assert!(result.content.contains("\"termination\":\"not_started\""), "{}", result.content);
    }
}
