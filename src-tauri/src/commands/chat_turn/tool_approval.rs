use std::collections::{HashMap, HashSet};
use std::path::{Path, PathBuf};
use std::sync::atomic::AtomicBool;
use std::sync::Arc;
use std::time::Duration;

use anyhow::{anyhow, Result};
use tauri::Manager;
use tokio::sync::{mpsc, Mutex};

use crate::commands::agents::{safe_id, sync_agents_to_kois, AgentManifest};
use crate::commands::data_scope::resolve_global_config_dir;
use crate::commands::system_prompt::subagent_system_prompt;
use crate::commands::teams::TeamManifest;
use crate::lsp::manager::LspManager;
use piscis_core::host::EventSink;
use piscis_kernel::agent::harness::config::{CompactionSettings, HarnessConfig};
use piscis_kernel::agent::messages::AgentEvent;
use piscis_kernel::agent::plan::PlanStore;
use piscis_kernel::agent::tool::{
    new_tool_registry_handle, ToolContext, ToolRegistry, ToolRegistryHandleExt,
};
use piscis_kernel::llm::{self, LlmMessage, MessageContent};
use piscis_kernel::policy::gate::PolicyGate;
use piscis_kernel::store::settings::{LlmProviderConfig, Settings};
use piscis_kernel::tools::NeutralToolsConfig;

use super::prompt_assembly::dependency_source_roots;

#[derive(Debug, Clone)]
pub(super) struct LlmRuntime {
    pub provider: String,
    pub model: String,
    pub api_key: String,
    pub base_url: String,
    pub max_tokens: u32,
    pub context_window: u32,
    pub options: llm::ClientOptions,
    pub stream: Option<bool>,
}

#[derive(Debug, Clone)]
pub(super) struct SettingsSnapshot {
    provider: String,
    model: String,
    custom_base_url: String,
    max_tokens: u32,
    temperature: Option<f32>,
    top_p: Option<f32>,
    thinking: Option<bool>,
    anthropic_api_key: String,
    openai_api_key: String,
    deepseek_api_key: String,
    qwen_api_key: String,
    minimax_api_key: String,
    zhipu_api_key: String,
    kimi_api_key: String,
    opencode_api_key: String,
}

pub(super) fn snapshot_settings(settings: &Settings) -> SettingsSnapshot {
    SettingsSnapshot {
        provider: settings.provider.clone(),
        model: settings.model.clone(),
        custom_base_url: settings.custom_base_url.clone(),
        max_tokens: settings.max_tokens,
        temperature: settings.temperature,
        top_p: settings.top_p,
        thinking: settings.thinking,
        anthropic_api_key: settings.anthropic_api_key.clone(),
        openai_api_key: settings.openai_api_key.clone(),
        deepseek_api_key: settings.deepseek_api_key.clone(),
        qwen_api_key: settings.qwen_api_key.clone(),
        minimax_api_key: settings.minimax_api_key.clone(),
        zhipu_api_key: settings.zhipu_api_key.clone(),
        kimi_api_key: settings.kimi_api_key.clone(),
        opencode_api_key: settings.opencode_api_key.clone(),
    }
}

pub(super) fn restore_settings(settings: &mut Settings, snap: SettingsSnapshot) {
    settings.provider = snap.provider;
    settings.model = snap.model;
    settings.custom_base_url = snap.custom_base_url;
    settings.max_tokens = snap.max_tokens;
    settings.temperature = snap.temperature;
    settings.top_p = snap.top_p;
    settings.thinking = snap.thinking;
    settings.anthropic_api_key = snap.anthropic_api_key;
    settings.openai_api_key = snap.openai_api_key;
    settings.deepseek_api_key = snap.deepseek_api_key;
    settings.qwen_api_key = snap.qwen_api_key;
    settings.minimax_api_key = snap.minimax_api_key;
    settings.zhipu_api_key = snap.zhipu_api_key;
    settings.kimi_api_key = snap.kimi_api_key;
    settings.opencode_api_key = snap.opencode_api_key;
}

fn set_provider_api_key(settings: &mut Settings, provider: &str, key: &str) {
    match provider {
        "anthropic" | "anthropic_custom" => settings.anthropic_api_key = key.to_string(),
        "openai" | "custom" => settings.openai_api_key = key.to_string(),
        "deepseek" => settings.deepseek_api_key = key.to_string(),
        "qwen" | "tongyi" => settings.qwen_api_key = key.to_string(),
        "minimax" => settings.minimax_api_key = key.to_string(),
        "zhipu" => settings.zhipu_api_key = key.to_string(),
        "kimi" | "moonshot" => settings.kimi_api_key = key.to_string(),
        "opencode" => settings.opencode_api_key = key.to_string(),
        _ => settings.openai_api_key = key.to_string(),
    }
}

pub(crate) fn apply_llm_provider(settings: &mut Settings, provider: &LlmProviderConfig) {
    let key = {
        let effective = provider.effective_api_key();
        if effective.trim().is_empty() {
            settings.active_api_key().to_string()
        } else {
            effective.to_string()
        }
    };
    settings.provider = provider.provider.clone();
    settings.model = provider.model.clone();
    settings.custom_base_url = provider.base_url.clone();
    if provider.max_tokens > 0 {
        settings.max_tokens = provider.max_tokens;
    }
    settings.temperature = provider.temperature;
    settings.top_p = provider.top_p;
    settings.thinking = provider.thinking;
    set_provider_api_key(settings, &provider.provider, &key);
}

const FAST_MODEL_HINTS: &[&str] = &[
    "haiku", "mini", "flash", "lite", "turbo", "instant", "air", "nano", "small",
];
const SMART_MODEL_HINTS: &[&str] = &[
    "opus", "sonnet", "pro", "o1", "o3", "o4", "r1", "reasoner", "max", "plus", "4o", "4.1", "4.5",
];

