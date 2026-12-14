import { useMemo, useState, type ReactNode } from "react";
import { useTranslation } from "react-i18next";
import DropdownSelect from "../../../components/DropdownSelect";
import {
  fetchProviderModels,
  type DiscoveredModel,
  type LlmProviderConfig,
  type LlmSettings,
} from "../../../services/tauri/settings";

export const LLM_PROVIDER_KEYS = [
  "anthropic",
  "anthropic_custom",
  "openai",
  "deepseek",
  "qwen",
  "minimax",
  "zhipu",
  "kimi",
  "opencode",
  "custom",
] as const;

export const LLM_PROVIDER_BASE_URLS: Record<string, string> = {
  anthropic: "https://api.anthropic.com",
  anthropic_custom: "https://api.example.com",
  openai: "https://api.openai.com/v1",
  deepseek: "https://api.deepseek.com/v1",
  qwen: "https://dashscope.aliyuncs.com/compatible-mode/v1",
  minimax: "https://api.minimax.io/v1",
  zhipu: "https://api.z.ai/api/paas/v4",
  kimi: "https://api.moonshot.cn/v1",
  opencode: "https://opencode.ai/inference/go/openai/v1",
  custom: "https://api.example.com/v1",
};

export const LLM_MODEL_PLACEHOLDERS: Record<string, string> = {
  anthropic: "claude-sonnet-4-5",
  anthropic_custom: "claude-sonnet-4-5",
  openai: "gpt-4o",
  deepseek: "deepseek-chat",
  qwen: "qwen3-max",
  minimax: "MiniMax-M2.5",
  zhipu: "glm-5",
  kimi: "kimi-k2.5",
  opencode: "kimi-k3",
  custom: "your-model-id",
};

export const LLM_KEY_FIELDS: Record<string, keyof LlmSettings> = {
  anthropic: "anthropic_api_key",
  anthropic_custom: "anthropic_api_key",
  openai: "openai_api_key",
  deepseek: "deepseek_api_key",
  qwen: "qwen_api_key",
  minimax: "minimax_api_key",
  zhipu: "zhipu_api_key",
  kimi: "kimi_api_key",
  opencode: "opencode_api_key",
  custom: "openai_api_key",
};

export function normalizeBaseUrl(url: string | undefined): string {
  return (url ?? "").trim().replace(/\/+$/, "").toLowerCase();
}

export function providerGroupKey(provider: string, baseUrl: string | undefined): string {
  return `${provider}::${normalizeBaseUrl(baseUrl)}`;
}

export function makeModelProfileId(
  provider: string,
  modelId: string,
  existingIds: Set<string>,
): string {
  const cleanProvider = provider.replace(/[^a-zA-Z0-9_-]+/g, "-").replace(/^-+|-+$/g, "") || "llm";
  const cleanModel = modelId
    .replace(/[^a-zA-Z0-9._-]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 48);
  const base = `${cleanProvider}-${cleanModel || "model"}`;
  if (!existingIds.has(base)) return base;
  let suffix = 2;
  while (existingIds.has(`${base}-${suffix}`)) {
    suffix += 1;
  }
  return `${base}-${suffix}`;
}

export interface ProviderGroup {
  key: string;
  provider: string;
  base_url: string;
  draftId?: string;
  draftApiKey?: string;
  models: LlmProviderConfig[];
}

interface DraftProvider {
  draftId: string;
  provider: string;
  base_url: string;
  api_key: string;
}

export function groupLlmProviders(
  providers: LlmProviderConfig[],
  drafts: DraftProvider[] = [],
): ProviderGroup[] {
  const map = new Map<string, ProviderGroup>();
  for (const item of providers) {
    const key = providerGroupKey(item.provider, item.base_url);
    const existing = map.get(key);
    if (existing) {
      existing.models.push(item);
    } else {
      map.set(key, {
        key,
        provider: item.provider,
        base_url: item.base_url,
        models: [item],
      });
    }
  }
  for (const draft of drafts) {
    const key = providerGroupKey(draft.provider, draft.base_url);
    if (!map.has(key)) {
      map.set(key, {
        key,
        provider: draft.provider,
        base_url: draft.base_url,
        draftId: draft.draftId,
        draftApiKey: draft.api_key,
        models: [],
      });
    }
  }
  return Array.from(map.values());
}

