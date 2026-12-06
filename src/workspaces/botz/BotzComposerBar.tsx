import { useCallback, useEffect, useMemo, useState } from "react";
import { useTranslation } from "react-i18next";
import DropdownSelect, { DropdownMultiSelect, type DropdownOption } from "../../components/DropdownSelect";
import { modelDisplayLabel, modelLabel } from "../../components/chatComposerUtils";
import { useAppSettings } from "../../hooks/useAppSettings";
import { getAgent, listBuiltinTools, saveAgent, syncAgents, type AgentInfo, type AgentManifest, type BuiltinToolInfo } from "../../services/tauri/agents";
import { listInstalledSkills, type InstalledSkill } from "../../services/tauri/workbench";
import { loadScopedModelId, saveScopedModelId } from "../../utils/modelPrefs";
import type { LibraryInitialState } from "../codez/resources/types";

/** Fired by the app when the resource library closes, so agent pickers re-read the manifest. */
export const LIBRARY_CLOSED_EVENT = "agentz:library-closed";

const COORDINATOR_SKILLS_KEY = "agentz-botz-enabled-skills";

function useModelOptions(): { options: DropdownOption[]; providerIds: string[] } {
  const { t } = useTranslation();
  const { llmProviders, defaultModelLabel, defaultModelHint } = useAppSettings();
  return useMemo(
    () => ({
      options: [
        { id: "", label: defaultModelLabel || t("chat.modelDefault"), hint: defaultModelHint || t("chat.modelDefault") },
        ...llmProviders.map((p) => ({ id: p.id, label: modelDisplayLabel(p), hint: modelLabel(p) })),
      ],
      providerIds: llmProviders.map((p) => p.id),
    }),
    [llmProviders, defaultModelLabel, defaultModelHint, t],
  );
}

function useSkillOptions(): DropdownOption[] {
  const [skills, setSkills] = useState<InstalledSkill[]>([]);
  const { i18n } = useTranslation();
  useEffect(() => {
    void listInstalledSkills().then(setSkills, () => setSkills([]));
  }, []);
  return useMemo(
    () =>
      skills.map((s) => ({
        id: s.slug,
        label: s.name,
        hint: i18n.language.startsWith("zh") && s.description_zh?.trim() ? s.description_zh : s.description,
      })),
    [skills, i18n.language],
  );
}

/** The agent a room member runs as: matched by koi id, then by handle. */
export function agentForMember(agents: AgentInfo[], koiId: string, name: string): AgentInfo | undefined {
  return agents.find((a) => a.koi_id === koiId) ?? agents.find((a) => a.id === name);
}

/**
 * Model, skills and tools of the agent behind a room member, editable from the composer.
 * Changes are written to the agent itself (the same manifest the resource panel edits) and
 * take effect from the member's next turn.
 */