pub(super) fn auto_route_model(settings: &Settings, chat_mode: &str) -> Option<String> {
    let flag = std::env::var("CODEZ_AUTO_MODEL_ROUTING").unwrap_or_default();
    if flag != "1" && !flag.eq_ignore_ascii_case("true") {
        return None;
    }
    if settings.llm_providers.len() < 2 {
        return None;
    }
    let hints = if chat_mode == "plan" {
        FAST_MODEL_HINTS
    } else {
        SMART_MODEL_HINTS
    };
    settings
        .llm_providers
        .iter()
        .find(|p| {
            let m = p.model.to_lowercase();
            hints.iter().any(|h| m.contains(h))
        })
        .map(|p| p.id.clone())
}

fn effective_max_tokens(provider_max: u32, settings_max: u32) -> u32 {
    if provider_max > 0 {
        provider_max.max(1024)
    } else if settings_max > 0 {
        settings_max.max(1024)
    } else {
        8192
    }
}

pub(super) fn resolve_llm_runtime(
    settings: &Settings,
    model_id: Option<&str>,
) -> Result<LlmRuntime> {
    if let Some(id) = model_id.filter(|s| !s.trim().is_empty()) {
        let provider = settings
            .find_llm_provider(id)
            .ok_or_else(|| anyhow!("unknown model id '{id}'"))?;
        let api_key = {
            let key = provider.effective_api_key();
            if key.trim().is_empty() {
                settings.active_api_key().to_string()
            } else {
                key.to_string()
            }
        };
        if api_key.is_empty() {
            return Err(anyhow!("no API key configured for model '{id}'"));
        }
        return Ok(LlmRuntime {
            provider: provider.provider.clone(),
            model: provider.model.clone(),
            api_key,
            base_url: provider.base_url.clone(),
            max_tokens: effective_max_tokens(provider.max_tokens, settings.max_tokens),
            context_window: if provider.context_window > 0 {
                provider.context_window
            } else {
                settings.context_window
            },
            options: llm::ClientOptions {
                temperature: provider.temperature,
                top_p: provider.top_p,
                thinking: provider.thinking,
                session_id: None,
            },
            stream: provider.stream,
        });
    }

    if settings.model.trim().is_empty() {
        if let Some(first) = settings.llm_providers.first() {
            let api_key = {
                let key = first.effective_api_key();
                if key.trim().is_empty() {
                    settings.active_api_key().to_string()
                } else {
                    key.to_string()
                }
            };
            if api_key.is_empty() {
                return Err(anyhow!(
                    "no API key configured for provider '{}'",
                    first.provider
                ));
            }
            return Ok(LlmRuntime {
                provider: first.provider.clone(),
                model: first.model.clone(),
                api_key,
                base_url: first.base_url.clone(),
                max_tokens: effective_max_tokens(first.max_tokens, settings.max_tokens),
                context_window: if first.context_window > 0 {
                    first.context_window
                } else {
                    settings.context_window
                },
                options: llm::ClientOptions {
                    temperature: first.temperature,
                    top_p: first.top_p,
                    thinking: first.thinking,
                    session_id: None,
                },
                stream: first.stream,
            });
        }
    }

    let api_key = settings.active_api_key().to_string();
    if api_key.is_empty() {
        return Err(anyhow!(
            "no API key configured for provider '{}'",
            settings.provider
        ));
    }
    Ok(LlmRuntime {
        provider: settings.provider.clone(),
        model: settings.model.clone(),
        api_key,
        base_url: settings.custom_base_url.clone(),
        max_tokens: effective_max_tokens(0, settings.max_tokens),
        context_window: settings.context_window,
        options: llm::ClientOptions {
            temperature: settings.temperature,
            top_p: settings.top_p,
            thinking: settings.thinking,
            session_id: None,
        },
        stream: None,
    })
}

fn apply_model_id_to_settings(settings: &mut Settings, model_id: Option<&str>) {
    if let Some(id) = model_id.map(str::trim).filter(|s| !s.is_empty()) {
        if let Some(prov) = settings.find_llm_provider(id).cloned() {
            apply_llm_provider(settings, &prov);
        } else {
            settings.model = id.to_string();
        }
    }
}

fn resolve_koi_model_id(
    settings: &Settings,
    app: &tauri::AppHandle,
    koi_llm_provider_id: Option<&str>,
) -> Option<String> {
    if let Some(pid) = koi_llm_provider_id.filter(|s| !s.trim().is_empty()) {
        if settings.find_llm_provider(pid).is_some() {
            return Some(pid.to_string());
        }
    }
    let flash_id = resolve_global_config_dir(app)
        .ok()
        .and_then(|dir| crate::commands::flash::load_flash_provider_id(&dir));
    flash_id.filter(|id| settings.find_llm_provider(id).is_some())
}

pub(crate) fn materialize_headless_llm_settings(
    settings: &mut Settings,
    app: &tauri::AppHandle,
    koi_llm_provider_id: Option<&str>,
) {
    let model_id = resolve_koi_model_id(settings, app, koi_llm_provider_id);
    apply_model_id_to_settings(settings, model_id.as_deref());
    if settings.model.trim().is_empty() {
        if let Some(first) = settings.llm_providers.first().cloned() {
            apply_llm_provider(settings, &first);
        }
    }
}

pub(crate) fn resolve_koi_llm_provider_for_turn(
    db: &piscis_kernel::store::db::Database,
    config_dir: &Path,
    koi_id: &str,
) -> Option<String> {
    let _ = sync_agents_to_kois(db, config_dir);
    let koi = db.get_koi(koi_id).ok().flatten()?;
    if let Some(pid) = koi.llm_provider_id.filter(|s| !s.trim().is_empty()) {
        return Some(pid);
    }
    let handle = safe_id(&koi.name);
    if handle.is_empty() {
        return None;
    }
    AgentManifest::load(&config_dir.join("agents").join(&handle).join("agent.json"))
        .ok()
        .and_then(|m| m.llm_provider_id)
        .filter(|s| !s.trim().is_empty())
}