export interface LlmProvidersSectionProps {
  form: LlmSettings;
  secretPresence: Record<string, boolean>;
  pendingSecretDeletes: string[];
  flashProviderId: string | null;
  providerLabel: (provider: string) => string;
  onChangeProviders: (next: LlmProviderConfig[]) => void;
  onSetDefaultModel: (provider: string, model: string, baseUrl: string, typedApiKey?: string) => void;
  onSetFlashProvider: (id: string | null) => void;
  onQueueSecretDeletes: (refs: string[]) => void;
  onClearSecretDeletes: (refs: string[]) => void;
  renderModelSampling: (
    model: LlmProviderConfig,
    onPatch: (patch: Partial<LlmProviderConfig>) => void,
  ) => ReactNode;
}

interface FetchState {
  loading: boolean;
  error: string | null;
  models: DiscoveredModel[];
  open: boolean;
  filter: string;
}

export default function LlmProvidersSection({
  form,
  secretPresence,
  pendingSecretDeletes,
  flashProviderId,
  providerLabel,
  onChangeProviders,
  onSetDefaultModel,
  onSetFlashProvider,
  onQueueSecretDeletes,
  onClearSecretDeletes,
  renderModelSampling,
}: LlmProvidersSectionProps) {
  const { t } = useTranslation();
  const [drafts, setDrafts] = useState<DraftProvider[]>([]);
  const [expandedGroups, setExpandedGroups] = useState<Record<string, boolean>>({});
  const [showKeys, setShowKeys] = useState<Record<string, boolean>>({});
  const [typedKeys, setTypedKeys] = useState<Record<string, string>>({});
  const [manualInputs, setManualInputs] = useState<Record<string, string>>({});
  const [expandedModels, setExpandedModels] = useState<Record<string, boolean>>({});
  const [fetchStates, setFetchStates] = useState<Record<string, FetchState>>({});

  const groups = useMemo(
    () => groupLlmProviders(form.llm_providers, drafts),
    [form.llm_providers, drafts],
  );

  const builtinKeyRef = (provider: string): string => {
    const field = LLM_KEY_FIELDS[provider] ?? "openai_api_key";
    return `model:${String(field).replace(/_api_key$/, "")}`;
  };

  const groupHasSavedKey = (group: ProviderGroup): boolean => {
    if ((typedKeys[group.key] ?? group.draftApiKey ?? "").trim().length > 0) return true;
    const anyModelSaved = group.models.some((m) => {
      const ref = `provider:${m.id}`;
      return (
        m.api_key.trim().length > 0 ||
        (secretPresence[ref] && !pendingSecretDeletes.includes(ref))
      );
    });
    if (anyModelSaved) return true;
    const builtinRef = builtinKeyRef(group.provider);
    if (
      secretPresence[builtinRef] &&
      !pendingSecretDeletes.includes(builtinRef) &&
      (normalizeBaseUrl(group.base_url) === "" ||
        normalizeBaseUrl(group.base_url) === normalizeBaseUrl(form.custom_base_url))
    ) {
      return true;
    }
    return false;
  };

  const handleAddProviderCard = () => {
    const draftId = `draft-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
    const defaultProvider = "anthropic_custom";
    const defaultBase = "";
    const newDraft: DraftProvider = {
      draftId,
      provider: defaultProvider,
      base_url: defaultBase,
      api_key: "",
    };
    const key = providerGroupKey(defaultProvider, defaultBase);
    setDrafts((prev) => [...prev, newDraft]);
    setExpandedGroups((prev) => ({ ...prev, [key]: true }));
  };

  const updateGroupConnection = (
    group: ProviderGroup,
    patch: { provider?: string; base_url?: string },
  ) => {
    const nextProvider = patch.provider ?? group.provider;
    let nextBase = patch.base_url ?? group.base_url;
    if (patch.provider && patch.base_url === undefined) {
      const prevDefault = LLM_PROVIDER_BASE_URLS[group.provider] ?? "";
      if (!nextBase.trim() || nextBase === prevDefault) {
        nextBase =
          nextProvider === "custom" || nextProvider === "anthropic_custom"
            ? ""
            : (LLM_PROVIDER_BASE_URLS[nextProvider] ?? "");
      }
    }
    const oldKey = group.key;
    const newKey = providerGroupKey(nextProvider, nextBase);

    if (group.models.length > 0) {
      onChangeProviders(
        form.llm_providers.map((item) =>
          providerGroupKey(item.provider, item.base_url) === oldKey
            ? { ...item, provider: nextProvider, base_url: nextBase }
            : item,
        ),
      );
    }
    if (group.draftId) {
      setDrafts((prev) =>
        prev.map((d) =>
          d.draftId === group.draftId
            ? { ...d, provider: nextProvider, base_url: nextBase }
            : d,
        ),
      );
    }
    if (oldKey !== newKey) {
      setExpandedGroups((prev) => ({ ...prev, [newKey]: true }));
      if (typedKeys[oldKey] !== undefined) {
        setTypedKeys((prev) => ({ ...prev, [newKey]: prev[oldKey] }));
      }
      if (fetchStates[oldKey]) {
        setFetchStates((prev) => ({ ...prev, [newKey]: prev[oldKey] }));
      }
    }
  };

  const updateGroupApiKey = (group: ProviderGroup, value: string) => {
    setTypedKeys((prev) => ({ ...prev, [group.key]: value }));
    if (group.draftId) {
      setDrafts((prev) =>
        prev.map((d) => (d.draftId === group.draftId ? { ...d, api_key: value } : d)),
      );
    }
    if (group.models.length > 0) {
      const refs = group.models.map((m) => `provider:${m.id}`);
      if (value.trim().length > 0) {
        onClearSecretDeletes(refs);
      }
      onChangeProviders(
        form.llm_providers.map((item) =>
          providerGroupKey(item.provider, item.base_url) === group.key
            ? { ...item, api_key: value }
            : item,
        ),
      );
    }
  };

  const deleteGroupApiKey = (group: ProviderGroup) => {
    setTypedKeys((prev) => ({ ...prev, [group.key]: "" }));
    if (group.draftId) {
      setDrafts((prev) =>
        prev.map((d) => (d.draftId === group.draftId ? { ...d, api_key: "" } : d)),
      );
    }
    if (group.models.length > 0) {
      const refs = group.models.map((m) => `provider:${m.id}`);
      onQueueSecretDeletes(refs);
      onChangeProviders(
        form.llm_providers.map((item) =>
          providerGroupKey(item.provider, item.base_url) === group.key
            ? { ...item, api_key: "" }
            : item,
        ),
      );
    }
  };

  const removeProviderGroup = (group: ProviderGroup) => {
    if (group.draftId) {
      setDrafts((prev) => prev.filter((d) => d.draftId !== group.draftId));
    }
    if (group.models.length > 0) {
      const removedIds = new Set(group.models.map((m) => m.id));
      if (flashProviderId && removedIds.has(flashProviderId)) {
        onSetFlashProvider(null);
      }
      onChangeProviders(
        form.llm_providers.filter((item) => !removedIds.has(item.id)),
      );
    }
  };

  const addModelToGroup = (group: ProviderGroup, modelId: string, displayName?: string) => {
    const trimmed = modelId.trim();
    if (!trimmed) return;
    const alreadyExists = group.models.some((m) => m.model === trimmed);
    if (alreadyExists) return;

    const existingIds = new Set(form.llm_providers.map((m) => m.id));
    const id = makeModelProfileId(group.provider, trimmed, existingIds);
    const sharedTypedKey = typedKeys[group.key] ?? group.draftApiKey ?? "";
    const nextItem: LlmProviderConfig = {
      id,
      label: displayName?.trim() || trimmed,
      provider: group.provider,
      model: trimmed,
      api_key: sharedTypedKey,
      base_url: group.base_url,
      max_tokens: 0,
      context_window: 0,
      temperature: null,
      top_p: null,
      thinking: null,
      stream: null,
    };
    onChangeProviders([...form.llm_providers, nextItem]);
    if (group.draftId) {
      setDrafts((prev) => prev.filter((d) => d.draftId !== group.draftId));
    }
  };

  const removeModelFromGroup = (group: ProviderGroup, modelId: string) => {
    const target = group.models.find((m) => m.model === modelId);
    if (!target) return;
    if (flashProviderId === target.id) {
      onSetFlashProvider(null);
    }
    // If removing the last model from a provider card, keep an empty draft so
    // the user doesn't lose the provider's connection settings while picking models.
    if (group.models.length === 1) {
      const draftId = `draft-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
      setDrafts((prev) => [
        ...prev,
        {
          draftId,
          provider: group.provider,
          base_url: group.base_url,
          api_key: typedKeys[group.key] ?? target.api_key ?? "",
        },
      ]);
    }
    onChangeProviders(form.llm_providers.filter((item) => item.id !== target.id));
  };

  const toggleDiscoveredModel = (group: ProviderGroup, discovered: DiscoveredModel) => {
    const enabled = group.models.some((m) => m.model === discovered.id);
    if (enabled) {
      removeModelFromGroup(group, discovered.id);
    } else {
      addModelToGroup(group, discovered.id, discovered.display_name);
    }
  };

  const selectFilteredModels = (group: ProviderGroup, filtered: DiscoveredModel[]) => {
    const existingModelIds = new Set(group.models.map((m) => m.model));
    const existingIds = new Set(form.llm_providers.map((m) => m.id));
    const sharedTypedKey = typedKeys[group.key] ?? group.draftApiKey ?? "";
    const additions: LlmProviderConfig[] = [];
    for (const d of filtered) {
      if (existingModelIds.has(d.id)) continue;
      const id = makeModelProfileId(group.provider, d.id, existingIds);
      existingIds.add(id);
      additions.push({
        id,
        label: d.display_name?.trim() || d.id,
        provider: group.provider,
        model: d.id,
        api_key: sharedTypedKey,
        base_url: group.base_url,
        max_tokens: 0,
        context_window: 0,
        temperature: null,
        top_p: null,
        thinking: null,
        stream: null,
      });
    }
    if (additions.length > 0) {
      onChangeProviders([...form.llm_providers, ...additions]);
      if (group.draftId) {
        setDrafts((prev) => prev.filter((d) => d.draftId !== group.draftId));
      }
    }
  };

  const clearFilteredModels = (group: ProviderGroup, filtered: DiscoveredModel[]) => {
    const toRemove = new Set(filtered.map((d) => d.id));
    const remaining = group.models.filter((m) => !toRemove.has(m.model));
    const removedProfileIds = new Set(
      group.models.filter((m) => toRemove.has(m.model)).map((m) => m.id),
    );
    if (removedProfileIds.size === 0) return;
    if (flashProviderId && removedProfileIds.has(flashProviderId)) {
      onSetFlashProvider(null);
    }
    if (remaining.length === 0) {
      const draftId = `draft-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
      setDrafts((prev) => [
        ...prev,
        {
          draftId,
          provider: group.provider,
          base_url: group.base_url,
          api_key: typedKeys[group.key] ?? "",
        },
      ]);
    }
    onChangeProviders(form.llm_providers.filter((item) => !removedProfileIds.has(item.id)));
  };

  const handleFetchModels = async (group: ProviderGroup) => {
    const key = group.key;
    setFetchStates((prev) => ({
      ...prev,
      [key]: {
        loading: true,
        error: null,
        models: prev[key]?.models ?? [],
        open: true,
        filter: prev[key]?.filter ?? "",
      },
    }));

    const secretReferences = [
      ...group.models.map((m) => `provider:${m.id}`),
      builtinKeyRef(group.provider),
    ];
    const inlineKey = (
      typedKeys[key] ??
      group.draftApiKey ??
      group.models.find((m) => m.api_key.trim())?.api_key ??
      ""
    ).trim();

    try {
      const models = await fetchProviderModels({
        provider: group.provider,
        base_url: group.base_url,
        api_key: inlineKey,
        secret_references: secretReferences,
      });
      setFetchStates((prev) => ({
        ...prev,
        [key]: {
          loading: false,
          error: null,
          models,
          open: true,
          filter: prev[key]?.filter ?? "",
        },
      }));
    } catch (err) {
      setFetchStates((prev) => ({
        ...prev,
        [key]: {
          loading: false,
          error: String(err),
          models: prev[key]?.models ?? [],
          open: true,
          filter: prev[key]?.filter ?? "",
        },
      }));
    }
  };

  const patchModel = (modelProfileId: string, patch: Partial<LlmProviderConfig>) => {
    onChangeProviders(
      form.llm_providers.map((item) =>
        item.id === modelProfileId ? { ...item, ...patch } : item,
      ),
    );
  };

  const isGlobalDefault = (model: LlmProviderConfig): boolean =>
    form.provider === model.provider &&
    form.model.trim() === model.model.trim() &&
    normalizeBaseUrl(form.custom_base_url) === normalizeBaseUrl(model.base_url);

  return (
    <section className="agentz-settings-section">
      <div className="agentz-provider-section-header">
        <div>
          <h3>{t("settings.llmProviders")}</h3>
          <p className="agentz-settings-hint">{t("settings.llmProvidersHint")}</p>
        </div>
        <button
          type="button"
          className="agentz-settings-add"
          onClick={handleAddProviderCard}
        >
          + {t("settings.llmProviderAdd")}
        </button>
      </div>

      <div className="agentz-provider-cards">
        {groups.map((group) => {
          const isExpanded = Boolean(expandedGroups[group.key]) || group.models.length === 0;
          const hasKey = groupHasSavedKey(group);
          const fetchState = fetchStates[group.key];
          const filterQuery = (fetchState?.filter ?? "").trim().toLowerCase();
          const filteredDiscovered = (fetchState?.models ?? []).filter(
            (m) =>
              !filterQuery ||
              m.id.toLowerCase().includes(filterQuery) ||
              (m.display_name ?? "").toLowerCase().includes(filterQuery),
          );
          const enabledSet = new Set(group.models.map((m) => m.model));
          const displayEndpoint =
            group.base_url.trim() || LLM_PROVIDER_BASE_URLS[group.provider] || "";
          const sharedTypedKey = typedKeys[group.key] ?? group.draftApiKey ?? "";
          const manualValue = manualInputs[group.key] ?? "";

          return (
            <div key={group.key} className="agentz-provider-card">
              <div className="agentz-provider-card-header">
                <div className="agentz-provider-card-title">
                  <div className="agentz-provider-card-badges">
                    <strong>{providerLabel(group.provider)}</strong>
                    <span className="agentz-provider-pill">
                      {t("settings.llmProviderModelsCount", { count: group.models.length })}
                    </span>
                    <span
                      className={`agentz-provider-pill ${hasKey ? "ok" : "warn"}`}
                    >
                      {hasKey
                        ? t("settings.llmProviderKeyConfigured")
                        : t("settings.llmProviderKeyMissing")}
                    </span>
                  </div>
                  {displayEndpoint && (
                    <span className="agentz-provider-card-url">{displayEndpoint}</span>
                  )}
                </div>

                <div className="agentz-provider-card-actions">
                  <button
                    type="button"
                    className="agentz-provider-fetch-btn"
                    disabled={fetchState?.loading}
                    onClick={() => handleFetchModels(group)}
                  >
                    {fetchState?.loading
                      ? t("settings.llmProviderFetchingModels")
                      : t("settings.llmProviderFetchModels")}
                  </button>
                  <button
                    type="button"
                    onClick={() =>
                      setExpandedGroups((prev) => ({
                        ...prev,
                        [group.key]: !isExpanded,
                      }))
                    }
                  >
                    {isExpanded
                      ? t("settings.llmProviderCollapse")
                      : t("settings.llmProviderEdit")}
                  </button>
                  <button
                    type="button"
                    className="danger"
                    onClick={() => removeProviderGroup(group)}
                    title={t("settings.llmProviderDelete")}
                  >
                    {t("chat.delete")}
                  </button>
                </div>
              </div>

              {isExpanded && (
                <div className="agentz-provider-card-config">
                  <div className="agentz-llm-provider-grid">
                    <div className="agentz-settings-field">
                      <label>{t("settings.provider")}</label>
                      <DropdownSelect
                        variant="field"
                        value={group.provider}
                        options={LLM_PROVIDER_KEYS.map((p) => ({
                          id: p,
                          label: providerLabel(p),
                        }))}
                        onChange={(v) => updateGroupConnection(group, { provider: v })}
                      />
                    </div>
                    <div className="agentz-settings-field">
                      <label>{t("settings.baseUrl")}</label>
                      <input
                        value={group.base_url}
                        placeholder={LLM_PROVIDER_BASE_URLS[group.provider] ?? ""}
                        onChange={(e) =>
                          updateGroupConnection(group, { base_url: e.target.value })
                        }
                      />
                    </div>
                    <div className="agentz-settings-field agentz-llm-span-2">
                      <label>{t("settings.apiKey")}</label>
                      <div className="agentz-settings-key-row">
                        <input
                          type={showKeys[group.key] ? "text" : "password"}
                          value={sharedTypedKey}
                          onChange={(e) => updateGroupApiKey(group, e.target.value)}
                          placeholder={
                            hasKey && !sharedTypedKey
                              ? t("settings.apiKeyKeep")
                              : t("settings.apiKeyNew")
                          }
                        />
                        <button
                          type="button"
                          className="agentz-settings-key-toggle"
                          onClick={() =>
                            setShowKeys((prev) => ({
                              ...prev,
                              [group.key]: !prev[group.key],
                            }))
                          }
                        >
                          {showKeys[group.key] ? t("common.hide") : t("common.show")}
                        </button>
                        {hasKey && (
                          <button
                            type="button"
                            className="agentz-settings-key-toggle"
                            onClick={() => deleteGroupApiKey(group)}
                          >
                            {t("settings.deleteApiKey")}
                          </button>
                        )}
                      </div>
                    </div>
                  </div>
                </div>
              )}

              {fetchState?.open && (
                <div className="agentz-provider-discovery">
                  <div className="agentz-provider-discovery-bar">
                    <input
                      value={fetchState.filter}
                      onChange={(e) =>
                        setFetchStates((prev) => ({
                          ...prev,
                          [group.key]: { ...prev[group.key], filter: e.target.value },
                        }))
                      }
                      placeholder={t("settings.llmProviderSearchModels")}
                    />
                    {filteredDiscovered.length > 0 && (
                      <>
                        <button
                          type="button"
                          onClick={() => selectFilteredModels(group, filteredDiscovered)}
                        >
                          {t("settings.llmProviderSelectFiltered")}
                        </button>
                        <button
                          type="button"
                          onClick={() => clearFilteredModels(group, filteredDiscovered)}
                        >
                          {t("settings.llmProviderClearFiltered")}
                        </button>
                      </>
                    )}
                    <button
                      type="button"
                      onClick={() =>
                        setFetchStates((prev) => ({
                          ...prev,
                          [group.key]: { ...prev[group.key], open: false },
                        }))
                      }
                    >
                      {t("settings.llmProviderClosePicker")}
                    </button>
                  </div>

                  {fetchState.error && (
                    <div className="agentz-provider-discovery-error">{fetchState.error}</div>
                  )}

                  {fetchState.models.length > 0 && (
                    <>
                      <div className="agentz-provider-discovery-meta">
                        {t("settings.llmProviderFetchCount", {
                          count: fetchState.models.length,
                          selected: group.models.length,
                        })}
                      </div>
                      <div className="agentz-provider-discovery-list">
                        {filteredDiscovered.map((discovered) => {
                          const checked = enabledSet.has(discovered.id);
                          return (
                            <label
                              key={discovered.id}
                              className={`agentz-provider-discovery-item ${checked ? "selected" : ""}`}
                            >
                              <input
                                type="checkbox"
                                checked={checked}
                                onChange={() => toggleDiscoveredModel(group, discovered)}
                              />
                              <span className="agentz-provider-discovery-id">{discovered.id}</span>
                              {discovered.display_name && (
                                <span className="agentz-provider-discovery-name">
                                  {discovered.display_name}
                                </span>
                              )}
                            </label>
                          );
                        })}
                      </div>
                    </>
                  )}
                </div>
              )}

              <div className="agentz-provider-models">
                {group.models.length === 0 ? (
                  <p className="agentz-settings-hint agentz-provider-empty">
                    {t("settings.llmProviderNoModelsYet")}
                  </p>
                ) : (
                  group.models.map((model) => {
                    const isDefault = isGlobalDefault(model);
                    const isModelExpanded = Boolean(expandedModels[model.id]);
                    const effectiveWindow = model.context_window || form.context_window || 0;
                    return (
                      <div key={model.id} className="agentz-provider-model-row">
                        <div className="agentz-provider-model-main">
                          <div className="agentz-provider-model-info">
                            <span className="agentz-provider-model-name">
                              {model.label || model.model}
                            </span>
                            {model.label && model.label !== model.model && (
                              <code className="agentz-provider-model-id">{model.model}</code>
                            )}
                            {isDefault && (
                              <span className="agentz-provider-pill ok">
                                {t("settings.llmProviderDefaultBadge")}
                              </span>
                            )}
                          </div>
                          <div className="agentz-provider-model-controls">
                            {!isDefault && (
                              <button
                                type="button"
                                onClick={() =>
                                  onSetDefaultModel(
                                    model.provider,
                                    model.model,
                                    model.base_url,
                                    sharedTypedKey || model.api_key || undefined,
                                  )
                                }
                              >
                                {t("settings.llmProviderSetDefault")}
                              </button>
                            )}
                            <label
                              className="agentz-llm-provider-flash"
                              title={t("settings.flashModelHint")}
                            >
                              <input
                                type="checkbox"
                                checked={flashProviderId === model.id}
                                onChange={(e) =>
                                  onSetFlashProvider(e.target.checked ? model.id : null)
                                }
                              />
                              {t("settings.flashModel")}
                            </label>
                            <button
                              type="button"
                              onClick={() =>
                                setExpandedModels((prev) => ({
                                  ...prev,
                                  [model.id]: !isModelExpanded,
                                }))
                              }
                            >
                              {t("settings.llmProviderModelOptions")}
                            </button>
                            <button
                              type="button"
                              className="danger"
                              title={t("settings.llmProviderRemoveModel")}
                              onClick={() => removeModelFromGroup(group, model.model)}
                            >
                              ×
                            </button>
                          </div>
                        </div>

                        {isModelExpanded && (
                          <div className="agentz-provider-model-options">
                            <div className="agentz-llm-provider-grid">
                              <div className="agentz-settings-field">
                                <label>{t("settings.llmProviderLabel")}</label>
                                <input
                                  value={model.label}
                                  onChange={(e) =>
                                    patchModel(model.id, { label: e.target.value })
                                  }
                                />
                              </div>
                              <div className="agentz-settings-field">
                                <label>{t("settings.llmProviderMaxTokens")}</label>
                                <input
                                  type="number"
                                  min={0}
                                  value={model.max_tokens}
                                  onChange={(e) =>
                                    patchModel(model.id, {
                                      max_tokens: Number(e.target.value) || 0,
                                    })
                                  }
                                />
                                {effectiveWindow > 0 &&
                                  model.max_tokens > effectiveWindow / 4 && (
                                    <p className="agentz-settings-hint agentz-settings-hint--warn">
                                      {t("settings.llmProviderMaxTokensTooLarge", {
                                        cap: String(Math.floor(effectiveWindow / 4)),
                                      })}
                                    </p>
                                  )}
                              </div>
                              <div className="agentz-settings-field">
                                <label>{t("settings.llmProviderContextWindow")}</label>
                                <input
                                  type="number"
                                  min={0}
                                  step={1024}
                                  value={model.context_window ?? 0}
                                  onChange={(e) =>
                                    patchModel(model.id, {
                                      context_window: Number(e.target.value) || 0,
                                    })
                                  }
                                />
                              </div>
                              {renderModelSampling(model, (patch) =>
                                patchModel(model.id, patch),
                              )}
                            </div>
                          </div>
                        )}
                      </div>
                    );
                  })
                )}

                <div className="agentz-provider-manual-add">
                  <input
                    value={manualValue}
                    onChange={(e) =>
                      setManualInputs((prev) => ({
                        ...prev,
                        [group.key]: e.target.value,
                      }))
                    }
                    onKeyDown={(e) => {
                      if (e.key === "Enter") {
                        e.preventDefault();
                        addModelToGroup(group, manualValue);
                        setManualInputs((prev) => ({ ...prev, [group.key]: "" }));
                      }
                    }}
                    placeholder={t("settings.llmProviderManualModelPlaceholder")}
                  />
                  <button
                    type="button"
                    onClick={() => {
                      addModelToGroup(group, manualValue);
                      setManualInputs((prev) => ({ ...prev, [group.key]: "" }));
                    }}
                  >
                    + {t("settings.llmProviderManualAdd")}
                  </button>
                </div>
              </div>
            </div>
          );
        })}
      </div>
    </section>
  );
}