export function MemberAgentBar({
  agent,
  projectDir,
  onOpenLibrary,
}: {
  agent: AgentInfo | undefined;
  projectDir: string;
  onOpenLibrary?: (initial?: LibraryInitialState) => void;
}) {
  const { t } = useTranslation();
  const { options: modelOptions, providerIds } = useModelOptions();
  const skillOptions = useSkillOptions();
  const [tools, setTools] = useState<BuiltinToolInfo[]>([]);
  const [manifest, setManifest] = useState<AgentManifest | null>(null);
  const [error, setError] = useState<string | null>(null);
  const agentId = agent?.id;

  const load = useCallback(() => {
    if (!agentId) {
      setManifest(null);
      return;
    }
    void getAgent(agentId).then(setManifest, () => setManifest(null));
  }, [agentId]);

  useEffect(() => {
    load();
    window.addEventListener(LIBRARY_CLOSED_EVENT, load);
    return () => window.removeEventListener(LIBRARY_CLOSED_EVENT, load);
  }, [load]);

  useEffect(() => {
    void listBuiltinTools().then(setTools, () => setTools([]));
  }, []);

  const toolOptions = useMemo(
    () => tools.map((x) => ({ id: x.id, label: x.label, hint: x.hint })),
    [tools],
  );

  const update = useCallback(
    async (patch: Partial<AgentManifest>) => {
      if (!manifest) return;
      const next = { ...manifest, ...patch };
      setManifest(next);
      setError(null);
      try {
        await saveAgent(next);
        // The member's runtime copy (model) is refreshed from the manifest.
        await syncAgents(projectDir);
      } catch (e) {
        setError(String(e));
        load();
      }
    },
    [load, manifest, projectDir],
  );

  if (!agent || !manifest) return null;
  const model = providerIds.includes(manifest.llm_provider_id ?? "") ? (manifest.llm_provider_id as string) : "";
  return (
    <div className="botz-agent-bar" title={t("botz.agentBarHint", { defaultValue: "Saved to this agent; applies from the next turn." })}>
      <DropdownSelect
        variant="pill"
        placement="up"
        value={model}
        options={modelOptions}
        title={t("chat.model", { defaultValue: "Model" })}
        onChange={(id) => void update({ llm_provider_id: id || null })}
      />
      <DropdownMultiSelect
        label={t("chat.skills")}
        emptyHint={t("chat.skillsEmpty")}
        options={skillOptions}
        selected={manifest.skills ?? []}
        onChange={(skills) => void update({ skills })}
        onEmptyHintClick={onOpenLibrary ? () => onOpenLibrary({ category: "skill", view: "discover" }) : undefined}
      />
      <DropdownMultiSelect
        label={t("botz.tools", { defaultValue: "Tools" })}
        options={toolOptions}
        selected={manifest.tools ?? []}
        onChange={(next) => void update({ tools: next })}
      />
      {onOpenLibrary && (
        <button
          type="button"
          className="botz-agent-edit"
          onClick={() => onOpenLibrary({ category: "agent", view: "compose", editId: agent.id })}
          title={t("botz.editAgent", { defaultValue: "Edit agent" })}
        >
          ⚙ {t("botz.editAgent", { defaultValue: "Edit agent" })}
        </button>
      )}
      {error && <span className="botz-error-inline">{error}</span>}
    </div>
  );
}

/** Model and skills for the coordinator's turns (it is not an agent; the choice lives in this room view). */
export function useCoordinatorChoices() {
  const [modelId, setModelId] = useState(() => loadScopedModelId("botz"));
  const [skills, setSkills] = useState<string[]>(() => {
    try {
      const raw = JSON.parse(localStorage.getItem(COORDINATOR_SKILLS_KEY) ?? "[]");
      return Array.isArray(raw) ? raw.filter((s): s is string => typeof s === "string") : [];
    } catch {
      return [];
    }
  });
  useEffect(() => {
    saveScopedModelId("botz", modelId);
  }, [modelId]);
  useEffect(() => {
    try {
      localStorage.setItem(COORDINATOR_SKILLS_KEY, JSON.stringify(skills));
    } catch {
      // storage unavailable
    }
  }, [skills]);
  return { modelId, setModelId, skills, setSkills };
}

export function CoordinatorBar({
  modelId,
  onModelChange,
  skills,
  onSkillsChange,
  onOpenLibrary,
}: {
  modelId: string;
  onModelChange: (id: string) => void;
  skills: string[];
  onSkillsChange: (skills: string[]) => void;
  onOpenLibrary?: (initial?: LibraryInitialState) => void;
}) {
  const { t } = useTranslation();
  const { options, providerIds } = useModelOptions();
  const skillOptions = useSkillOptions();
  const value = providerIds.includes(modelId) ? modelId : "";
  return (
    <div className="botz-agent-bar">
      <DropdownSelect
        variant="pill"
        placement="up"
        value={value}
        options={options}
        title={t("chat.model", { defaultValue: "Model" })}
        onChange={onModelChange}
      />
      <DropdownMultiSelect
        label={t("chat.skills")}
        emptyHint={t("chat.skillsEmpty")}
        options={skillOptions}
        selected={skills}
        onChange={onSkillsChange}
        onEmptyHintClick={onOpenLibrary ? () => onOpenLibrary({ category: "skill", view: "discover" }) : undefined}
      />
    </div>
  );
}