pub(super) fn resolve_team_coordinator_model_id(
    app: &tauri::AppHandle,
    db: &piscis_kernel::store::db::Database,
    settings: &Settings,
    team_id: &str,
    config_dir: &Path,
) -> Option<String> {
    if let Some(flash) = resolve_global_config_dir(app)
        .ok()
        .and_then(|dir| crate::commands::flash::load_flash_provider_id(&dir))
    {
        if settings.find_llm_provider(&flash).is_some() {
            return Some(flash);
        }
    }

    let _ = sync_agents_to_kois(db, config_dir);

    if let Ok(team) = TeamManifest::load_by_id(app, team_id) {
        for member in &team.members {
            let slug = safe_id(member);
            if slug.is_empty() {
                continue;
            }
            if let Ok(Some(koi)) = db.find_koi_by_name(&slug) {
                if let Some(pid) = koi.llm_provider_id.filter(|s| !s.trim().is_empty()) {
                    if settings.find_llm_provider(&pid).is_some() {
                        return Some(pid);
                    }
                }
            }
            if let Ok(manifest) =
                AgentManifest::load(&config_dir.join("agents").join(&slug).join("agent.json"))
            {
                if let Some(pid) = manifest.llm_provider_id.filter(|s| !s.trim().is_empty()) {
                    if settings.find_llm_provider(&pid).is_some() {
                        return Some(pid);
                    }
                }
            }
        }
    }

    settings.llm_providers.first().map(|p| p.id.clone())
}

const PLAN_MODE_DISABLED: &[&str] = &[
    "file_write",
    "file_edit",
    "shell",
    "code_run",
    "process_control",
    "elevate",
    "email",
    "ssh",
    "web_search",
    "memory_store",
    "plan_todo",
];

fn turn_devenv_tool() -> crate::tools::devenv::DevEnvTool {
    crate::tools::devenv::DevEnvTool::environment_only()
}

#[cfg(test)]
mod durable_devenv_wiring_tests {
    #[test]
    fn turn_constructor_has_no_legacy_plan_mutation_capability() {
        assert!(!super::turn_devenv_tool().updates_legacy_plan());
    }
}

#[cfg(test)]
mod subagent_final_report_tests {
    use super::*;

    fn msg(role: &str, text: &str) -> LlmMessage {
        LlmMessage {
            role: role.into(),
            content: MessageContent::text(text),
        }
    }

    #[test]
    fn report_request_keeps_task_and_history() {
        let run = vec![msg("assistant", "reading"), msg("user", "result")];
        let out = final_report_messages("find X", &run, 100_000);
        assert_eq!(out.len(), 4);
        assert_eq!(out[0].content.as_text(), "find X");
        assert_eq!(out[1].role, "assistant");
        assert_eq!(out[3].content.as_text(), SUBAGENT_FINAL_REPORT_PROMPT);
    }

    #[test]
    fn over_budget_drops_oldest_and_starts_on_assistant() {
        let big = "x".repeat(8_000);
        let run = vec![
            msg("assistant", &big),
            msg("user", &big),
            msg("assistant", "late call"),
            msg("user", "late result"),
        ];
        let fixed = llm::estimate_message_tokens(&msg("user", "t"))
            + llm::estimate_message_tokens(&msg("user", SUBAGENT_FINAL_REPORT_PROMPT));
        let out = final_report_messages("t", &run, fixed + 3_000);
        assert_eq!(out[0].content.as_text(), "t");
        assert_eq!(out[1].role, "assistant");
        assert_eq!(out[1].content.as_text(), "late call");
        assert_eq!(out.len(), 4);
    }
}

