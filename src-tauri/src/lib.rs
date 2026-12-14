#![recursion_limit = "512"]
#![allow(clippy::items_after_test_module)]
//! AgentZ desktop host — Tauri application entry point.
//!
//! Bridges the React frontend (IDE / Agent modes) to native capabilities and,
//! in later milestones, to the shared `piscis-engine` agent kernel. M0 wires
//! the IDE workspace: file I/O, git, search, a PTY terminal, a filesystem
//! watcher, and the LSP ↔ WebSocket bridge.

mod bounded_read;
pub mod browser;
pub mod commands;
pub mod context_assembly;
pub mod diagnostics;
pub mod gateway;
mod index_worker;
pub mod journal;
pub mod lsp;
pub mod path_filter;
pub mod remote;
pub mod safe_delete;
pub mod runtime;
pub mod skills;
pub mod state;
pub mod task_environment;
mod terminal_log;
pub mod tools;

use state::AppState;
use std::sync::OnceLock;
use tauri::Manager;

/// Keeps the non-blocking file-logging worker alive for the process lifetime.
/// Dropping this guard would stop the background writer and lose buffered logs.
static LOG_GUARD: OnceLock<tracing_appender::non_blocking::WorkerGuard> = OnceLock::new();

/// Initialise tracing: always to stdout, and (best effort) to a daily-rolling
/// file under `{config_dir}/logs/agentz.log` so production crashes can be
/// diagnosed after the fact. Respects `RUST_LOG` (defaults to `info`).
fn init_logging(app: &tauri::AppHandle) {
    use tracing_subscriber::{fmt, prelude::*, EnvFilter};

    let filter = EnvFilter::try_from_default_env().unwrap_or_else(|_| EnvFilter::new("info"));
    let stdout_layer = fmt::layer();

    let file_layer = commands::data_scope::resolve_global_config_dir(app)
        .ok()
        .and_then(|dir| {
            let log_dir = dir.join("logs");
            std::fs::create_dir_all(&log_dir).ok()?;
            let appender = tracing_appender::rolling::daily(&log_dir, "agentz.log");
            let (writer, guard) = tracing_appender::non_blocking(appender);
            // Store the guard; if init somehow ran twice, drop the new guard.
            let _ = LOG_GUARD.set(guard);
            Some(fmt::layer().with_ansi(false).with_writer(writer))
        });

    let _ = tracing_subscriber::registry()
        .with(filter)
        .with(stdout_layer)
        .with(file_layer)
        .try_init();
}