#[allow(clippy::too_many_arguments)]
pub(super) fn build_tool_registry(
    app: tauri::AppHandle,
    db: Arc<Mutex<piscis_kernel::store::db::Database>>,
    global_db: Arc<Mutex<piscis_kernel::store::db::Database>>,
    config_dir: PathBuf,
    skill_loader: Arc<Mutex<crate::skills::loader::SkillLoader>>,
    settings: Arc<Mutex<Settings>>,
    event_sink: Arc<dyn EventSink>,
    plan_store: PlanStore,
    chat_mode: &str,
    lsp_manager: Arc<LspManager>,
    user_tools_dir: Option<PathBuf>,
    extra_enabled_tools: &[String],
    enable_pool: bool,
    enable_skill_manage: bool,
    loop_halt: Arc<std::sync::atomic::AtomicBool>,
    api_connector_allowlist: Option<Vec<String>>,
    slash_tool_allowlist: Option<Vec<String>>,
    budget_scope: crate::runtime::task_budget::BudgetScope,
    background_registry: Option<Arc<piscis_kernel::background::BackgroundRegistry>>,
    bridge_slot: crate::runtime::subagent_bridge::BridgeSlot,
) -> ToolRegistry {
    let delegation_mode = crate::commands::delegation::load_config(&config_dir).mode;
    let mut builtin_tool_enabled = None;
    if chat_mode == "plan" {
        let mut map = HashMap::new();
        for name in PLAN_MODE_DISABLED {
            map.insert((*name).to_string(), false);
        }
        builtin_tool_enabled = Some(map);
    }
    if let Some(allow) = slash_tool_allowlist.filter(|a| !a.is_empty()) {
        if let Some(map) = crate::commands::slash_commands::tool_allowlist_map(&allow) {
            builtin_tool_enabled = Some(map);
        }
    }
    if !extra_enabled_tools.is_empty() {
        let map = builtin_tool_enabled.get_or_insert_with(HashMap::new);
        const PLAN_MODE_WRITE_TOOLS: &[&str] = &[
            "file_write",
            "file_edit",
            "shell",
            "code_run",
            "process_control",
            "elevate",
            "email",
            "ssh",
            "memory_store",
            "plan_todo",
        ];
        for name in extra_enabled_tools {
            if chat_mode == "plan" && PLAN_MODE_WRITE_TOOLS.contains(&name.as_str()) {
                continue;
            }
            map.insert(name.clone(), true);
        }
    }

    let (subagent_runtime, pool_event_sink) = if enable_pool {
        let (rt, sink) = crate::runtime::koi::pool_wiring(&app);
        (Some(rt), Some(sink))
    } else {
        (None, None)
    };

    let mut handle = new_tool_registry_handle();
    let cfg = NeutralToolsConfig {
        db: Some(db),
        settings: Some(settings),
        builtin_tool_enabled,
        user_tools_dir,
        event_sink: Some(event_sink),
        plan_store: Some(plan_store),
        pool_event_sink,
        subagent_runtime,
        coordinator_config: Default::default(),
        background_registry,
    };
    let db_for_delegate = cfg.db.clone();
    let settings_for_delegate = cfg.settings.clone();
    let plan_for_delegate = cfg.plan_store.clone();
    piscis_kernel::tools::register_neutral_tools(&mut handle, &cfg);

    if let Some(registry) = handle.as_registry_mut() {
        registry.register(Box::new(crate::tools::LspTool {
            lsp_manager: lsp_manager.clone(),
        }));
        registry.register(Box::new(crate::tools::ReadLintsTool {
            lsp_manager: lsp_manager.clone(),
        }));
        registry.register(Box::new(crate::tools::codebase_search::CodebaseSearchTool));
        registry.register(Box::new(crate::tools::graph_search::GraphSearchTool));
        registry.register(Box::new(crate::tools::graph_explore::GraphExploreTool));
        registry.register(Box::new(crate::tools::repo_memory::RepoMemoryTool));
        registry.register(Box::new(crate::tools::symbols::SymbolSearchTool));
        registry.register(Box::new(crate::tools::symbols::ImpactTool));
        if let Ok(config_dir) = crate::commands::data_scope::resolve_global_config_dir(&app) {
            registry.register(Box::new(crate::tools::api_connector::ApiConnectorTool {
                config_dir,
                allowed_ids: api_connector_allowlist,
            }));
        }
        registry.register(Box::new(crate::tools::chat_ui::ChatUiTool {
            app: app.clone(),
        }));
        registry.register(Box::new(crate::tools::chat_ui_patch::ChatUiPatchTool {
            app: app.clone(),
        }));
        registry.register(Box::new(crate::tools::chat_ui_listen::ChatUiListenTool {
            app: app.clone(),
        }));
        registry.register(Box::new(crate::tools::plan_mode_ui::PlanModeUiTool {
            app: app.clone(),
            loop_halt,
        }));
        if chat_mode == "plan" && delegation_mode.allows_research() {
            if let (Some(db), Some(settings), Some(plan)) = (
                db_for_delegate.clone(),
                settings_for_delegate.clone(),
                plan_for_delegate.clone(),
            ) {
                registry.register(Box::new(crate::tools::delegate::DelegateTool {
                    budget: budget_scope.clone(),
                    db,
                    settings,
                    plan_store: plan,
                    lsp_manager: lsp_manager.clone(),
                    app: app.clone(),
                }));
            }
        }
        if chat_mode != "plan" {
            if let (Some(db), Some(settings), Some(plan)) =
                (db_for_delegate, settings_for_delegate, plan_for_delegate)
            {
                if delegation_mode.allows_research() {
                    registry.register(Box::new(crate::tools::delegate::DelegateTool {
                        budget: budget_scope.clone(),
                        db: db.clone(),
                        settings: settings.clone(),
                        plan_store: plan.clone(),
                        lsp_manager: lsp_manager.clone(),
                        app: app.clone(),
                    }));
                    registry.register(Box::new(crate::tools::call_fish::CallFishTool {
                        budget: budget_scope.clone(),
                        db: db.clone(),
                        settings: settings.clone(),
                        plan_store: plan.clone(),
                        lsp_manager: lsp_manager.clone(),
                        app: app.clone(),
                    }));
                }
                if delegation_mode.allows_task() {
                    registry.register(Box::new(crate::tools::task::TaskTool {
                        budget: budget_scope.clone(),
                        db,
                        settings,
                        plan_store: plan,
                        lsp_manager,
                        app: app.clone(),
                        bridge: bridge_slot.clone(),
                    }));
                }
            }
            {
                let guarded_browser = app.state::<crate::state::AppState>().browser.guarded_tool();
                registry.register(Box::new(guarded_browser));
                registry.register(Box::new(crate::tools::terminal_read::TerminalReadTool {
                    terminals: app.state::<crate::state::AppState>().terminals.clone(),
                }));
            }
            registry.register(Box::new(turn_devenv_tool()));
            registry.register(Box::new(crate::tools::app_control::AppControlTool { app }));
            if enable_skill_manage {
                registry.register(Box::new(crate::tools::skill_manage::SkillManageTool {
                    db: global_db,
                    config_dir: config_dir.clone(),
                    loader: skill_loader,
                }));
            }
        }
    }

    handle
        .into_registry()
        .map_err(|_| "internal: tool registry handle type mismatch".to_string())
        .expect("tool registry")
}

pub(super) async fn register_mcp_and_connector_tools(
    registry: &mut ToolRegistry,
    settings: &Arc<Mutex<Settings>>,
    config_dir: &Path,
    skill_mcp_names: &HashSet<String>,
    enabled_connectors: &Option<Vec<String>>,
    agent: Option<&AgentManifest>,
) {
    let mcp_servers = { settings.lock().await.mcp_servers.clone() };
    if !mcp_servers.is_empty() {
        piscis_kernel::tools::register_mcp_tools(registry, &mcp_servers).await;
    }
    if !skill_mcp_names.is_empty() {
        let bound: Vec<piscis_kernel::store::settings::McpServerConfig> = mcp_servers
            .iter()
            .filter(|m| !m.enabled && skill_mcp_names.contains(&m.name))
            .map(|m| {
                let mut c = m.clone();
                c.enabled = true;
                c
            })
            .collect();
        if !bound.is_empty() {
            piscis_kernel::tools::register_mcp_tools(registry, &bound).await;
        }
    }
    match enabled_connectors {
        Some(ids) => {
            let selected =
                crate::commands::connectors::resolve_named_connector_mcp_configs(config_dir, ids);
            if !selected.is_empty() {
                crate::commands::connectors::register_connector_mcp_tools(
                    registry,
                    config_dir,
                    &selected,
                )
                .await;
            }
        }
        None => {
            let connector_configs =
                crate::commands::connectors::resolve_connector_mcp_configs(config_dir);
            if !connector_configs.is_empty() {
                crate::commands::connectors::register_connector_mcp_tools(
                    registry,
                    config_dir,
                    &connector_configs,
                )
                .await;
            }
            if let Some(agent) = agent {
                if !agent.connectors.is_empty() {
                    let already: HashSet<String> =
                        connector_configs.iter().map(|c| c.name.clone()).collect();
                    let agent_connectors: Vec<piscis_kernel::store::settings::McpServerConfig> =
                        crate::commands::connectors::resolve_named_connector_mcp_configs(
                            config_dir,
                            &agent.connectors,
                        )
                        .into_iter()
                        .filter(|c| !already.contains(&c.name))
                        .collect();
                    if !agent_connectors.is_empty() {
                        crate::commands::connectors::register_connector_mcp_tools(
                            registry,
                            config_dir,
                            &agent_connectors,
                        )
                        .await;
                    }
                }
            }
        }
    }
}

fn build_subagent_registry(
    app: tauri::AppHandle,
    db: Arc<Mutex<piscis_kernel::store::db::Database>>,
    settings: Arc<Mutex<Settings>>,
    event_sink: Arc<dyn EventSink>,
    plan_store: PlanStore,
    lsp_manager: Arc<LspManager>,
    writable: bool,
) -> ToolRegistry {
    let config_dir = resolve_global_config_dir(&app).unwrap_or_else(|_| PathBuf::from("."));
    let skills_root = crate::skills::service::skills_root_from_config_dir(&config_dir);
    let skill_loader = Arc::new(Mutex::new(crate::skills::loader::SkillLoader::new(
        skills_root,
    )));
    build_tool_registry(
        app,
        db.clone(),
        db,
        config_dir,
        skill_loader,
        settings,
        event_sink,
        plan_store,
        if writable { "agent" } else { "plan" },
        lsp_manager,
        None,
        &[],
        false,
        false,
        Arc::new(std::sync::atomic::AtomicBool::new(false)),
        None,
        None,
        crate::runtime::task_budget::BudgetScope::default(),
        Some(piscis_kernel::background::shared_default_registry()),
        Default::default(),
    )
}

#[allow(clippy::too_many_arguments)]
pub(crate) async fn run_subagent_research(
    app: tauri::AppHandle,
    db: Arc<Mutex<piscis_kernel::store::db::Database>>,
    settings: Arc<Mutex<Settings>>,
    plan_store: PlanStore,
    lsp_manager: Arc<LspManager>,
    workspace_root: String,
    task: String,
    cancel: Arc<AtomicBool>,
    budget: crate::runtime::task_budget::BudgetScope,
    progress: Option<SubagentProgressTarget>,
) -> Result<String> {
    let system_prompt = subagent_system_prompt(&workspace_root);
    run_subagent_with_prompt(
        app,
        db,
        settings,
        plan_store,
        lsp_manager,
        workspace_root,
        system_prompt,
        task,
        cancel,
        budget,
        progress,
    )
    .await
}

#[allow(clippy::too_many_arguments)]
pub(crate) async fn run_subagent_with_prompt(
    app: tauri::AppHandle,
    db: Arc<Mutex<piscis_kernel::store::db::Database>>,
    settings: Arc<Mutex<Settings>>,
    plan_store: PlanStore,
    lsp_manager: Arc<LspManager>,
    workspace_root: String,
    system_prompt: String,
    task: String,
    cancel: Arc<AtomicBool>,
    budget: crate::runtime::task_budget::BudgetScope,
    progress: Option<SubagentProgressTarget>,
) -> Result<String> {
    let options = SubagentOptions {
        progress,
        ..Default::default()
    };
    run_subagent_with_options(
        app,
        db,
        settings,
        plan_store,
        lsp_manager,
        workspace_root,
        system_prompt,
        task,
        cancel,
        budget,
        options,
    )
    .await
    .map(|o| o.text)
}

/// Per-run overrides resolved from a registered agent manifest.
#[derive(Default, Clone)]
pub(crate) struct SubagentOptions {
    /// Agent-specific provider id; wins over the global flash model.
    pub provider_id: Option<String>,
    /// Effective capability set; `None` applies the default (read-only, no
    /// delegation, no team-pool tools).
    pub caps: Option<crate::runtime::subagent_policy::EffectiveCaps>,
    pub max_iterations: Option<u32>,
    pub timeout_secs: Option<u64>,
    /// Build the agent-mode registry (write tools) instead of the read-only one.
    pub writable: bool,
    /// Hook chain for the sub-agent's tool calls. Writable runs must pass the
    /// parent's approval/journal chain (see `runtime::subagent_bridge`).
    pub hooks: Option<Arc<dyn piscis_kernel::agent::hooks::AgentHooks>>,
    /// Parent chat tool call this run belongs to. When set, each iteration and
    /// tool call is mirrored onto that session so the open bubble can show
    /// progress before the final report.
    pub progress: Option<SubagentProgressTarget>,
}

/// Where a sub-agent's live steps should appear in the parent transcript.
#[derive(Clone)]
pub(crate) struct SubagentProgressTarget {
    pub session_id: String,
    pub tool_id: String,
}

fn tool_detail(input: &serde_json::Value) -> String {
    const KEYS: &[&str] = &["path", "command", "query", "pattern", "url", "file"];
    for key in KEYS {
        if let Some(text) = input.get(*key).and_then(|v| v.as_str()) {
            let one: String = text
                .chars()
                .filter(|c| *c != '\n' && *c != '\r')
                .take(80)
                .collect();
            if !one.is_empty() {
                return one;
            }
        }
    }
    String::new()
}