/// Build and run the AgentZ desktop application.
pub fn run() {
    tauri::Builder::default()
        .register_asynchronous_uri_scheme_protocol(
            "agentz-resource",
            |context, request, responder| {
                let roots = context
                    .app_handle()
                    .state::<AppState>()
                    .webview_resource_roots
                    .clone();
                tauri::async_runtime::spawn(async move {
                    let response = tauri::async_runtime::spawn_blocking(move || {
                        commands::webview_resources::handle_protocol_request(&roots, &request)
                    })
                    .await
                    .unwrap_or_else(|_| {
                        commands::webview_resources::protocol_error_response()
                    });
                    responder.respond(response);
                });
            },
        )
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_shell::init())
        .setup(|app| {
            commands::project_scope::install_main_lifecycle(app.handle())?;
            init_logging(app.handle());
            runtime::botz_worktree::configure();
            if let Ok(dir) = commands::data_scope::resolve_global_config_dir(app.handle()) {
                runtime::botz_worktree::install_hooks(dir.join("botz").join("script-approvals.json"));
            }
            let previous_hook = std::panic::take_hook();
            std::panic::set_hook(Box::new(move |info| {
                tracing::error!(panic = %info, backtrace = %std::backtrace::Backtrace::force_capture(), "Rust panic");
                previous_hook(info);
            }));
            // Explicitly apply the bundled icon — some Linux WMs skip it in dev otherwise.
            if let Some(icon) = app.default_window_icon().cloned() {
                if let Some(window) = app.get_webview_window("main") {
                    let _ = window.set_icon(icon);
                }
            }
            let close_gate = commands::workspace::WorkspaceCloseGate::new();
            commands::workspace::install_close_handler(app.handle(), close_gate.clone());
            app.manage(close_gate);
            // Phase 5: install built-in agent/team packs on first run.
            commands::seed::seed_builtin_packs(app.handle());
            commands::seed::seed_preinstall_packs(app.handle());
            commands::seed::seed_preinstall_compat_cleanup(app.handle());
            commands::seed::seed_preinstall_rebrand_refresh(app.handle());
            commands::seed::seed_preinstall_align(app.handle());
            // Skill evolution: migrate flat skills + periodic curator idle check.
            let app_migrate = app.handle().clone();
            tauri::async_runtime::spawn(async move {
                let _ = commands::skills_migrate::skills_migrate_legacy_layout(app_migrate).await;
            });
            let app_curator = app.handle().clone();
            tauri::async_runtime::spawn(async move {
                loop {
                    tokio::time::sleep(std::time::Duration::from_secs(30 * 60)).await;
                    commands::curator::maybe_run_curator_idle(&app_curator).await;
                }
            });
            // Phase 0A: drive headless agent turns for inbound IM messages.
            commands::gateway::spawn_inbound_consumer(app.handle().clone());
            // Hydrate the persisted cloud marketplace base URL override.
            commands::marketplace::hydrate_cloud_base_override(app.handle());
            commands::settings::init_settings_lock(app.handle());
            if let Ok(dir) = app.path().app_data_dir() {
                piscis_kernel::tool_stats::set_persist_path(dir.join("tool-stats.json"));
            }
            // Background tasks: route registry completions into session
            // continuations + UI events.
            if let Some(state) = app.try_state::<AppState>() {
                crate::runtime::background_continuation::install_background_listener(
                    app.handle(),
                    state.inner(),
                );
            }
            Ok(())
        })
        .manage(AppState::new())
        .invoke_handler(tauri::generate_handler![
            commands::tool_stats::tool_stats_snapshot,
            commands::project_scope::project_scope_pick,
            commands::project_scope::project_scope_restore,
            commands::project_scope::project_scope_revoke,
            commands::project_scope::projectless_directory_create,
            commands::project_scope::projectless_directory_reopen,
            commands::project_scope::projectless_session_create,
            commands::project_scope::projectless_session_reopen,
            commands::project_scope::projectless_session_lookup,
            commands::chat_plan::chat_plan_query,
            commands::chat_plan::chat_plan_apply,
            commands::chat_events::chat_run_events,
            commands::chat_events::chat_current_run,
            commands::notification_inbox::notification_inbox_list,
            commands::notification_inbox::notification_inbox_mark_read,
            commands::notification_inbox::notification_inbox_clear,
            commands::automation_reminder::automation_reminder_status,
            commands::automation_reminder::automation_reminder_set,
            commands::automation_reminder::automation_reminder_disable,
            commands::automation_reminder::automation_reminder_poll,
            commands::chat_events::chat_task_details,
            commands::task_view::task_view_resolve,
            commands::task_artifacts::task_artifact_capture,
            commands::task_artifacts::task_artifact_save_text,
            commands::task_artifacts::task_artifact_list,
            commands::task_artifacts::task_artifact_read,
            commands::task_artifacts::task_artifact_delete,
            commands::task_view_read::task_view_list,
            commands::task_view_read::task_view_read,
            // file tree + I/O
            commands::ide::ide_list_files,
            commands::ide::ide_read_file,
            commands::ide::ide_write_file,
            commands::ide::ide_file_action,
            commands::ide::ide_search_files,
            // git
            commands::ide::ide_git_status,
            commands::ide::ide_git_workspace_status,
            commands::ide::ide_git_diff,
            commands::ide::ide_git_branches,
            commands::ide::ide_git_file_at_ref,
            commands::ide::ide_git_add,
            commands::ide::ide_git_reset,
            commands::ide::ide_git_discard,
            commands::ide::ide_git_add_all,
            commands::ide::ide_git_reset_all,
            commands::ide::ide_git_commit,
            commands::ide::ide_git_checkout,
            commands::ide::ide_git_create_branch,
            commands::ide::ide_git_init,
            commands::ide::ide_git_is_installed,
            commands::ide::ide_git_add_to_gitignore,
            // terminal (PTY)
            commands::ide::ide_terminal_create,
            commands::ide::ide_terminal_write,
            commands::ide::ide_terminal_resize,
            commands::ide::ide_terminal_destroy,
            commands::ide::ide_terminal_count,
            commands::ide::ide_terminal_resource_snapshot,
            commands::ide::ide_terminal_destroy_all,
            commands::ide::ide_terminal_is_alive,
            commands::ide::ide_terminal_read,
            commands::ide::terminal_snippet_put,
            // file-change watcher
            commands::ide::ide_start_watcher,
            commands::ide::ide_stop_watcher,
            commands::ide::ide_watcher_count,
            // LSP bridge
            commands::ide::ide_lsp_list_languages,
            commands::ide::ide_lsp_start,
            commands::ide::ide_lsp_stop,
            // platform
            commands::platform::open_path,
            commands::platform::reveal_in_folder,
            commands::platform::composer_debug_log,
            commands::platform::platform_software_rendering,
            commands::platform::app_launch_fresh,
            commands::platform::app_open_instance,
            // AI chat (agent turn on the piscis-engine kernel)
            commands::chat::chat_send,
            commands::background::background_list,
            commands::background::background_output,
            commands::background::background_kill,
            commands::background::background_running_count,
            commands::chat::chat_cancel,
            commands::chat::chat_steer,
            commands::chat::chat_set_session_profile,
            commands::diagnostics::diagnostics_export_logs,
            commands::diagnostics::diagnostics_preview_logs,
            commands::chat::chat_running_count,
            commands::chat::chat_cancel_all,
            // Cmd-K inline edit + Tab completion (ghost text)
            commands::edit::inline_edit,
            commands::edit::ai_inline_completion,
            commands::edit::ai_inline_completion_cancel,
            // Codebase index + semantic-ish search (M5)
            commands::codebase::codebase_index_build,
            commands::codebase::codebase_search,
            // Isolated Agent tasks: worktree + diff review + merge/PR (M4)
            commands::agent_task::agent_task_create,
            commands::agent_task::agent_task_archive_snapshot,
            commands::agent_task::agent_task_restore_snapshot,
            commands::agent_task::agent_task_list,
            commands::agent_task::agent_task_get,
            commands::agent_task::agent_task_changed_files,
            commands::agent_task::agent_task_change_set,
            commands::agent_task::agent_task_file_view,
            commands::agent_task::agent_task_file_diff,
            commands::agent_task::agent_task_merge,
            commands::agent_task::agent_task_merge_preview,
            commands::agent_task::agent_task_discard,
            commands::botz::botz_todo_workspace,
            commands::botz::botz_todo_attempts,
            commands::botz::botz_answer_question,
            commands::botz::botz_message_member,
            commands::botz::botz_discard_todo_workspace,
            commands::botz::botz_worktree_setup,
            commands::botz::botz_approve_worktree_scripts,
            commands::botz::botz_pending_branches,
            commands::botz::botz_discard_pending_branch,
            commands::botz::botz_merge_pending_branch,
            commands::agent_task::agent_task_open_pr,
            // Embedded browser panel (CDP via chromiumoxide)
            commands::browser::browser_navigate,
            commands::browser::browser_list_tabs,
            commands::browser::browser_switch_tab,
            commands::browser::browser_set_surface,
            commands::browser::browser_screenshot,
            commands::browser::browser_click_at,
            commands::browser::browser_adopt_popups,
            commands::browser::browser_mouse_click,
            commands::browser::browser_mouse_event,
            commands::browser::browser_selection_text,
            commands::browser::browser_select_all,
            commands::browser::browser_close_tab,
            commands::browser::browser_insert_text,
            commands::browser::browser_press_key,
            commands::browser::browser_history_step,
            commands::browser::browser_pick_at,
            commands::browser::browser_inspect_at,
            commands::browser::browser_set_viewport,
            commands::browser::browser_scroll_by,
            commands::browser::browser_scroll_to,
            commands::browser::browser_scroll_info,
            commands::browser::browser_current_url,
            commands::browser::browser_is_open,
            commands::browser::browser_close,
            commands::browser::browser_state,
            commands::browser::browser_close_guard,
            // Debug regression scenarios (browser E2E, etc.)
            commands::debug_scenarios::debug_scenarios_list,
            // Repo Wiki — module/architecture overview from the index (M8) + DeepWiki & Repo Memory
            commands::repo_wiki::repo_wiki_generate,
            commands::repo_wiki::repo_wiki_generate_deep,
            commands::repo_wiki::repo_memory_read,
            // Knowledge graph — background index (CodeGraph-style)
            commands::graph::graph_index_rebuild,
            commands::graph::graph_index_status,
            commands::graph_index::graph_index_resource_snapshot,
            commands::code_map::code_map_data,
            commands::projects::workz_overview,
            commands::projects::workz_project_add,
            commands::projects::workz_project_remove,
            commands::projects::workz_set_default_dir,
            commands::projects::workz_list_all_sessions,
            commands::session::chat_set_session_cwd,
            commands::symbols::symbol_find,
            commands::symbols::symbol_call_graph,
            commands::graph_agent::graph_domain_read,
            commands::graph_agent::graph_validate,
            // VS Code .vsix contribution-point ingestion
            commands::vsix::import_vsix,
            // VS Code extension ecosystem: install/manage + extension host sidecar
            commands::vsix::vsix_install,
            commands::vsix::vsix_install_from_url,
            commands::vsix::vsix_list,
            commands::vsix::vsix_uninstall,
            commands::vsix::vsix_set_enabled,
            commands::vsix::vsix_extensions_dir,
            commands::vsix::vsix_target_platform,
            commands::vsix::ext_secret_get,
            commands::vsix::ext_secret_set,
            commands::vsix::ext_secret_delete,
            commands::ext_host::ext_host_start,
            commands::ext_host::ext_host_send,
            commands::ext_host::ext_host_stop,
            commands::ext_host::ext_host_status,
            commands::ext_host::ext_host_resource_snapshot,
            commands::remote::remote_list_targets,
            commands::remote::remote_probe,
            commands::remote::remote_ssh_setup_key,
            commands::remote::remote_list_dirs,
            commands::remote::remote_ssh_add_host,
            commands::remote::remote_ports_detect,
            commands::remote::remote_forward_start,
            commands::remote::remote_forward_stop,
            commands::remote::remote_forward_list,
            commands::remote::remote_devcontainer_up,
            commands::remote::remote_sync_extensions,
            commands::remote::remote_request,
            commands::remote::remote_fs_list,
            commands::remote::remote_fs_action,
            // Debug Adapter Protocol broker
            commands::dap::dap_start,
            commands::dap::dap_send,
            commands::dap::dap_stop,
            commands::dap::dap_tcp_child,
            commands::debug_adapters::debug_adapter_ensure,
            commands::debug_adapters::debug_adapter_publish_remote,
            // chat session management
            commands::session::chat_list_sessions,
            commands::session::chat_get_messages,
            commands::session::chat_get_messages_page,
            commands::session::chat_fork_session,
            commands::botz::botz_list_rooms,
            commands::botz::botz_save_room,
            commands::botz::botz_delete_room,
            commands::botz::botz_open_room,
            commands::botz::botz_set_room_members,
            commands::botz::botz_room_todos,
            commands::botz::botz_set_todo_status,
            commands::botz::botz_assign_member,
            commands::botz::botz_todo_diff,
            commands::botz::botz_review_todo,
            commands::botz::botz_open_pr,
            commands::botz::botz_get_bot,
            commands::botz::botz_list_bots,
            commands::botz::botz_save_bot,
            commands::botz::botz_home_dir,
            commands::session::chat_export_session,
            commands::session::chat_import_session,
            commands::session::chat_restore_checkpoint,
            commands::session::chat_delete_session,
            // LLM / kernel settings
            commands::session::chat_usage_summary,
            commands::settings::get_settings,
            commands::settings::save_settings,
            commands::settings::save_settings_with_secrets,
            commands::settings::llm_fetch_models,
            commands::settings::is_configured,
            commands::settings::settings_secret_exists,
            commands::settings::settings_secret_replace,
            commands::settings::settings_secret_delete,
            // Flash (small/fast) model selection for sub-agents (Fish)
            commands::flash::flash_get,
            commands::flash::flash_set,
            commands::delegation::delegation_get,
            commands::delegation::delegation_set,
            commands::delegation::delegation_metrics,
            // Fish: named stateless sub-agent personas
            commands::fish::fish_list,
            commands::fish::fish_save,
            commands::fish::fish_delete,
            // ClawHub skill marketplace
            commands::clawhub::clawhub_search,
            commands::clawhub::clawhub_install,
            // IM gateway "assistants" (Phase 0A): Feishu / WeCom / DingTalk / WeChat …
            commands::gateway::get_im_settings,
            commands::gateway::save_im_settings,
            commands::gateway::list_gateway_channels,
            commands::gateway::connect_gateway_channels,
            commands::gateway::disconnect_gateway_channels,
            commands::gateway::start_wechat_login,
            commands::gateway::poll_wechat_login,
            commands::gateway::list_im_sessions,
            commands::gateway::im_session_messages,
            commands::gateway::clear_im_sessions,
            // Connectors (Phase 0B): authenticated external services exposed as MCP tools
            commands::connectors::connectors_list,
            commands::connectors::connectors_install,
            commands::connectors::connectors_uninstall,
            commands::connectors::connectors_set_enabled,
            commands::connectors::connectors_save_credentials,
            commands::connectors::connectors_get_credentials,
        commands::connectors::connectors_oauth_start,
        commands::connectors::connectors_oauth_refresh,
            commands::connectors::connectors_create_api,
            // Agents (Phase 2): installable single-Koi personas + kois sync
            commands::agents::agents_list,
            commands::app_changes::app_changes_list,
            commands::app_changes::app_changes_rollback,
            commands::agents::agents_list_builtin_tools,
            commands::agents::agents_get,
            commands::agents::agents_save,
            commands::agents::agents_install,
            commands::agents::agents_uninstall,
            commands::agents::agents_sync,
            // Teams (Phase 3): installable Pool templates + pool creation
            commands::teams::teams_list,
            commands::teams::teams_get,
            commands::teams::teams_save,
            commands::teams::teams_install,
            commands::teams::teams_uninstall,
            commands::teams::teams_create_pool,
            // Workflow teams (no-coordinator deterministic graph)
            commands::workflow::workflow_start,
            commands::workflow::workflow_get_run,
            commands::workflow::workflow_list_runs,
            commands::workflow::workflow_cancel,
            commands::workflow::workflow_resume_human,
            commands::workflow::workflow_delete_run,
            commands::workflow::workflow_clear_finished,
            // Pool (Phase 3): team collaboration board reads + lifecycle
            commands::pool::pool_list,
            commands::pool::pool_get,
            commands::pool::pool_members,
            commands::pool::pool_messages,
            commands::pool::pool_todos,
            commands::pool::pool_kois,
            commands::pool::pool_set_status,
            commands::pool::pool_delete,
            // Marketplace (Phase 4): unified multi-source discovery + install
            commands::marketplace::marketplace_search,
            commands::marketplace::marketplace_install,
            commands::marketplace::marketplace_uninstall,
            commands::marketplace::get_cloud_base_url,
            commands::marketplace::set_cloud_base_url,
            // User tools (executable plugin manifests in {config}/user-tools)
            commands::user_tools::user_tools_list,
            commands::user_tools::user_tools_install,
            commands::user_tools::user_tools_uninstall,
            commands::user_tools::user_tools_save_config,
            commands::user_tools::user_tools_get_config,
            // Workbench management: installed skills, project rules, hooks
            commands::workbench::skills_list_installed,
            commands::workbench::skills_uninstall,
            commands::webview_resources::webview_resources_register,
            commands::webview_resources::webview_resources_unregister,
            // Skill evolution (v0.5.0)
            commands::skill_evolution::promote_skill,
            commands::skill_evolution::discard_draft_skill,
            commands::skill_evolution::lock_skill,
            commands::skill_evolution::unlock_skill,
            commands::skill_evolution::pin_skill,
            commands::skill_evolution::unpin_skill,
            commands::skill_evolution::list_skill_revisions,
            commands::skill_evolution::list_skill_usage,
            commands::skill_evolution::curator_status,
            commands::skill_evolution::curator_run,
            commands::skill_evolution::curator_rollback,
            commands::skill_evolution::restore_archived_skill,
            commands::skill_evolution::get_skill_evolution_settings,
            commands::skill_evolution::save_skill_evolution_settings,
            commands::skills_migrate::skills_migrate_legacy_layout,
            commands::workbench::rules_list,
            commands::workbench::rules_read,
            commands::workbench::rules_write,
            commands::workbench::rules_delete,
            commands::workbench::rules_set_enabled,
            commands::workbench::hooks_get,
            commands::workbench::hooks_save,
            commands::workbench::hooks_run,
            // Slash commands (CodeBuddy presets)
            commands::slash_commands::slash_commands_list,
            commands::slash_commands::slash_commands_install,
            commands::slash_commands::slash_commands_resolve,
            // Project templates (.agentz rules + hooks)
            commands::project_templates::project_templates_list,
            commands::project_templates::project_apply_template,
            commands::project_templates::project_has_agentz,
            // Interactive UI (chat_ui tool)
            commands::interactive::respond_interactive_ui,
            commands::interactive::pending_interactive_ids,
            commands::interactive::respond_permission_request,
            commands::interactive::get_permission_preview,
            // File journal — Review / Undo of a turn's edits
            commands::journal::journal_list_changes,
            commands::journal::journal_get_turn_diffs,
            commands::journal::journal_get_pending_diff,
            commands::journal::journal_undo_turn,
            commands::journal::journal_list_pending,
            commands::journal::journal_keep,
            commands::journal::journal_undo,
            commands::journal::workspace_existing_files,
            // Workspace session restore (hot exit)
            commands::workspace::workspace_load,
            commands::workspace::workspace_save,
            commands::workspace::workspace_close_ack,
            commands::workspace::project_lock_acquire,
            commands::workspace::project_lock_release,
            // AgentZ Native Plugin Framework (v1)
            commands::native_plugins::native_plugin_list,
            commands::native_plugins::native_plugin_install,
            commands::native_plugins::native_plugin_uninstall,
            commands::native_plugins::native_plugin_set_enabled,
            commands::native_plugins::native_plugin_set_permissions,
            commands::native_plugins::native_plugin_read_ui_entry,
            commands::native_plugins::native_plugin_workspace_list,
            commands::native_plugins::native_plugin_workspace_read,
            commands::native_plugins::native_plugin_run_job,
            commands::native_plugins::native_plugin_cancel_job,
            commands::native_plugins::native_plugin_apply_artifact,
        ])
        .build(tauri::generate_context!())
        .expect("error while building the AgentZ desktop application")
        .run(|app, event| {
            if let tauri::RunEvent::Exit = event {
                if let Some(state) = app.try_state::<state::AppState>() {
                    // The remote agentz-server is asked to stop its own children
                    // before the SSH session is dropped. Run off this thread so a
                    // stuck transport cannot pin process exit.
                    let host = state.ext_host.clone();
                    let (done_tx, done_rx) = std::sync::mpsc::channel();
                    std::thread::spawn(move || {
                        tauri::async_runtime::block_on(host.shutdown_graceful());
                        let _ = done_tx.send(());
                    });
                    let _ = done_rx.recv_timeout(std::time::Duration::from_secs(4));
                    if state.background_runs.kill_all() > 0 {
                        // Local process trees, and remote kills sent over SSH.
                        std::thread::sleep(std::time::Duration::from_millis(2000));
                    }
                }
            }
        });
}