fn emit_subagent_step(
    app: &tauri::AppHandle,
    progress: Option<&SubagentProgressTarget>,
    step_id: &str,
    iteration: u32,
    phase: &str,
    status: &str,
    name: &str,
    detail: &str,
) {
    let Some(progress) = progress else { return };
    use tauri::Emitter;
    if let Err(e) = app.emit(
        crate::commands::chat::CHAT_EVENT,
        serde_json::json!({
            "sessionId": progress.session_id,
            "channel": "agent_event",
            "payload": {
                "type": "subagent_progress",
                "tool_id": progress.tool_id,
                "step_id": step_id,
                "iteration": iteration,
                "phase": phase,
                "status": status,
                "name": name,
                "detail": detail,
            }
        }),
    ) {
        tracing::debug!("sub-agent progress event not delivered: {e}");
    }
}

pub(crate) struct SubagentOutcome {
    /// Distinct workspace paths the sub-agent wrote or edited.
    pub edited_paths: Vec<String>,
    pub text: String,
    pub input_tokens: u32,
    pub output_tokens: u32,
    pub tool_calls: u32,
    pub timed_out: bool,
    pub model_fallback: bool,
}

/// Failure of one sub-agent attempt. `retryable` means nothing ran yet (model
/// could not be resolved, or the first LLM call failed before any tool use),
/// so retrying on the parent's model cannot repeat side effects.
struct SubagentAttemptError {
    error: anyhow::Error,
    retryable: bool,
}

impl SubagentAttemptError {
    fn fatal(error: anyhow::Error) -> Self {
        Self { error, retryable: false }
    }
}

/// Runs a sub-agent on its preferred model (agent manifest, then the global
/// flash model). If that model cannot serve the run - e.g. its API key
/// expired - retry once on the parent's model: the parent turn is already
/// working with it, so the sub-agent can too.
#[allow(clippy::too_many_arguments)]
pub(crate) async fn run_subagent_with_options(
    app: tauri::AppHandle,
    db: Arc<Mutex<piscis_kernel::store::db::Database>>,
    settings: Arc<Mutex<Settings>>,
    plan_store: PlanStore,
    lsp_manager: Arc<LspManager>,
    workspace_root: String,
    system_prompt: String,
    task: String,
    cancel: Arc<AtomicBool>,
    budget: crate::runtime::task_budget::BudgetScope,
    options: SubagentOptions,
) -> Result<SubagentOutcome> {
    let first = run_subagent_attempt(
        app.clone(),
        db.clone(),
        settings.clone(),
        plan_store.clone(),
        lsp_manager.clone(),
        workspace_root.clone(),
        system_prompt.clone(),
        task.clone(),
        cancel.clone(),
        budget.clone(),
        options.clone(),
        false,
    )
    .await;
    match first {
        Ok(outcome) => Ok(outcome),
        Err(e) if e.retryable && !cancel.load(std::sync::atomic::Ordering::Relaxed) => {
            tracing::warn!("sub-agent failed on its own model, retrying on the parent model: {}", e.error);
            run_subagent_attempt(
                app,
                db,
                settings,
                plan_store,
                lsp_manager,
                workspace_root,
                system_prompt,
                task,
                cancel,
                budget,
                options,
                true,
            )
            .await
            .map(|mut o| {
                o.model_fallback = true;
                o
            })
            .map_err(|e2| e2.error.context(format!("(first attempt: {})", e.error)))
        }
        Err(e) => Err(e.error),
    }
}

#[allow(clippy::too_many_arguments)]
async fn run_subagent_attempt(
    app: tauri::AppHandle,
    db: Arc<Mutex<piscis_kernel::store::db::Database>>,
    settings: Arc<Mutex<Settings>>,
    plan_store: PlanStore,
    lsp_manager: Arc<LspManager>,
    workspace_root: String,
    system_prompt: String,
    task: String,
    cancel: Arc<AtomicBool>,
    budget: crate::runtime::task_budget::BudgetScope,
    options: SubagentOptions,
    use_parent_model: bool,
) -> std::result::Result<SubagentOutcome, SubagentAttemptError> {
    let max_concurrent = crate::commands::data_scope::resolve_global_config_dir(&app)
        .map(|d| crate::commands::delegation::load_config(&d).max_concurrent)
        .unwrap_or(crate::commands::delegation::DEFAULT_MAX_CONCURRENT);
    let _slot = crate::commands::delegation::try_acquire(max_concurrent)
        .map_err(|e| SubagentAttemptError::fatal(anyhow!(e)))?;
    let flash_id = crate::commands::data_scope::resolve_global_config_dir(&app)
        .ok()
        .and_then(|dir| crate::commands::flash::load_flash_provider_id(&dir));
    let (runtime, model_fallback) = {
        let s = settings.lock().await;
        let preferred = if use_parent_model {
            None
        } else {
            options
                .provider_id
                .clone()
                .filter(|id| s.find_llm_provider(id).is_some())
                .or_else(|| flash_id.filter(|id| s.find_llm_provider(id).is_some()))
        };
        let fallback = preferred.is_none();
        // A preferred model with no usable key fails here; the caller then
        // retries on the parent's model. The parent's own model failing is final.
        let rt = resolve_llm_runtime(&s, preferred.as_deref()).map_err(|e| SubagentAttemptError {
            error: e,
            retryable: preferred.is_some(),
        })?;
        (rt, fallback)
    };

    let progress_app = app.clone();
    let mut registry = build_subagent_registry(
        app,
        db.clone(),
        settings.clone(),
        Arc::new(NullEventSink),
        plan_store,
        lsp_manager,
        options.writable,
    );
    crate::tools::remote_fs::install_if_remote(&mut registry, &workspace_root);

    // Capability enforcement: the default set strips delegation (depth stays
    // at 1) and team-pool tools; manifest allowlists only ever narrow further.
    let caps = options.caps.clone().unwrap_or_else(|| {
        crate::runtime::subagent_policy::resolve(
            &Default::default(),
            &Default::default(),
            &Default::default(),
        )
    });
    registry.retain(|t| caps.permits(t.name()));

    if !options.writable {
        crate::runtime::approval::restrict_background_with_read_roots(
            &mut registry,
            dependency_source_roots(),
        );
    }
    let (
        context_window,
        read_timeout,
        policy_mode,
        rate,
        allow_outside,
        threshold,
        fallback,
        compaction,
        tool_settings,
        default_iterations,
        default_timeout_secs,
    ) = {
        let s = settings.lock().await;
        (
            runtime.context_window,
            s.llm_read_timeout_secs.max(30),
            s.policy_mode.clone(),
            s.tool_rate_limit_per_minute,
            s.allow_outside_workspace,
            s.auto_compact_input_tokens_threshold,
            s.fallback_models.clone(),
            CompactionSettings::from_settings(&s),
            Arc::new(piscis_kernel::agent::tool::ToolSettings::from_settings(&s)),
            subagent_default_iterations(s.subagent_max_iterations, s.max_iterations),
            if s.subagent_timeout_secs > 0 {
                u64::from(s.subagent_timeout_secs)
            } else {
                SUBAGENT_DEFAULT_TIMEOUT_SECS
            },
        )
    };

    let client = llm::build_client_with_options(
        &runtime.provider,
        &runtime.api_key,
        if runtime.base_url.is_empty() {
            None
        } else {
            Some(&runtime.base_url)
        },
        read_timeout,
        runtime.options.clone(),
    );
    let client = budget.guard(client);

    let policy = Arc::new(
        PolicyGate::with_profile_and_flags(&workspace_root, &policy_mode, rate, allow_outside)
            .with_extra_read_roots(dependency_source_roots()),
    );

    let mut harness = HarnessConfig::for_scheduler(
        runtime.model.clone(),
        fallback,
        Arc::new(registry),
        policy,
        system_prompt,
        runtime.max_tokens,
        context_window,
        Some(false),
        threshold,
        compaction,
        db.clone(),
    );
    if let Some(hooks) = options.hooks.clone() {
        harness = harness.with_hooks(hooks);
    }
    let agent = harness.into_agent_loop(client, None, None);

    let session_id = format!(
        "subagent-{}",
        chrono::Utc::now().timestamp_nanos_opt().unwrap_or_default()
    );
    let ctx = ToolContext {
        session_id: session_id.clone(),
        workspace_root: PathBuf::from(&workspace_root),
        bypass_permissions: false,
        settings: tool_settings,
        max_iterations: Some(options.max_iterations.filter(|n| *n > 0).unwrap_or(default_iterations)),
        memory_owner_id: "piscis".to_string(),
        pool_session_id: None,
        tool_use_id: None,
        cancel: cancel.clone(),
        loop_halt: None,
    };

    let messages = vec![LlmMessage {
        role: "user".into(),
        content: MessageContent::text(&task),
    }];

    let (tx, mut rx) = mpsc::channel::<AgentEvent>(256);
    let progress = options.progress.clone();
    let collector = tokio::spawn(async move {
        let mut text = String::new();
        let mut tool_calls = 0u32;
        let mut tokens = (0u32, 0u32);
        let mut edited: Vec<String> = Vec::new();
        let mut iteration = 0u32;
        let mut think_open = false;
        // Tool steps that started but never reported an end (timeout, cancel).
        let mut open_tools: Vec<(String, String)> = Vec::new();
        while let Some(event) = rx.recv().await {
            match event {
                AgentEvent::TextDelta { delta } => text.push_str(&delta),
                AgentEvent::TextSegmentStart { iteration: n } => {
                    if think_open {
                        emit_subagent_step(
                            &progress_app,
                            progress.as_ref(),
                            &format!("think-{iteration}"),
                            iteration,
                            "thinking",
                            "done",
                            "",
                            "",
                        );
                    }
                    iteration = n;
                    think_open = true;
                    emit_subagent_step(
                        &progress_app,
                        progress.as_ref(),
                        &format!("think-{iteration}"),
                        iteration,
                        "thinking",
                        "running",
                        "",
                        "",
                    );
                }
                AgentEvent::ToolStart { id, name, input, .. } => {
                    tool_calls += 1;
                    // Narration emitted before a tool call is a plan, not the
                    // findings. Keep only text that arrives after the last tool.
                    text.clear();
                    if think_open {
                        emit_subagent_step(
                            &progress_app,
                            progress.as_ref(),
                            &format!("think-{iteration}"),
                            iteration,
                            "thinking",
                            "done",
                            "",
                            "",
                        );
                        think_open = false;
                    }
                    open_tools.push((id.clone(), name.clone()));
                    emit_subagent_step(
                        &progress_app,
                        progress.as_ref(),
                        &id,
                        iteration,
                        "tool",
                        "running",
                        &name,
                        &tool_detail(&input),
                    );
                    if matches!(name.as_str(), "file_write" | "file_edit") {
                        if let Some(p) = input.get("path").and_then(|v| v.as_str()) {
                            if !edited.iter().any(|e| e == p) {
                                edited.push(p.to_string());
                            }
                        }
                    }
                }
                AgentEvent::ToolEnd { id, name, is_error, .. } => {
                    open_tools.retain(|(open_id, _)| open_id != &id);
                    emit_subagent_step(
                        &progress_app,
                        progress.as_ref(),
                        &id,
                        iteration,
                        "tool",
                        if is_error { "error" } else { "done" },
                        &name,
                        "",
                    );
                }
                AgentEvent::Done {
                    total_input_tokens,
                    total_output_tokens,
                } => {
                    tokens = (total_input_tokens, total_output_tokens);
                    break;
                }
                _ => {}
            }
        }
        // The stream can end without a closing event for the last thought or a
        // running tool; settle them so the card never shows "running" forever.
        if think_open {
            emit_subagent_step(
                &progress_app,
                progress.as_ref(),
                &format!("think-{iteration}"),
                iteration,
                "thinking",
                "done",
                "",
                "",
            );
        }
        for (id, name) in open_tools {
            emit_subagent_step(&progress_app, progress.as_ref(), &id, iteration, "tool", "error", &name, "");
        }
        (text, tool_calls, tokens, edited)
    });

    let timeout_secs = options.timeout_secs.filter(|n| *n > 0).unwrap_or(default_timeout_secs);
    let run_fut = agent.run(messages, tx, cancel.clone(), ctx);
    let run_res = tokio::time::timeout(Duration::from_secs(timeout_secs), run_fut).await;
    let (raw_text, tool_calls, (mut input_tokens, mut output_tokens), edited_paths) =
        match collector.await {
            Ok(collected) => collected,
            Err(e) => {
                tracing::warn!("sub-agent event collector failed: {e}");
                Default::default()
            }
        };
    // A thinking-only trace is not a report. Drop it so the follow-up below
    // still asks for findings instead of returning the plan as the result.
    let mut text = piscis_kernel::agent::loop_::visible_model_text(&raw_text);

    // A run that spends every iteration on tool calls ends without a report.
    // Ask once more, with no tools offered, for findings from what it gathered.
    if let Ok(Ok((final_messages, _, _))) = &run_res {
        if text.trim().is_empty() && !cancel.load(std::sync::atomic::Ordering::Relaxed) {
            let tool_defs = agent
                .registry
                .to_tool_defs(piscis_kernel::agent::tool::ToolDefMode::Minimal);
            let budget = llm::compute_context_budget(context_window, runtime.max_tokens)
                .saturating_sub(llm::estimate_request_overhead_tokens(
                    Some(&agent.system_prompt),
                    &tool_defs,
                ));
            let messages = final_report_messages(&task, final_messages, budget);
            let req = llm::LlmRequest {
                messages,
                system: Some(agent.system_prompt.clone()),
                // Providers reject tool_use history without tool definitions;
                // the prompt forbids further calls.
                tools: tool_defs,
                model: runtime.model.clone(),
                max_tokens: runtime.max_tokens,
                stream: false,
                vision_override: Some(false),
            };
            match tokio::time::timeout(Duration::from_secs(120), agent.client.complete(req)).await {
                Ok(Ok(resp)) => {
                    input_tokens = input_tokens.saturating_add(resp.input_tokens);
                    output_tokens = output_tokens.saturating_add(resp.output_tokens);
                    text = piscis_kernel::agent::loop_::visible_model_text(&resp.content);
                }
                Ok(Err(e)) => tracing::warn!("sub-agent final report request failed: {e}"),
                Err(_) => tracing::warn!("sub-agent final report request timed out"),
            }
        }
        // Last resort: the direct request failed or was empty too. Hand the
        // parent whatever text the run produced, clearly labelled, rather than
        // an empty report.
        if text.trim().is_empty() && !raw_text.trim().is_empty() {
            text = format!(
                "[sub-agent gave no final report; its last output follows, unverified]\n{}",
                raw_text.trim()
            );
        }
    }

    crate::runtime::subagent_policy::record_run(
        matches!(run_res, Ok(Ok(_))),
        input_tokens,
        output_tokens,
        tool_calls,
        model_fallback,
    );

    match run_res {
        Ok(Ok(_)) => Ok(SubagentOutcome {
            edited_paths,
            text,
            input_tokens,
            output_tokens,
            tool_calls,
            timed_out: false,
            model_fallback,
        }),
        Ok(Err(e)) => Err(SubagentAttemptError {
            error: anyhow!("sub-agent failed: {e}"),
            // Only when this attempt used a non-parent model and had no
            // side effects yet; the parent's model is the last resort.
            retryable: !model_fallback
                && tool_calls == 0
                && edited_paths.is_empty(),
        }),
        Err(_) => Ok(SubagentOutcome {
            edited_paths,
            text: format!(
                "{text}\n\n[sub-agent timed out after {timeout_secs}s — partial findings above]"
            ),
            input_tokens,
            output_tokens,
            tool_calls,
            timed_out: true,
            model_fallback,
        }),
    }
}

const SUBAGENT_DEFAULT_TIMEOUT_SECS: u64 = 900;

/// Configured cap, or half the main agent's when unset (at least 10).
fn subagent_default_iterations(configured: u32, main: u32) -> u32 {
    if configured > 0 {
        configured
    } else {
        (main / 2).max(10)
    }
}

const SUBAGENT_FINAL_REPORT_PROMPT: &str = "You have used up your step budget. Do not call any more tools. \
Write your findings report now from the information you already gathered: what you found (with file paths), \
what remains uncertain, and what you did not get to.";

/// The sub-agent's own conversation (the run returns only what it appended,
/// so the task brief is put back in front), trimmed oldest-first to `budget`,
/// followed by the request for a report.
fn final_report_messages(task: &str, run_messages: &[LlmMessage], budget: usize) -> Vec<LlmMessage> {
    let mut history = run_messages.to_vec();
    piscis_kernel::agent::loop_::compact_trim_tool_results(&mut history, 2_000);
    let prompt = LlmMessage {
        role: "user".into(),
        content: MessageContent::text(SUBAGENT_FINAL_REPORT_PROMPT),
    };
    let task_msg = LlmMessage {
        role: "user".into(),
        content: MessageContent::text(task),
    };
    let fixed = llm::estimate_message_tokens(&task_msg) + llm::estimate_message_tokens(&prompt);
    let mut total: usize = fixed + history.iter().map(llm::estimate_message_tokens).sum::<usize>();
    let mut start = 0;
    while start < history.len() && total > budget {
        total -= llm::estimate_message_tokens(&history[start]);
        start += 1;
    }
    // Never begin on a tool result whose call was dropped.
    while start < history.len() && history[start].role != "assistant" {
        start += 1;
    }
    let mut messages = Vec::with_capacity(history.len() - start + 2);
    messages.push(task_msg);
    messages.extend(history.drain(start..));
    messages.push(prompt);
    messages
}

struct NullEventSink;

impl EventSink for NullEventSink {
    fn emit_session(&self, _session_id: &str, _event: &str, _payload: serde_json::Value) {}
    fn emit_broadcast(&self, _event: &str, _payload: serde_json::Value) {}
}
