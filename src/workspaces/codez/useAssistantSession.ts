import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { setActiveChatSession } from "../../services/activeChatSession";
import { useTranslation } from "react-i18next";
import {
  chatSend,
  chatCancel,
  chatSteer,
  chatSetSessionProfile,
  onChatEvent,
  listSessions,
  SESSION_SOURCE_CODEZ,
  SESSION_SOURCES_PROJECT_SHARED,
  isReadOnlyInCodeZ,
  getMessagesPage,
  forkSession,
  exportSession,
  importSession,
  deleteSession,
  restoreCheckpoint,
  journalListPending,
  journalGetTurnDiffs,
  journalUndoTurn,
  type AgentEvent,
  type JournalFileDiff,
  type ChatAttachment,
  type ChatEventEnvelope,
  type ChatMode,
  type MessageDto,
  type PlanTodoItem,
  type SessionMeta,
} from "../../services/tauri/chat";
import { useAppSettings, pruneModelId } from "../../hooks/useAppSettings";
import { useStickToBottom } from "../../hooks/useStickToBottom";
import { loadScopedModelId, saveScopedModelId, subscribeScopedModelId } from "../../utils/modelPrefs";
import { loadSessionProfile, removeSessionProfile, saveSessionProfile } from "../../utils/sessionProfile";
import { useInputHistory } from "../../components/useInputHistory";
import { listInstalledSkills, type InstalledSkill } from "../../services/tauri/workbench";
import { listAgents, type AgentInfo } from "../../services/tauri/agents";
import { ideApi } from "../../services/tauri/ide";
import { getCurrentWebview } from "@tauri-apps/api/webview";
import { open as openDialog, save as saveDialog } from "@tauri-apps/plugin-dialog";
import type { ComposerMenuOption } from "../../components/ChatComposer";
import {
  composePromptWithChips,
  createBrowserElementChip,
  createFileRefChip,
  createImageAttachmentChip,
  createTerminalSnippetChip,
  extractImageAttachment,
  type ComposerChip,
} from "../../components/composerChips";
import type { PickedElement } from "../../services/tauri/browser";
import {
  absPathToProjectRel,
  blobToDataUrl,
  dataUrlToBase64,
  modelLabel,
  modelDisplayLabel,
  pickChatAttachment,
} from "../../components/chatComposerUtils";
import { visionCapable } from "../../components/visionUtils";
import type { ContextUsageSnapshot } from "../../components/ContextUsageRing";
import { formatUserMessageDisplay } from "../../components/chatFileRefs";
import { useSlashCompletion } from "../../hooks/useSlashCompletion";
import { cancelOpenPlanItems, queryTaskPlan, type DurablePlan } from "../../services/tauri/chatPlan";
import { agentNoticeText, toastDurationMs } from "../../services/tauri/agentNotice";
import { confirmDialog } from "../../services/tauri/confirm";
import {
  applySubagentProgress,
  indexSubagentActivity,
  settleSubagentActivity,
} from "../../components/subagentCard";
import {
  ensureChatUiStep,
  truncateToolResultForUi,
  upsertToolStep,
  type ToolTraceItem,
} from "../../components/ToolTrace";
import { settledToolStatus } from "../../components/toolCancel";
import type { FileNode } from "./types";
import { useInteractiveCards } from "../../hooks/useInteractiveCards";
import { normalizeStreamContextUsage } from "../../services/tauri/runEventProjection";
import type { PermissionRequestCard } from "../../components/chat/PermissionCard";
import {
  chipsSnapshot,
  composerDbg,
  composerDbgMark,
  promptPreview,
} from "../../utils/composerDebug";
import { useProjectEdgeActions } from "../../contexts/ProjectEdgeContext";
import { useProjectScope } from "../../services/tauri/projectScope";
import { collectArtifactsFromToolSteps, pathFromToolEvent } from "../workz/agentArtifacts";
import "./AssistantPanel.css";
import { isConfigured } from "../../services/tauri/settings";
import { STOP_WATCHDOG_MS, SessionTurnBookkeeping, queueRestoreIndex } from "./sessionTurnBookkeeping";
import {
  SETTINGS_CLOSED_EVENT,
  hasFirstTaskDone,
  firstTaskFailureHint,
  isLlmSetupFailure,
  markFirstTaskDone,
  requestOpenSettings,
} from "./firstRun";
import { OPEN_CODEZ_SESSION_EVENT, sameProjectPath, type OpenCodezSessionDetail } from "./sessionRoute";
interface ChatMessage {
  id?: string;
  role: "user" | "assistant";
  text: string;
  /** Journal turn id — used to attach inline diff cards (current session only). */
  turnId?: string;
  /** Persisted tool calls, so history / interrupted turns keep their tool trace. */
  tools?: ToolTraceItem[];
}

/** Before a new turn clears the live steps, pin them to the bubble they belong to,
 *  unless that bubble was already reloaded with its persisted calls. */
export function keepLiveToolSteps(messages: ChatMessage[], steps: ToolTraceItem[]): ChatMessage[] {
  const last = messages[messages.length - 1];
  if (steps.length === 0 || last?.role !== "assistant") return messages;
  const existing = last.tools ?? [];
  const have = new Set(existing.map((tool) => tool.id));
  const extra = steps
    .filter((step) => !have.has(step.id))
    .map((step) => (step.status === "running" ? { ...step, status: "error" as const } : step));
  if (extra.length === 0) return messages;
  const copy = messages.slice();
  copy[copy.length - 1] = { ...last, tools: [...existing, ...extra] };
  return copy;
}

function messageFromDto(m: MessageDto): ChatMessage {
  return {
    id: m.id,
    role: m.role,
    text: m.role === "user" ? formatUserMessageDisplay(m.content) : m.content,
    tools:
      m.tools && m.tools.length > 0
        ? m.tools.map(
            (t): ToolTraceItem => ({
              id: t.id,
              name: t.name,
              input: t.input,
              result: t.result ?? undefined,
              ...(t.result == null
                ? { status: "error" as const }
                : settledToolStatus(t.result, t.is_error)),
              textOffset: t.text_offset,
            }),
          )
        : undefined,
  };
}

interface AssistantPanelProps {
  projectDir: string | null;
  onOpenFolder: () => void;
  /** External request to insert @file references into the composer. */
  insertRequest?: { paths: string[]; nonce: number } | null;
  /** External request to add a picked browser element chip to the composer. */
  insertElementRequest?: { element: PickedElement; nonce: number } | null;
  /** External request to add a terminal selection chip to the composer. */
  insertTerminalRequest?: { snippetId: string; text: string; nonce: number } | null;
  /** External request to set an attachment (e.g. a browser screenshot). */
  attachRequest?: { attachment: ChatAttachment; preview: string | null; nonce: number } | null;
  /** Called after an external attachRequest has been applied to the composer. */
  onAttachRequestHandled?: () => void;
}

interface QueuedTurn {
  /** Stable identity so an edit can return to this slot after neighbors leave. */
  id: string;
  text: string;
  attachment: ChatAttachment | null;
  clearPlan: false;
  /** Session this turn belongs to; turns for other sessions run in parallel. */
  sessionId: string;
  /** Bubble label when it differs from the model-facing prompt (auto-resume). */
  displayText?: string;
  /** Mode for this turn when React state has not yet caught up (mode switch + immediate send). */
  chatModeOverride?: ChatMode;
}

interface QueueEditAnchor {
  sessionId: string;
  beforeIds: string[];
  afterIds: string[];
  base: QueuedTurn;
}

function queuedTurn(turn: Omit<QueuedTurn, "id">): QueuedTurn {
  return { ...turn, id: crypto.randomUUID() };
}

/**
 * How many times a single user request may auto-restart after a turn timeout.
 * Bounds no-click continuation so a failing turn can never loop forever.
 */
const MAX_AUTO_RESUMES = 6;
const LAST_SESSION_KEY_PREFIX = "agentz-codez-last-session:";

/** Remember which session was open so a restart can reopen it (per project). */
function rememberLastSession(projectDir: string | null | undefined, id: string | null): void {
  if (!projectDir) return;
  try {
    const key = LAST_SESSION_KEY_PREFIX + projectDir;
    if (id) localStorage.setItem(key, id);
    else localStorage.removeItem(key);
  } catch {
    // storage unavailable — restore is best-effort
  }
}

function readLastSession(projectDir: string): string | null {
  try {
    return localStorage.getItem(LAST_SESSION_KEY_PREFIX + projectDir);
  } catch {
    return null;
  }
}
/** Raw DB rows fetched per history page (newest first). */
const HISTORY_PAGE = 120;

function queuedLabels(queue: QueuedTurn[]): string[] {
  return queue.map((q) => q.displayText ?? q.text);
}

function revokeImageChipPreviews(chips: ComposerChip[]) {
  for (const chip of chips) {
    if (chip.kind === "image-attachment" && chip.preview.startsWith("blob:")) {
      URL.revokeObjectURL(chip.preview);
    }
  }
}

function flattenFiles(nodes: FileNode[], acc: string[] = []): string[] {
  for (const n of nodes) {
    if (n.is_dir) {
      // Include the directory itself so `@folder` is selectable, then recurse.
      acc.push(n.path.endsWith("/") ? n.path : `${n.path}/`);
      if (n.children) flattenFiles(n.children, acc);
    } else {
      acc.push(n.path);
    }
  }
  return acc;
}

/** Special whole-repo mention surfaced at the top of the @ menu. */
const CODEBASE_MENTION = "codebase";
const GRAPH_MENTION = "graph";

interface MentionState {
  query: string;
  start: number;
  caret: number;
  active: number;
}

export function useAssistantSession({
  projectDir,
  insertRequest,
  insertElementRequest,
  insertTerminalRequest,
  attachRequest,
  onAttachRequestHandled,
}: AssistantPanelProps) {
  const { t, i18n } = useTranslation();
  const artifactScope = useProjectScope(projectDir);
  const {
    setPendingReview,
    setArtifacts,
    onSelectPath,
    setAgentTurnBusy,
    scheduleWorkspaceRefresh,
  } = useProjectEdgeActions();
  const [messages, setMessages] = useState<ChatMessage[]>([]);
  const [turnDiffsByTurnId, setTurnDiffsByTurnId] = useState<Record<string, JournalFileDiff[]>>({});
  const [input, setInput] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  // True when the current error is a model-setup problem (key missing/rejected); shows a Settings action.
  const [setupError, setSetupError] = useState(false);
  const [firstTaskDone, setFirstTaskDone] = useState(() => hasFirstTaskDone());
  // Shown only before the first message, and only when no model key is configured.
  // A failed check shows nothing rather than a false warning.
  const [needsSetup, setNeedsSetup] = useState(false);
  useEffect(() => {
    const check = () => {
      isConfigured()
        .then((ok) => setNeedsSetup(!ok))
        .catch(() => setNeedsSetup(false));
    };
    check();
    window.addEventListener(SETTINGS_CLOSED_EVENT, check);
    return () => window.removeEventListener(SETTINGS_CLOSED_EVENT, check);
  }, []);
  const [queuedView, setQueuedView] = useState<string[]>([]);
  const [files, setFiles] = useState<string[]>([]);
  const [mention, setMention] = useState<MentionState | null>(null);
  const [sessions, setSessions] = useState<SessionMeta[]>([]);
  // WorkZ team sessions are visible here but cannot be continued from CodeZ.
  const [sessionReadOnly, setSessionReadOnly] = useState(false);
  const [showSessions, setShowSessions] = useState(false);
  const [chatMode, setChatMode] = useState<ChatMode>(() => {
    const saved = localStorage.getItem("agentz-chat-mode");
    return saved === "plan" ? "plan" : "agent";
  });
  // Synchronously-updated mirror of `chatMode`: a mode switch followed by an
  // immediate send (Build, accepted Plan suggestion) must not read the stale
  // render-time closure value, or the turn runs with the old tool registry.
  const chatModeRef = useRef<ChatMode>(chatMode);
  const [modelId, setModelId] = useState(() => loadScopedModelId("codez"));
  const { appSettings, llmProviders, defaultModelLabel, defaultModelHint } = useAppSettings();
  const llmProvidersRef = useRef(llmProviders);
  llmProvidersRef.current = llmProviders;
  const inputHistory = useInputHistory("agentz-input-history-codez");
  const [toast, setToast] = useState<string | null>(null);
  const [planItems, setPlanItems] = useState<PlanTodoItem[]>([]);
  const applyPersistedPlan = useCallback((plan: DurablePlan) => {
    setPlanItems(plan.status === "cancelled" || plan.status === "replaced" ? [] : plan.items.map((item) => ({
      id: item.id,
      content: item.description,
      status: item.state === "done" ? "completed" : item.state,
    })));
  }, []);
  const [toolSteps, setToolSteps] = useState<ToolTraceItem[]>([]);
  const toolStepsRef = useRef<ToolTraceItem[]>([]);
  toolStepsRef.current = toolSteps;
  const [taskPanelOpen, setTaskPanelOpen] = useState(false);
  const [modeNotice, setModeNotice] = useState<string | null>(null);
  const [contextUsage, setContextUsage] = useState<ContextUsageSnapshot | null>(null);
  const [dragOver, setDragOver] = useState(false);
  const [composerChips, setComposerChips] = useState<ComposerChip[]>([]);
  const [installedSkills, setInstalledSkills] = useState<InstalledSkill[]>([]);
  const [enabledSkills, setEnabledSkills] = useState<string[]>(() => {
    try {
      const raw = localStorage.getItem("agentz-enabled-skills");
      return raw ? (JSON.parse(raw) as string[]) : [];
    } catch {
      return [];
    }
  });
  const [agents, setAgents] = useState<AgentInfo[]>([]);
  const [activeAgent, setActiveAgent] = useState<string>(
    () => localStorage.getItem("agentz-active-agent") ?? "",
  );
  const [permissionRequest, setPermissionRequest] = useState<PermissionRequestCard | null>(null);

  const { cards, pendingCards, handleAgentEvent, markSubmitted, markActionSent, clearCards, dismissPlanBuilds, restoreCard } =
    useInteractiveCards();

  const sessionRef = useRef<string | null>(null);
  const setSessionRef = (id: string | null) => {
    sessionRef.current = id;
    setActiveChatSession(id);
  };
  const busyRef = useRef(false);
  busyRef.current = busy;
  const streamPendingRef = useRef("");
  /** Total chars streamed into the in-flight assistant message (incl. unflushed). */
  const streamLenRef = useRef(0);
  const streamTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const flushStreamDelta = useCallback(() => {
    const chunk = streamPendingRef.current;
    streamPendingRef.current = "";
    streamTimerRef.current = null;
    if (!chunk) return;
    setMessages((prev) => {
      if (prev.length === 0) return prev;
      const copy = prev.slice();
      const last = copy[copy.length - 1];
      if (last.role !== "assistant") return prev;
      copy[copy.length - 1] = { ...last, text: last.text + chunk };
      return copy;
    });
  }, []);

  useEffect(() => {
    setAgentTurnBusy(busy);
    if (!busy) flushStreamDelta();
  }, [busy, setAgentTurnBusy, flushStreamDelta]);

  useEffect(
    () => () => {
      if (streamTimerRef.current) clearTimeout(streamTimerRef.current);
    },
    [],
  );
  // Sessions run independently: the kernel multiplexes every conversation
  // onto one event channel and the backend gives each turn its own task key,
  // so running state, follow-up queues and cancel keys are kept per session
  // instead of in panel-wide singletons. `busy` / `queuedView` below are only
  // projections of whichever session is currently on screen.
  const turnBookRef = useRef(new SessionTurnBookkeeping<QueuedTurn>());
  const queueEditRef = useRef<QueueEditAnchor | null>(null);
  const inputRef = useRef(input);
  const chipsRef = useRef(composerChips);
  inputRef.current = input;
  chipsRef.current = composerChips;
  const [runningIds, setRunningIds] = useState<string[]>([]);
  /** Id reserved for the not-yet-sent new session in view (no DB row yet). */
  const draftSessionIdRef = useRef<string | null>(null);
  // The browser panel keys its tab off the session shown on screen, including
  // a draft that has not been sent yet. The first send reuses this id.
  useEffect(() => {
    if (sessionRef.current) return;
    draftSessionIdRef.current ??= crypto.randomUUID();
    setActiveChatSession(draftSessionIdRef.current);
  }, []);
  const taskKeyBySessionRef = useRef<Map<string, string>>(new Map());
  /** Stop requested for the session on screen; its turn has not finished unwinding yet. */
  const [stopping, setStopping] = useState(false);
  /** Per-session fallback timers for a stop the backend never confirms. */
  const stopWatchdogsRef = useRef<Map<string, ReturnType<typeof setTimeout>>>(new Map());
  const markRunning = useCallback((id: string | null, on: boolean) => {
    turnBookRef.current.markRunning(id, on);
    if (id && !on) {
      const watchdog = stopWatchdogsRef.current.get(id);
      if (watchdog) clearTimeout(watchdog);
      stopWatchdogsRef.current.delete(id);
    }
    setRunningIds(turnBookRef.current.runningIds());
  }, []);
  useEffect(
    () => () => {
      for (const watchdog of stopWatchdogsRef.current.values()) clearTimeout(watchdog);
      stopWatchdogsRef.current.clear();
    },
    [],
  );
  /** Session key of the view on screen: the open session, else the draft. */
  const viewSessionKey = useCallback((): string => {
    if (sessionRef.current) return sessionRef.current;
    draftSessionIdRef.current ??= crypto.randomUUID();
    return draftSessionIdRef.current;
  }, []);
  const syncQueuedView = useCallback((key?: string | null) => {
    const k = key ?? sessionRef.current ?? draftSessionIdRef.current;
    setQueuedView(queuedLabels([...turnBookRef.current.queueFor(k)]));
  }, []);
  const syncBusyView = useCallback(() => {
    const k = sessionRef.current ?? draftSessionIdRef.current;
    const v = turnBookRef.current.isRunning(k);
    busyRef.current = v;
    setBusy(v);
    setStopping(turnBookRef.current.isStopping(k));
  }, []);
  /** Drop unflushed deltas so a session switch cannot paint them elsewhere. */
  const discardStreamDelta = useCallback(() => {
    if (streamTimerRef.current) clearTimeout(streamTimerRef.current);
    streamTimerRef.current = null;
    streamPendingRef.current = "";
    streamLenRef.current = 0;
  }, []);
  const enqueueTurn = useCallback((turn: QueuedTurn) => {
    const q = turnBookRef.current.enqueue(turn);
    if (turn.sessionId === (sessionRef.current ?? draftSessionIdRef.current)) {
      setQueuedView(queuedLabels([...q]));
    }
  }, []);
  // Auto-resume (no-click continuation after a timeout): a bounded counter per
  // session plus the localized prompt/label, kept in refs so `applyEvent`
  // needs no new dep.
  const autoResumeBySessionRef = useRef<Map<string, number>>(new Map());
  const autoResumeTextRef = useRef({ prompt: "", label: "" });
  autoResumeTextRef.current = {
    prompt: t("chat.autoContinuePrompt"),
    label: t("chat.autoContinueLabel"),
  };
  const scrollRef = useRef<HTMLDivElement>(null);
  /** Newest-first history cursor: raw DB rows loaded so far + whether older ones exist. */
  const historyCursorRef = useRef({ sessionId: "", offset: 0 });
  const [hasMoreOlder, setHasMoreOlder] = useState(false);
  const { stickRef: stickToBottomRef, pinToBottom } = useStickToBottom(
    scrollRef,
    sessionRef.current ?? draftSessionIdRef.current,
  );
  const taRef = useRef<HTMLTextAreaElement>(null);
  const panelRef = useRef<HTMLDivElement>(null);
  const { slash, slashMatches, pickSlash, slashLabel, detectSlash, handleSlashKeyDown } =
    useSlashCompletion(setInput, taRef);
  const runTurnRef = useRef<(turn: QueuedTurn) => Promise<void>>(async () => {});
  /** Bumped on send/clear so in-flight paste/attach callbacks cannot re-add chips. */
  const composerGenRef = useRef(0);
  const handledAttachNonceRef = useRef<number | null>(null);
  /** Session-scoped agent tool outputs (not git status), newest first. */
  const sessionArtifactsRef = useRef<string[]>([]);

  const clearSessionArtifacts = useCallback(() => {
    sessionArtifactsRef.current = [];
    setArtifacts([]);
  }, [setArtifacts]);

  useEffect(() => {
    // Incoming steps are newest-first; anything they touched moves ahead of
    // artifacts carried over from earlier turns.
    const incoming = collectArtifactsFromToolSteps(toolSteps, [projectDir]);
    const incomingSet = new Set(incoming);
    const merged = [
      ...incoming,
      ...sessionArtifactsRef.current.filter((p) => !incomingSet.has(p)),
    ];
    sessionArtifactsRef.current = merged;
    setArtifacts(merged, sessionRef.current);
  }, [toolSteps, setArtifacts, projectDir]);

  useEffect(() => {
    setSessionRef(null);
    setSessionReadOnly(false);
    setPermissionRequest(null);
    historyCursorRef.current = { sessionId: "", offset: 0 };
    setHasMoreOlder(false);
    turnBookRef.current.clearQueues();
    draftSessionIdRef.current = null;
    discardStreamDelta();
    busyRef.current = false;
    setBusy(false);
    setStopping(false);
    setQueuedView([]);
    setMessages([]);
    setTurnDiffsByTurnId({});
    setSessions([]);
    setPlanItems([]);
    setToolSteps([]);
    setError(null);
    setShowSessions(false);
    setContextUsage(null);
    clearSessionArtifacts();
    clearCards();
    composerGenRef.current += 1;
    handledAttachNonceRef.current = null;
    setComposerChips((cur) => {
      revokeImageChipPreviews(cur);
      return [];
    });
  }, [projectDir, clearCards, clearSessionArtifacts, discardStreamDelta]);

  useEffect(() => {
    // Before settings load, `llmProviders` is empty; pruning then would wipe
    // the saved model on every start.
    if (!appSettings) return;
    setModelId((id) => pruneModelId(id, llmProviders));
  }, [appSettings, llmProviders]);

  useEffect(() => {
    listInstalledSkills()
      .then((skills) => {
        setInstalledSkills(skills);
        // An empty list at startup usually means "not ready", not "all
        // uninstalled"; keep the saved selection rather than wiping it.
        if (!skills.length) return;
        const slugs = new Set(skills.map((s) => s.slug));
        setEnabledSkills((cur) => cur.filter((s) => slugs.has(s)));
      })
      .catch(() => setInstalledSkills([]));
    listAgents()
      .then((list) => {
        setAgents(list);
        if (!list.length) return;
        const ids = new Set(list.map((a) => a.id));
        setActiveAgent((cur) => (cur && !ids.has(cur) ? "" : cur));
      })
      .catch(() => setAgents([]));
  }, []);

  useEffect(() => {
    if (!toast) return;
    const timer = window.setTimeout(() => setToast(null), toastDurationMs(toast));
    return () => window.clearTimeout(timer);
  }, [toast]);

  const showToast = useCallback((msg: string) => setToast(msg), []);

  // The Todo panel's "clear". The plan is stored per task, so clearing only
  // the view brought the same unfinished items back with the next turn.
  const clearPlan = useCallback(() => {
    const id = sessionRef.current;
    const handle = artifactScope?.handle;
    if (!id || !handle) {
      setPlanItems([]);
      return;
    }
    cancelOpenPlanItems(handle, id)
      .then(() => {
        if (sessionRef.current === id) setPlanItems([]);
      })
      .catch((e) => {
        if (sessionRef.current === id) showToast(t("chat.planClearFailed", { error: String(e) }));
      });
  }, [artifactScope, showToast, t]);

  useEffect(() => {
    localStorage.setItem("agentz-chat-mode", chatMode);
  }, [chatMode]);

  useEffect(() => {
    saveScopedModelId("codez", modelId);
  }, [modelId]);

  // The status bar switcher changes the same preference; follow it.
  useEffect(
    () =>
      subscribeScopedModelId("codez", (id) =>
        setModelId((cur) =>
          cur === id ? cur : llmProvidersRef.current.length ? pruneModelId(id, llmProvidersRef.current) : id,
        ),
      ),
    [],
  );

  // Drop selections that are not installed (a restored session or old saved choice can carry
  // them); otherwise the skill count and the skills sent with a turn include invisible entries.
  useEffect(() => {
    if (!installedSkills.length) return;
    const slugs = new Set(installedSkills.map((s) => s.slug));
    setEnabledSkills((cur) => {
      const clean = cur.filter((s, i) => slugs.has(s) && cur.indexOf(s) === i);
      return clean.length === cur.length ? cur : clean;
    });
  }, [installedSkills, enabledSkills]);

  useEffect(() => {
    localStorage.setItem("agentz-enabled-skills", JSON.stringify(enabledSkills));
  }, [enabledSkills]);

  useEffect(() => {
    localStorage.setItem("agentz-active-agent", activeAgent);
  }, [activeAgent]);

  // Each session remembers its own selection; the host needs it for the turns
  // it starts by itself (background-task continuations).
  useEffect(() => {
    const sid = sessionRef.current ?? draftSessionIdRef.current;
    if (!sid) return;
    const profile = { modelId, agentId: activeAgent, enabledSkills };
    saveSessionProfile(sid, profile);
    void chatSetSessionProfile(sid, profile).catch(() => {});
  }, [modelId, activeAgent, enabledSkills]);

  useEffect(() => {
    if (!insertRequest?.paths.length) return;
    composerDbg("insertRequest from explorer", {
      nonce: insertRequest.nonce,
      rawPaths: insertRequest.paths,
    });
    const newChips = insertRequest.paths.map((p) => {
      const isDir = /[/\\]$/.test(p);
      const rel = p.replace(/^[/\\]+/, "");
      const path = isDir ? `${rel.replace(/[/\\]+$/, "")}/` : rel;
      const chip = createFileRefChip(path, isDir);
      composerDbg("insertRequest → file-ref chip", { raw: p, rel, path, isDir, chipId: chip.id });
      return chip;
    });
    setComposerChips((cur) => {
      const next = [...cur, ...newChips];
      composerDbg("composerChips after insert", chipsSnapshot(next));
      return next;
    });
    requestAnimationFrame(() => taRef.current?.focus());
  }, [insertRequest?.nonce, insertRequest?.paths]);

  useEffect(() => {
    if (!insertElementRequest?.element) return;
    setComposerChips((cur) => [...cur, createBrowserElementChip(insertElementRequest.element)]);
    requestAnimationFrame(() => taRef.current?.focus());
  }, [insertElementRequest?.nonce, insertElementRequest?.element]);

  useEffect(() => {
    if (!insertTerminalRequest?.snippetId) return;
    const lineCount = insertTerminalRequest.text.split(/\r?\n/).length;
    const preview = insertTerminalRequest.text.replace(/\s+/g, " ").trim().slice(0, 80);
    setComposerChips((cur) => [
      ...cur,
      createTerminalSnippetChip(insertTerminalRequest.snippetId, preview, lineCount),
    ]);
    requestAnimationFrame(() => taRef.current?.focus());
  }, [insertTerminalRequest?.nonce, insertTerminalRequest?.snippetId, insertTerminalRequest?.text]);

  useEffect(() => {
    if (!attachRequest?.attachment) return;
    if (handledAttachNonceRef.current === attachRequest.nonce) return;
    if (attachRequest.attachment.media_type.startsWith("image/")) {
      if (!appSettings || !visionCapable(appSettings, modelId, llmProviders)) {
        setToast(t("chat.visionRequired"));
        return;
      }
    }
    const preview =
      attachRequest.preview ??
      (attachRequest.attachment.data
        ? `data:${attachRequest.attachment.media_type};base64,${attachRequest.attachment.data}`
        : "");
    if (!preview) return;
    handledAttachNonceRef.current = attachRequest.nonce;
    const gen = composerGenRef.current;
    setComposerChips((cur) => {
      if (gen !== composerGenRef.current) return cur;
      revokeImageChipPreviews(cur.filter((c) => c.kind === "image-attachment"));
      return [
        ...cur.filter((c) => c.kind !== "image-attachment"),
        createImageAttachmentChip(attachRequest.attachment, preview),
      ];
    });
    onAttachRequestHandled?.();
    requestAnimationFrame(() => taRef.current?.focus());
  }, [
    attachRequest?.nonce,
    attachRequest,
    appSettings,
    modelId,
    llmProviders,
    onAttachRequestHandled,
    t,
  ]);

  const clearComposer = useCallback(() => {
    composerGenRef.current += 1;
    setInput("");
    setMention(null);
    setComposerChips((cur) => {
      revokeImageChipPreviews(cur);
      return [];
    });
  }, []);

  const addImageChip = useCallback((attachment: ChatAttachment, preview: string, gen?: number) => {
    setComposerChips((cur) => {
      if (gen !== undefined && gen !== composerGenRef.current) return cur;
      revokeImageChipPreviews(cur.filter((c) => c.kind === "image-attachment"));
      return [
        ...cur.filter((c) => c.kind !== "image-attachment"),
        createImageAttachmentChip(attachment, preview),
      ];
    });
  }, []);

  useEffect(() => {
    if (!projectDir) {
      setFiles([]);
      return;
    }
    ideApi
      .listFiles(projectDir)
      .then((nodes) => setFiles(flattenFiles(nodes).sort()))
      .catch(() => setFiles([]));
  }, [projectDir]);

  const applyEvent = useCallback(
    (env: ChatEventEnvelope) => {
      if (env.channel === "session_title" && env.sessionId) {
        const title = (env.payload as { title?: string }).title;
        if (title) {
          setSessions((prev) => {
            const idx = prev.findIndex((s) => s.id === env.sessionId);
            if (idx < 0) return prev;
            const next = prev.slice();
            next[idx] = { ...next[idx], title };
            return next;
          });
        }
        return;
      }
      // A backend-originated turn (background-task continuation) started on a
      // session: mirror it as running so sends queue behind it and Stop targets it.
      if (env.channel === "host_turn_started" && env.sessionId) {
        const sid = env.sessionId;
        const key = (env.payload as { taskKey?: string }).taskKey;
        if (turnBookRef.current.isRunning(sid) || !key) return;
        taskKeyBySessionRef.current.set(sid, key);
        markRunning(sid, true);
        if (sid === sessionRef.current) {
          setError(null);
          const priorSteps = toolStepsRef.current;
          setMessages((m) => [...keepLiveToolSteps(m, priorSteps), { role: "assistant", text: "" }]);
          streamLenRef.current = 0;
          setToolSteps([]);
          syncBusyView();
        }
        return;
      }
      // Terminal events must be handled even if `busy` state hasn't committed yet
      // (React batches setState; the backend can finish before re-render).
      if (env.channel === "agent_final") {
        const sid = env.sessionId;
        if (!sid) return;
        if (taskKeyBySessionRef.current.get(sid)?.startsWith("host-bg-")) {
          taskKeyBySessionRef.current.delete(sid);
          markRunning(sid, false);
          const synced =
            sid === sessionRef.current
              ? (syncBusyView(), syncMessagesFromDb(sid).catch(() => {}))
              : Promise.resolve();
          const next = turnBookRef.current.shiftNext(sid);
          if (next) {
            syncQueuedView(sid);
            void synced.then(() => runTurnRef.current(next));
          }
        }
        const fin = env.payload as {
          ok: boolean;
          error?: string;
          timed_out?: boolean;
          open_todos?: number;
          empty_reply?: boolean;
        };
        const isViewed = sid === sessionRef.current;
        if (isViewed && fin.ok && fin.empty_reply) setToast(t("chat.emptyReply"));
        // Auto-resume: a turn-level wall-clock timeout is not a failure. Whatever
        // was streamed is already persisted, so the turn is restarted on its own
        // (no click). A user Stop ends the turn without `timed_out`, so this never
        // fights an explicit cancellation. The resume is queued on its own
        // session; the finishing turn's drain starts it, whichever session the
        // user happens to be looking at.
        const attempts = autoResumeBySessionRef.current.get(sid) ?? 0;
        const willResume = !!fin.timed_out && attempts < MAX_AUTO_RESUMES;
        if (fin.ok) autoResumeBySessionRef.current.delete(sid);
        if (willResume) {
          autoResumeBySessionRef.current.set(sid, attempts + 1);
          const { prompt, label } = autoResumeTextRef.current;
          enqueueTurn(queuedTurn({
            text: prompt,
            displayText: label,
            attachment: null,
            clearPlan: false,
            sessionId: sid,
          }));
          if (isViewed) setToast(t("chat.turnTimeoutResuming"));
          composerDbg("auto-resume queued", {
            attempt: attempts + 1,
            openTodos: fin.open_todos,
          });
        } else if (!fin.ok && fin.error && isViewed) {
          // Only the session on screen may paint its error; background
          // failures surface through the session list status instead.
          setError(
            fin.timed_out
              ? `${fin.error} (stopped after ${MAX_AUTO_RESUMES} automatic continuations — send a message to continue.)`
              : fin.error,
          );
        }
        return;
      }
      if (env.channel !== "agent_event") return;
      // The channel carries every session (WordZ, Koi members, background runs).
      // Only this panel's conversation may touch its cards and transcript.
      if (!env.sessionId || env.sessionId !== sessionRef.current) return;
      const evt = env.payload as AgentEvent;

      if (evt.type === "error") {
        setError(evt.message);
        return;
      }
      if (evt.type === "notice") {
        // The run goes on; a notice only informs.
        const text = agentNoticeText(t, evt);
        if (text) setToast(text);
        return;
      }
      if (evt.type === "permission_request") {
        setPermissionRequest({
          requestId: evt.request_id,
          toolName: evt.tool_name,
          toolInput: evt.tool_input,
          description: evt.description,
          approval: evt.approval,
        });
        return;
      }
      // Interactive cards and terminal lifecycle events are stateful, not just
      // visual stream deltas. They may arrive before React commits `busy=true`
      // or after the turn has already resolved; dropping them leaves stale forms
      // whose backend response channel no longer exists.
      if (
        evt.type === "interactive_ui" ||
        evt.type === "interactive_ui_patch" ||
        evt.type === "interactive_ui_listen" ||
        evt.type === "done" ||
        evt.type === "cancelled"
      ) {
        if (evt.type === "done" || evt.type === "cancelled") setPermissionRequest(null);
        handleAgentEvent(evt);
        // The form belongs in the transcript at the question, not under every
        // later line. tool_start usually arrives first; this covers the race.
        if (evt.type === "interactive_ui") {
          setToolSteps((prev) =>
            ensureChatUiStep(prev, evt.request_id, evt.ui_definition, streamLenRef.current),
          );
        }
        return;
      }
      // A failed chat_ui / chat_ui_listen call means nobody waits on its form any more.
      if (evt.type === "tool_end" && (evt.name === "chat_ui" || evt.name === "chat_ui_listen")) {
        handleAgentEvent(evt);
      }
      if (!busyRef.current) return;

      switch (evt.type) {
        case "text_delta":
          streamPendingRef.current += evt.delta;
          streamLenRef.current += evt.delta.length;
          if (!streamTimerRef.current) {
            streamTimerRef.current = setTimeout(flushStreamDelta, 80);
          }
          break;
        case "subagent_progress":
          setToolSteps((prev) => applySubagentProgress(prev, evt));
          break;
        case "tool_start":
          setToolSteps((prev) => upsertToolStep(prev, evt, streamLenRef.current));
          break;
        case "tool_end": {
          setToolSteps((prev) => {
            const next = prev.map(
              (step): ToolTraceItem =>
                step.id === evt.id
                  ? {
                      ...step,
                      // Same mapping as a reload from the DB, so the trace does
                      // not change when the turn's rows replace the live steps.
                      ...settledToolStatus(evt.result, evt.is_error),
                      result: truncateToolResultForUi(evt.result),
                      activity: settleSubagentActivity(step.activity, evt.is_error),
                    }
                  : step,
            );
            const ended = next.find((step) => step.id === evt.id);
            if (ended && ended.name === "plan_mode_ui" && !evt.is_error) {
              // plan_ready: the plan is final and the Build card is shown, so open
              // it in the editor as a rendered preview for the user to review.
              const m = /plan_path=(\S+?\.md)/.exec(String(evt.result ?? ""));
              if (m) window.setTimeout(() => onSelectPath(m[1]), 0);
            }
            if (ended) {
              const p = pathFromToolEvent(ended.name, ended.input, evt.result, [projectDir]);
              if (p) {
                sessionArtifactsRef.current = [
                  p,
                  ...sessionArtifactsRef.current.filter((x) => x !== p),
                ];
              }
            }
            return next;
          });
          break;
        }
        case "plan_update":
          setPlanItems(evt.items);
          break;
        case "context_usage":
          setContextUsage(normalizeStreamContextUsage(evt));
          break;
        default:
          handleAgentEvent(evt);
          break;
      }
    },
    [handleAgentEvent, enqueueTurn],
  );

  useEffect(() => {
    let unlisten: (() => void) | undefined;
    let disposed = false;
    onChatEvent(applyEvent).then((fn) => {
      if (disposed) fn();
      else unlisten = fn;
    });
    return () => {
      disposed = true;
      unlisten?.();
    };
  }, [applyEvent]);

  const applyDroppedPaths = useCallback(
    (paths: string[]) => {
      if (!projectDir) return;
      const chips = paths.map((abs) => {
        const rel = absPathToProjectRel(abs, projectDir);
        return createFileRefChip(rel, false, rel === abs);
      });
      setComposerChips((cur) => [...cur, ...chips]);
      taRef.current?.focus();
    },
    [projectDir],
  );

  // OS file drag-and-drop → file-ref chips. Tauri captures native file drops at the
  // webview level (HTML5 ondrop never fires for files), so we subscribe to the
  // webview drag-drop stream and only react when the pointer is over this panel.
  useEffect(() => {
    const pointInPanel = (x: number, y: number) => {
      const el = panelRef.current;
      if (!el) return false;
      const rect = el.getBoundingClientRect();
      const dpr = window.devicePixelRatio || 1;
      const cx = x / dpr;
      const cy = y / dpr;
      return cx >= rect.left && cx <= rect.right && cy >= rect.top && cy <= rect.bottom;
    };

    let unlisten: (() => void) | undefined;
    let cancelled = false;
    getCurrentWebview()
      .onDragDropEvent((event) => {
        const p = event.payload;
        if (p.type === "over") {
          setDragOver(pointInPanel(p.position.x, p.position.y));
        } else if (p.type === "drop") {
          const over = pointInPanel(p.position.x, p.position.y);
          setDragOver(false);
          if (over && p.paths.length > 0) {
            applyDroppedPaths(p.paths);
          }
        } else {
          setDragOver(false);
        }
      })
      .then((fn) => {
        if (cancelled) fn();
        else unlisten = fn;
      })
      .catch(() => {});
    return () => {
      cancelled = true;
      unlisten?.();
    };
  }, [applyDroppedPaths]);

  const removeQueued = useCallback(
    (index: number) => {
      const key = sessionRef.current ?? draftSessionIdRef.current;
      if (!key) return;
      turnBookRef.current.removeAt(key, index);
      syncQueuedView(key);
    },
    [syncQueuedView],
  );

  const interruptQueued = useCallback(
    (index: number) => {
      const key = sessionRef.current ?? draftSessionIdRef.current;
      if (!key) return;
      const turn = turnBookRef.current.takeAt(key, index);
      if (!turn) return;
      turnBookRef.current.enqueueFront(turn);
      syncQueuedView(key);
      if (turnBookRef.current.isRunning(key)) {
        void chatCancel(taskKeyBySessionRef.current.get(key) ?? null, key);
        return;
      }
      const next = turnBookRef.current.shiftNext(key);
      syncQueuedView(key);
      if (next) void runTurnRef.current(next);
    },
    [syncQueuedView],
  );

  const steerQueued = useCallback(
    (index: number) => {
      const key = sessionRef.current ?? draftSessionIdRef.current;
      if (!key) return;
      const turn = turnBookRef.current.takeAt(key, index);
      if (!turn) return;
      const fileName = turn.attachment?.filename || turn.attachment?.path || "";
      let guidance = turn.text.trim();
      if (fileName) {
        const note = `Attachment: ${fileName}`;
        guidance = guidance ? `${guidance}\n${note}` : note;
      }
      if (!guidance) {
        turnBookRef.current.enqueueFront(turn);
        syncQueuedView(key);
        return;
      }
      syncQueuedView(key);
      const restore = () => {
        turnBookRef.current.enqueueFront(turn);
        syncQueuedView(key);
        if (!turnBookRef.current.isRunning(key)) {
          // The turn ended while the steer was in flight; nobody would drain the queue.
          const next = turnBookRef.current.shiftNext(key);
          syncQueuedView(key);
          if (next) {
            void runTurnRef.current(next);
            return;
          }
        }
        setToast(t("chat.queueSteerQueued"));
      };
      void chatSteer(key, guidance).then((delivered) => {
        if (!delivered) {
          restore();
          return;
        }
        if (turn.attachment) {
          turnBookRef.current.enqueue({ ...turn, text: "", displayText: turn.displayText });
          syncQueuedView(key);
        }
        setToast(t("chat.queueSteerInserted"));
      }, restore);
    },
    [syncQueuedView, t],
  );

  const restoreEditedTurn = useCallback((turn: QueuedTurn) => {
    const anchor = queueEditRef.current;
    if (!anchor) return;
    const currentIds = turnBookRef.current.queueFor(anchor.sessionId).map((item) => item.id);
    const index = queueRestoreIndex(currentIds, anchor.beforeIds, anchor.afterIds);
    turnBookRef.current.insertAt(anchor.sessionId, index, { ...turn, sessionId: anchor.sessionId });
    queueEditRef.current = null;
    syncQueuedView(anchor.sessionId);
    if (!turnBookRef.current.isRunning(anchor.sessionId)) {
      const next = turnBookRef.current.shiftNext(anchor.sessionId);
      syncQueuedView(anchor.sessionId);
      if (next) void runTurnRef.current(next);
    }
  }, [syncQueuedView]);

  const parkQueueEdit = useCallback(() => {
    const anchor = queueEditRef.current;
    if (!anchor) return;
    const text = composePromptWithChips(chipsRef.current, inputRef.current);
    const attachment = extractImageAttachment(chipsRef.current);
    const turn = text.trim() || attachment
      ? {
          ...anchor.base,
          text,
          attachment,
          displayText: text.trim() ? undefined : anchor.base.displayText,
        }
      : anchor.base;
    restoreEditedTurn(turn);
    clearComposer();
  }, [clearComposer, restoreEditedTurn]);

  const editQueued = useCallback((index: number) => {
    const key = sessionRef.current ?? draftSessionIdRef.current;
    if (!key) return;
    if (queueEditRef.current) {
      setToast(t("chat.queueEditPending"));
      return;
    }
    if (inputRef.current.trim() || chipsRef.current.length > 0) {
      setToast(t("chat.queueEditComposerBusy"));
      return;
    }
    const queue = [...turnBookRef.current.queueFor(key)];
    const turn = queue[index];
    if (!turn) return;
    queueEditRef.current = {
      sessionId: key,
      beforeIds: queue.slice(0, index).map((item) => item.id),
      afterIds: queue.slice(index + 1).map((item) => item.id),
      base: turn,
    };
    turnBookRef.current.takeAt(key, index);
    syncQueuedView(key);
    setInput(turn.text);
    if (turn.attachment) {
      const preview = turn.attachment.data
        ? `data:${turn.attachment.media_type};base64,${turn.attachment.data}`
        : "";
      setComposerChips([createImageAttachmentChip(turn.attachment, preview)]);
    }
    requestAnimationFrame(() => taRef.current?.focus());
  }, [syncQueuedView, t]);

  runTurnRef.current = async (turn: QueuedTurn) => {
    // Any new turn declines a plan the user has not accepted yet. Accepting
    // Build starts a turn too, and retiring that card is what should happen.
    dismissPlanBuilds();
    const done = composerDbgMark("runTurn");
    // The turn is bound to its own session from the start (the backend
    // honours a client-provided id). Several sessions may be in flight at
    // once, so every view-scoped side effect below is guarded by
    // `isViewing()` — a background turn must never paint into, or rebind,
    // the conversation currently on screen.
    const turnSessionId = turn.sessionId;
    const startedViewed =
      sessionRef.current === turnSessionId ||
      (sessionRef.current === null && draftSessionIdRef.current === turnSessionId);
    if (startedViewed) setSessionRef(turnSessionId);
    // The backend echoes the client-provided id, so this normally never
    // changes; it only moves if the backend ever assigns a different one.
    let effectiveSessionId = turnSessionId;
    const isViewing = () => sessionRef.current === effectiveSessionId;
    composerDbg("runTurn start", {
      promptLen: turn.text.length,
      promptPreview: promptPreview(turn.text),
      hasAttachment: Boolean(turn.attachment),
      clearPlan: turn.clearPlan,
      sessionId: turnSessionId,
    });
    // Each turn gets a unique task key so the backend registers it in the
    // parallel-task slot map (not the single IDE-chat slot, which rejects a
    // second concurrent turn) and Stop can cancel just this session's turn.
    const taskKey = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
    taskKeyBySessionRef.current.set(turnSessionId, taskKey);
    // False once a stop that the backend never confirmed released the session
    // (and possibly a newer turn took it). A turn that no longer owns its
    // session must not touch the transcript, running state or queue.
    const ownsSession = () =>
      taskKeyBySessionRef.current.get(turnSessionId) === taskKey ||
      taskKeyBySessionRef.current.get(effectiveSessionId) === taskKey;
    markRunning(turnSessionId, true);
    if (isViewing()) syncBusyView();
    const displayText =
      turn.displayText ??
      (turn.attachment && !turn.text.trim()
        ? `📎 ${turn.attachment.filename ?? turn.attachment.path ?? t("chat.attachment")}`
        : turn.attachment
          ? `${turn.text}${turn.text.trim() ? "\n" : ""}📎 ${turn.attachment.filename ?? turn.attachment.path ?? t("chat.attachment")}`
          : turn.text);
    if (isViewing()) {
      setError(null);
      setSetupError(false);
      composerDbg("runTurn → setMessages (user bubble)");
      // Edit diffs of earlier turns are process info; drop them when a new turn starts.
      setTurnDiffsByTurnId({});
      const priorSteps = toolStepsRef.current;
      setMessages((m) => [
        ...keepLiveToolSteps(m, priorSteps),
        { role: "user", text: displayText },
        { role: "assistant", text: "" },
      ]);
      streamLenRef.current = 0;
      setToolSteps([]);
    }
    try {
      composerDbg("runTurn → chatSend invoke");
      // Backend-originated turns (background-task continuation, heartbeat) hold
      // the session gate without the UI knowing. Treat that as "queued behind
      // it" and retry instead of surfacing a hard error.
      const sendOnce = () => chatSend({
        prompt: turn.text,
        displayPrompt: displayText,
        sessionId: turnSessionId,
        projectDir: projectDir!,
        attachment: turn.attachment,
        chatMode: turn.chatModeOverride ?? chatModeRef.current,
        modelId: modelId || null,
        clearPlan: false,
        taskKey,
        enabledSkills: enabledSkills.length > 0 ? enabledSkills : null,
        agentId: activeAgent || null,
        sessionSource: SESSION_SOURCE_CODEZ,
        preferZh: i18n.language.startsWith("zh"),
      });
      let res = await sendOnce().catch((e) => e);
      for (
        let attempt = 0;
        attempt < 150 &&
        !(res && typeof res === "object" && "session_id" in res) &&
        String(res).includes("task queued/running");
        attempt++
      ) {
        await new Promise((r) => setTimeout(r, 2000));
        if (taskKeyBySessionRef.current.get(turnSessionId) !== taskKey) break;
        res = await sendOnce().catch((e) => e);
      }
      if (!res || typeof res !== "object" || !("session_id" in res)) throw res;
      composerDbg("runTurn ← chatSend ok", {
        sessionId: res.session_id,
        turnId: res.turn_id,
        responseLen: res.response_text.length,
      });
      if (res.session_id !== turnSessionId) {
        taskKeyBySessionRef.current.set(res.session_id, taskKey);
        if (turnBookRef.current.isRunning(turnSessionId)) {
          markRunning(turnSessionId, false);
          markRunning(res.session_id, true);
        }
        turnBookRef.current.rekey(turnSessionId, res.session_id, (queued) => ({
          ...queued,
          sessionId: res.session_id,
        }));
        if (queueEditRef.current?.sessionId === turnSessionId) {
          queueEditRef.current = { ...queueEditRef.current, sessionId: res.session_id };
        }
      }
      effectiveSessionId = res.session_id;
      const viewingNow = sessionRef.current === effectiveSessionId && ownsSession();
      // A turn that completed without error is the first successful task.
      markFirstTaskDone();
      setFirstTaskDone(true);
      if (viewingNow) {
        setSessionRef(effectiveSessionId);
        rememberLastSession(projectDir, effectiveSessionId);
        const turnId = res.turn_id ?? undefined;
        setMessages((m) => {
          const copy = m.slice();
          const last = copy[copy.length - 1];
          if (last?.role === "assistant" && !last.text.trim()) {
            copy[copy.length - 1] = { ...last, text: res.response_text, turnId };
          }
          return copy;
        });
        // Surface this turn's file edits in the global edge drawer + inline diff cards.
        if (turnId && projectDir) {
          try {
            const [changes, diffs] = await Promise.all([
              journalListPending(projectDir, effectiveSessionId),
              journalGetTurnDiffs(projectDir, effectiveSessionId, turnId),
            ]);
            if (sessionRef.current === effectiveSessionId) {
              setPendingReview({ sessionId: effectiveSessionId, changes });
              if (diffs.length > 0) {
                setTurnDiffsByTurnId((prev) => ({ ...prev, [turnId]: diffs }));
              }
            }
          } catch {
            // journal is best-effort; ignore listing failures
          }
        }
      }
    } catch (e) {
      const msg = String(e);
      composerDbg("runTurn ← chatSend error", { error: promptPreview(msg, 500) });
      if (isViewing() && ownsSession()) {
        if (msg.includes("402") || msg.toLowerCase().includes("insufficient_balance")) {
          setError(t("chat.llmBalanceError"));
          setSetupError(true);
        } else {
          setError(msg);
          setSetupError(isLlmSetupFailure(msg));
        }
      }
    } finally {
      if (!ownsSession()) {
        // Released by the stop watchdog. If nothing else took the session,
        // reconcile once with what the turn finally persisted; if a newer turn
        // is running, leave everything to it.
        if (!turnBookRef.current.isRunning(effectiveSessionId) && isViewing()) {
          await syncMessagesFromDb(effectiveSessionId).catch(() => {});
        }
      } else {
        markRunning(turnSessionId, false);
        markRunning(effectiveSessionId, false);
        taskKeyBySessionRef.current.delete(turnSessionId);
        taskKeyBySessionRef.current.delete(effectiveSessionId);
        const queue = turnBookRef.current.queueFor(effectiveSessionId);
        if (isViewing()) {
          syncBusyView();
          // Reload even when a follow-up is queued: the next turn clears the live
          // tool steps, and only the persisted rows still carry this turn's calls.
          try {
            composerDbg("runTurn → syncMessagesFromDb");
            await syncMessagesFromDb(effectiveSessionId);
            composerDbg("runTurn ← syncMessagesFromDb ok");
          } catch (syncErr) {
            composerDbg("runTurn ← syncMessagesFromDb failed", String(syncErr));
            // keep in-memory messages if reload fails
          }
        }
        if (projectDir && queue.length === 0) {
          listSessions(projectDir, SESSION_SOURCES_PROJECT_SHARED)
            .then(setSessions)
            .catch(() => setSessions([]));
          scheduleWorkspaceRefresh({ git: true, fileTree: true, force: true, delayMs: 0 });
        }
        // Drain this session's own follow-up queue, foreground or background.
        // Skip when an interrupt already started the next turn during the reload
        // above: that path marks the session running before this resumes.
        if (!turnBookRef.current.isRunning(effectiveSessionId)) {
          const next = turnBookRef.current.shiftNext(effectiveSessionId);
          if (next) {
            syncQueuedView(effectiveSessionId);
            void runTurnRef.current(next);
          }
        }
      }
      done();
    }
  };

  const doSend = useCallback(
    (text: string, att: ChatAttachment | null) => {
      // The turn belongs to the session on screen. Only that session's own
      // in-flight turn queues it; other sessions running in the background
      // must not block (or swallow) this send.
      const key = viewSessionKey();
      const turn = queuedTurn({ text, attachment: att, clearPlan: false, sessionId: key });
      if (turnBookRef.current.isRunning(key)) {
        enqueueTurn(turn);
      } else {
        void runTurnRef.current(turn);
      }
    },
    [viewSessionKey, enqueueTurn],
  );

  const submit = useCallback(() => {
    if (sessionReadOnly) {
      setToast(t("chat.teamSessionReadOnly"));
      return;
    }
    const done = composerDbgMark("submit");
    composerDbg("submit click", {
      chips: chipsSnapshot(composerChips),
      inputLen: input.length,
      inputPreview: promptPreview(input, 120),
      busy,
      mentionActive: Boolean(mention),
    });
    const text = composePromptWithChips(composerChips, input);
    const pendingAttachment = extractImageAttachment(composerChips);
    composerDbg("submit composed", {
      textLen: text.length,
      textPreview: promptPreview(text),
      hasImageAttachment: Boolean(pendingAttachment),
    });
    if (!text && !pendingAttachment) {
      composerDbg("submit aborted: empty");
      done();
      return;
    }
    if (queueEditRef.current?.sessionId === viewSessionKey()) {
      const anchor = queueEditRef.current;
      if (!anchor) return;
      clearComposer();
      autoResumeBySessionRef.current.delete(viewSessionKey());
      inputHistory.push(text);
      restoreEditedTurn({
        ...anchor.base,
        text,
        attachment: pendingAttachment,
        displayText: text.trim() ? undefined : anchor.base.displayText,
      });
      done();
      return;
    }
    if (!projectDir) {
      setError(t("chat.noProject"));
      done();
      return;
    }
    composerDbg("submit → clear input & chips");
    clearComposer();
    // A fresh user request restarts this session's auto-resume budget.
    autoResumeBySessionRef.current.delete(viewSessionKey());

    inputHistory.push(text);
    composerDbg("submit → doSend");
    // Ordinary Send always continues the task; local projection cannot authorize replacement.
    doSend(text, pendingAttachment);
    done();
  }, [
    sessionReadOnly,
    t,
    input,
    composerChips,
    projectDir,
    doSend,
    inputHistory,
    busy,
    mention,
    clearComposer,
    restoreEditedTurn,
    viewSessionKey,
  ]);

  const onModeChange = useCallback(
    (mode: ChatMode) => {
      chatModeRef.current = mode;
      setChatMode(mode);
      setModeNotice(mode === "plan" ? t("chat.modePlanHint") : t("chat.modeAgentHint"));
      window.setTimeout(() => setModeNotice(null), 4000);
    },
    [t],
  );

  const onPlanBuild = useCallback(
    (planPath: string) => {
      onModeChange("agent");
      const prompt = t("chat.planBuildPrompt", {
        defaultValue: "请按照计划文件 {{path}} 逐步执行，更新计划进度并产出验收证据。",
        path: planPath,
      });
      const key = viewSessionKey();
      const turn = queuedTurn({
        text: prompt,
        attachment: null,
        clearPlan: false,
        sessionId: key,
        chatModeOverride: "agent",
      });
      if (turnBookRef.current.isRunning(key)) {
        enqueueTurn(turn);
      } else {
        void runTurnRef.current(turn);
      }
    },
    [t, viewSessionKey, enqueueTurn, onModeChange],
  );

  /** plan_mode_suggest result: the backend halts the Agent turn on enter_plan,
   *  so start the Plan-mode turn automatically instead of leaving the user idle. */
  const onPlanDecision = useCallback(
    (mode: ChatMode) => {
      onModeChange(mode);
      if (mode !== "plan") return;
      const key = viewSessionKey();
      const turn = queuedTurn({
        text: t("chat.planEnterPrompt", {
          defaultValue: "已进入 Plan 模式，请继续：澄清需求并编写执行计划。",
        }),
        attachment: null,
        clearPlan: false,
        sessionId: key,
        chatModeOverride: "plan",
      });
      // The halted turn may still be winding down; queue if so.
      if (turnBookRef.current.isRunning(key)) {
        enqueueTurn(turn);
      } else {
        void runTurnRef.current(turn);
      }
    },
    [t, viewSessionKey, enqueueTurn, onModeChange],
  );

  const refreshSessions = useCallback(() => {
    if (!projectDir) {
      setSessions([]);
      return;
    }
    listSessions(projectDir, SESSION_SOURCES_PROJECT_SHARED)
      .then(setSessions)
      .catch(() => setSessions([]));
  }, [projectDir]);

  const syncMessagesFromDb = useCallback(
    async (sessionId: string) => {
      if (!projectDir) return;
      // Reload at least what is already on screen (plus headroom for the rows the
      // finished turn added) so older pages the user loaded are not thrown away.
      const cur = historyCursorRef.current;
      const already = cur.sessionId === sessionId ? cur.offset : 0;
      const page = await getMessagesPage(
        sessionId,
        projectDir,
        0,
        Math.max(HISTORY_PAGE, already + 20),
      );
      if (sessionRef.current !== sessionId) return;
      historyCursorRef.current = { sessionId, offset: page.next_offset };
      setHasMoreOlder(page.has_more);
      const loaded = page.messages.map(messageFromDto);
      // The in-memory transcript may already hold steps from earlier in this turn.
      const liveActivity = indexSubagentActivity(toolStepsRef.current);
      setMessages((prev) => {
        const activity = indexSubagentActivity(prev.flatMap((m) => m.tools ?? []));
        for (const [id, steps] of liveActivity) activity.set(id, steps);
        const turnById = new Map<string, string>();
        for (const m of prev) {
          if (m.id && m.turnId) turnById.set(m.id, m.turnId);
        }
        return loaded.map((msg) => {
          const turnId = msg.id ? turnById.get(msg.id) : undefined;
          const tools = msg.tools?.map((tool) => {
            const steps = activity.get(tool.id);
            return steps ? { ...tool, activity: steps } : tool;
          });
          return { ...msg, ...(turnId ? { turnId } : {}), ...(tools ? { tools } : {}) };
        });
      });
      return loaded;
    },
    [projectDir],
  );

  /** Prepend the next-older page. Resolves with how many messages were added. */
  const loadOlderHistory = useCallback(async (): Promise<number> => {
    const sessionId = sessionRef.current;
    if (!sessionId || !projectDir) return 0;
    const cur = historyCursorRef.current;
    if (cur.sessionId !== sessionId) return 0;
    const page = await getMessagesPage(sessionId, projectDir, cur.offset);
    if (sessionRef.current !== sessionId) return 0;
    historyCursorRef.current = { sessionId, offset: page.next_offset };
    setHasMoreOlder(page.has_more);
    const older = page.messages.map(messageFromDto);
    if (older.length === 0) return 0;
    setMessages((prev) => {
      const have = new Set(prev.map((m) => m.id).filter(Boolean));
      return [...older.filter((m) => !m.id || !have.has(m.id)), ...prev];
    });
    return older.length;
  }, [projectDir]);

  useEffect(() => {
    if (showSessions) refreshSessions();
  }, [showSessions, refreshSessions]);

  const newSession = useCallback(() => {
    parkQueueEdit();
    setPermissionRequest(null);
    // Detach the view only: any turn in flight keeps running in the
    // background under its own session, and its queue stays with it. The
    // fresh view gets a reserved draft id so its first send (and anything
    // queued behind it) is keyed independently from the very first event.
    setSessionRef(null);
    draftSessionIdRef.current = crypto.randomUUID();
    setActiveChatSession(draftSessionIdRef.current);
    discardStreamDelta();
    busyRef.current = false;
    setBusy(false);
    setQueuedView([]);
    setSessionReadOnly(false);
    rememberLastSession(projectDir, null);
    historyCursorRef.current = { sessionId: "", offset: 0 };
    setHasMoreOlder(false);
    setMessages([]);
    setTurnDiffsByTurnId({});
    setPlanItems([]);
    setToolSteps([]);
    setError(null);
    setShowSessions(false);
    setContextUsage(null);
    clearSessionArtifacts();
    // A pending `chat_ui` card belongs to the turn that produced it, so a fresh
    // session must start empty — otherwise the stale form reappears here.
    clearCards();
  }, [projectDir, clearSessionArtifacts, clearCards, discardStreamDelta, parkQueueEdit]);

  const switchSession = useCallback(
    async (id: string, source?: string) => {
      if (id !== sessionRef.current) parkQueueEdit();
      setPermissionRequest(null);
      // Re-selecting the session already on screen must not reload it from
      // the DB — that would wipe the in-flight stream and tool trace.
      if (id === sessionRef.current) {
        setShowSessions(false);
        return;
      }
      try {
        setSessionRef(id);
        const profile = loadSessionProfile(id);
        if (profile) {
          setModelId(
            llmProvidersRef.current.length ? pruneModelId(profile.modelId, llmProvidersRef.current) : profile.modelId,
          );
          setActiveAgent(profile.agentId);
          setEnabledSkills(profile.enabledSkills);
        }
        // The view now mirrors the target session: its own busy state (a
        // turn may still be running in the background) and its own queue —
        // never the previous session's. Unflushed stream deltas belong to
        // the session being left and are dropped, not repainted here.
        discardStreamDelta();
        syncBusyView();
        syncQueuedView(id);
        setSessionReadOnly(isReadOnlyInCodeZ(source));
        rememberLastSession(projectDir, id);
        historyCursorRef.current = { sessionId: id, offset: 0 };
        setPlanItems([]);
        setHasMoreOlder(false);
        setTurnDiffsByTurnId({});
        // A restored session opens on the newest message; older ones lazy-load
        // when the user scrolls up.
        stickToBottomRef.current = true;
        const loaded = await syncMessagesFromDb(id);
        if (sessionRef.current === id && turnBookRef.current.isRunning(id)) {
          // This session is mid-turn: give the live stream a trailing
          // assistant bubble to land in (persisted history ends at the
          // user message until the turn completes).
          // Live deltas append to the last assistant bubble and live tool steps
          // replace its persisted tools, so both must continue from what was
          // reloaded — not from 0, which splits the text at wrong offsets.
          const last = loaded?.[loaded.length - 1];
          if (!last || last.role === "user") {
            setMessages((prev) => [...prev, { role: "assistant", text: "" }]);
            streamLenRef.current = 0;
            setToolSteps([]);
          } else {
            streamLenRef.current = last.text.length;
            setToolSteps(last.tools ?? []);
          }
        }
        if (artifactScope?.handle) {
          void queryTaskPlan(artifactScope.handle, id)
            .then((r) => {
              if (sessionRef.current === id && r.current) applyPersistedPlan(r.current);
            })
            .catch(() => {});
        }
        if (sessionRef.current === id) pinToBottom();
        if (!turnBookRef.current.isRunning(id)) setToolSteps([]);
        setError(null);
        setShowSessions(false);
        setContextUsage(null);
        clearSessionArtifacts();
        clearCards();
      } catch (e) {
        setError(String(e));
      }
    },
    [
      projectDir,
      syncMessagesFromDb,
      clearSessionArtifacts,
      clearCards,
      artifactScope,
      applyPersistedPlan,
      discardStreamDelta,
      syncBusyView,
      syncQueuedView,
      parkQueueEdit,
      pinToBottom,
    ],
  );

  // After a restart, reopen the session that was active when the app closed.
  const switchSessionRef = useRef(switchSession);
  switchSessionRef.current = switchSession;
  // WorkZ asks CodeZ to open one of the project's sessions. If the project is not current yet,
  // hold the request and apply it when projectDir changes to the requested project.
  const projectDirForRouteRef = useRef(projectDir);
  projectDirForRouteRef.current = projectDir;
  const pendingCodezOpenRef = useRef<OpenCodezSessionDetail | null>(null);
  useEffect(() => {
    const onOpen = (event: Event) => {
      const detail = (event as CustomEvent<OpenCodezSessionDetail>).detail;
      if (!detail) return;
      if (sameProjectPath(detail.projectDir, projectDirForRouteRef.current)) {
        void switchSessionRef.current(detail.sessionId, detail.source ?? undefined);
      } else {
        pendingCodezOpenRef.current = detail;
      }
    };
    window.addEventListener(OPEN_CODEZ_SESSION_EVENT, onOpen);
    return () => window.removeEventListener(OPEN_CODEZ_SESSION_EVENT, onOpen);
  }, []);
  useEffect(() => {
    const pending = pendingCodezOpenRef.current;
    if (!pending || !sameProjectPath(pending.projectDir, projectDir)) return;
    pendingCodezOpenRef.current = null;
    void switchSessionRef.current(pending.sessionId, pending.source ?? undefined);
  }, [projectDir]);
  useEffect(() => {
    if (!projectDir || sessionRef.current || busyRef.current) return;
    const lastId = readLastSession(projectDir);
    if (!lastId) return;
    let cancelled = false;
    listSessions(projectDir, SESSION_SOURCES_PROJECT_SHARED)
      .then((list) => {
        if (cancelled || sessionRef.current || busyRef.current) return;
        const restored = list.find((s) => s.id === lastId);
        if (restored) {
          void switchSessionRef.current(lastId, restored.source);
        } else {
          rememberLastSession(projectDir, null);
        }
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, [projectDir]);

  const forkFromCheckpoint = useCallback(
    async (messageId: string, fullHistory: boolean) => {
      if (!sessionRef.current || !projectDir || busy) return;
      try {
        const forked = await forkSession(sessionRef.current, projectDir!, undefined, messageId, fullHistory);
        refreshSessions();
        await switchSession(forked.id, forked.source);
      } catch (e) {
        setError(String(e));
      }
    },
    [busy, projectDir, refreshSessions, switchSession],
  );

  const restoreToCheckpoint = useCallback(
    async (messageId: string) => {
      if (!sessionRef.current || !projectDir || busy) return;
      if (!(await confirmDialog(t("chat.checkpointRestoreConfirm"), { title: t("chat.checkpointRestoreTitle") }))) return;
      // Offer to also roll back the file edits the agent applied afterwards.
      // The file watcher reloads affected tabs + refreshes git status.
      const restoreFiles = await confirmDialog(t("chat.checkpointRestoreFiles"), { title: t("chat.checkpointRestoreTitle") });
      try {
        await restoreCheckpoint(sessionRef.current, messageId, projectDir!, restoreFiles);
        await syncMessagesFromDb(sessionRef.current);
        setPlanItems([]);
        setToolSteps([]);
        setError(null);
      } catch (e) {
        setError(String(e));
      }
    },
    [busy, projectDir, syncMessagesFromDb, t],
  );

  const undoTurnChanges = useCallback(
    async (turnId: string) => {
      if (!sessionRef.current || !projectDir || busy) return;
      if (!(await confirmDialog(t("agent.rollbackTurnConfirm"), { title: t("agent.rollbackTurn") }))) return;
      try {
        const restored = await journalUndoTurn(projectDir, sessionRef.current, turnId);
        setTurnDiffsByTurnId((prev) => {
          const copy = { ...prev };
          delete copy[turnId];
          return copy;
        });
        scheduleWorkspaceRefresh({ git: true, fileTree: true, force: true, delayMs: 0 });
        setToast(t("agent.rollbackTurnOk", { count: restored.length }));
      } catch (e) {
        setError(String(e));
      }
    },
    [busy, projectDir, scheduleWorkspaceRefresh, t],
  );

  const fork = useCallback(async () => {
    if (!sessionRef.current || !projectDir) return;
    try {
      const forked = await forkSession(sessionRef.current, projectDir!);
      refreshSessions();
      await switchSession(forked.id, forked.source);
    } catch (e) {
      setError(String(e));
    }
  }, [projectDir, refreshSessions, switchSession]);

  const exportCurrent = useCallback(async () => {
    const sid = sessionRef.current;
    if (!sid || !projectDir) return;
    const title = sessions.find((x) => x.id === sid)?.title || "session";
    const safe = title.replace(/[\\/:*?"<>|\s]+/g, "_").slice(0, 60) || "session";
    const sep = projectDir.includes("\\") ? "\\" : "/";
    try {
      const dest = await saveDialog({
        title: t("chat.exportSession"),
        defaultPath: `${projectDir}${sep}.agentz-sessions${sep}${safe}.agentz-session.json`,
        filters: [{ name: "AgentZ session", extensions: ["json"] }],
      });
      if (!dest) return;
      const count = await exportSession(sid, projectDir, dest);
      setToast(t("chat.exportSessionOk", { count, path: dest }));
    } catch (e) {
      setError(String(e));
    }
  }, [projectDir, sessions, t]);

  const importFromFile = useCallback(async () => {
    if (!projectDir) return;
    const sep = projectDir.includes("\\") ? "\\" : "/";
    try {
      const picked = await openDialog({
        title: t("chat.importSession"),
        defaultPath: `${projectDir}${sep}.agentz-sessions`,
        multiple: false,
        directory: false,
        filters: [{ name: "AgentZ session", extensions: ["json"] }],
      });
      if (!picked || Array.isArray(picked)) return;
      const meta = await importSession(projectDir, picked);
      refreshSessions();
      await switchSession(meta.id, meta.source);
      setToast(t("chat.importSessionOk", { count: meta.message_count }));
    } catch (e) {
      setError(String(e));
    }
  }, [projectDir, refreshSessions, switchSession, t]);

  /** Stop the turn of the session on screen (other sessions keep running). */
  const stopCurrent = useCallback(() => {
    const sid = sessionRef.current;
    if (!sid) return;
    const taskKey = taskKeyBySessionRef.current.get(sid) ?? null;
    // The click is acknowledged at once (the composer shows "stopping"), but the
    // session stays running until the backend reports the turn finished. While
    // it unwinds, tool results and context updates still arrive and belong on
    // screen, and a message sent now must queue behind it. Marking the session
    // idle here dropped those events and let a new turn start that the
    // unwinding turn then overwrote.
    if (turnBookRef.current.beginStop(sid)) {
      flushStreamDelta();
      const watchdog = setTimeout(() => {
        if (stopWatchdogsRef.current.get(sid) !== watchdog) return;
        // The backend never confirmed. Release the session so the user is not
        // locked out; the turn that is still unwinding no longer owns it (see
        // the ownership check in runTurn's `finally`).
        if (taskKeyBySessionRef.current.get(sid) === taskKey) taskKeyBySessionRef.current.delete(sid);
        markRunning(sid, false);
        const viewing = sessionRef.current === sid;
        if (viewing) syncBusyView();
        const next = turnBookRef.current.shiftNext(sid);
        if (next) {
          syncQueuedView(sid);
          void runTurnRef.current(next);
        } else if (viewing) {
          void syncMessagesFromDb(sid).catch(() => {});
        }
      }, STOP_WATCHDOG_MS);
      stopWatchdogsRef.current.set(sid, watchdog);
      syncBusyView();
    }
    void chatCancel(taskKey, sid);
  }, [markRunning, syncBusyView, syncQueuedView, flushStreamDelta, syncMessagesFromDb]);

  const removeSession = useCallback(
    async (id: string) => {
      if (!projectDir) return;
      if (!(await confirmDialog(t("chat.deleteSessionConfirm"), { title: t("chat.deleteSessionTitle") }))) return;
      try {
        await deleteSession(id, projectDir!);
        turnBookRef.current.deleteSession(id);
        removeSessionProfile(id);
        if (sessionRef.current === id) newSession();
        refreshSessions();
      } catch (e) {
        setError(String(e));
      }
    },
    [projectDir, newSession, refreshSessions, t],
  );

  const handleAttach = useCallback(async () => {
    if (!projectDir) return;
    try {
      const picked = await pickChatAttachment();
      if (!picked) return;
      if (picked.attachment.media_type.startsWith("image/")) {
        if (!appSettings || !visionCapable(appSettings, modelId, llmProviders)) {
          setToast(t("chat.visionRequired"));
          return;
        }
        const preview =
          picked.preview ??
          (picked.attachment.data
            ? `data:${picked.attachment.media_type};base64,${picked.attachment.data}`
            : "");
        if (!preview) return;
        addImageChip(picked.attachment, preview);
      } else if (picked.attachment.path) {
        const rel = absPathToProjectRel(picked.attachment.path, projectDir);
        setComposerChips((cur) => [...cur, createFileRefChip(rel, false, rel === picked.attachment.path)]);
      }
      taRef.current?.focus();
    } catch (e) {
      setError(String(e));
    }
  }, [projectDir, appSettings, modelId, llmProviders, addImageChip, t]);

  const handlePaste = useCallback(
    async (e: React.ClipboardEvent<HTMLTextAreaElement>) => {
      const items = e.clipboardData?.items;
      if (!items) return;
      for (const item of items) {
        if (!item.type.startsWith("image/")) continue;
        e.preventDefault();
        if (!appSettings || !visionCapable(appSettings, modelId, llmProviders)) {
          setToast(t("chat.visionRequired"));
          return;
        }
        const file = item.getAsFile();
        if (!file) return;
        const gen = composerGenRef.current;
        try {
          const dataUrl = await blobToDataUrl(file);
          if (gen !== composerGenRef.current) return;
          const data = dataUrlToBase64(dataUrl);
          addImageChip(
            {
              media_type: file.type || "image/png",
              data,
              filename: file.name || "paste.png",
              path: null,
            },
            dataUrl,
            gen,
          );
        } catch (err) {
          setError(String(err));
        }
        return;
      }
    },
    [appSettings, modelId, llmProviders, addImageChip, t],
  );

  const modelOptions = useMemo(() => {
    const opts: ComposerMenuOption[] = [
      {
        id: "",
        label: defaultModelLabel || t("chat.modelDefault"),
        hint: defaultModelHint || t("chat.modelDefault"),
      },
    ];
    for (const p of llmProviders) {
      opts.push({
        id: p.id,
        label: modelDisplayLabel(p),
        hint: modelLabel(p),
      });
    }
    return opts;
  }, [llmProviders, defaultModelLabel, defaultModelHint, t]);

  const modeOptions = useMemo(
    (): ComposerMenuOption[] => [
      { id: "agent", label: t("chat.modeAgent"), hint: t("chat.modeAgentHint") },
      { id: "plan", label: t("chat.modePlan"), hint: t("chat.modePlanHint") },
    ],
    [t],
  );

  const canSend = Boolean(projectDir && !sessionReadOnly && (input.trim() || composerChips.length > 0));

  const onInputChange = useCallback(
    (value: string, caret?: number) => {
      setInput(value);
      const pos = caret ?? value.length;
      const before = value.slice(0, pos);
      const m = before.match(/(?:^|\s)@([^\s]*)$/);
      if (m) {
        setMention({ query: m[1], start: pos - m[1].length - 1, caret: pos, active: 0 });
      } else {
        setMention(null);
        detectSlash(value, caret);
      }
    },
    [detectSlash],
  );

  const matches = useMemo(() => {
    if (!mention) return [];
    const q = mention.query.toLowerCase();
    const out: string[] = [];
    // Surface the whole-repo `@codebase` recall mention first.
    if (CODEBASE_MENTION.startsWith(q)) out.push(CODEBASE_MENTION);
    if (GRAPH_MENTION.startsWith(q)) out.push(GRAPH_MENTION);
    for (const f of files) {
      if (out.length >= 9) break;
      if (f.toLowerCase().includes(q)) out.push(f);
    }
    return out;
  }, [mention, files]);

  const pickMention = useCallback(
    (path: string) => {
      if (!mention) return;
      setInput((cur) => {
        const next = cur.slice(0, mention.start) + "@" + path + " " + cur.slice(mention.caret);
        const pos = mention.start + path.length + 2;
        requestAnimationFrame(() => {
          taRef.current?.focus();
          taRef.current?.setSelectionRange(pos, pos);
        });
        return next;
      });
      setMention(null);
    },
    [mention],
  );

  const onKeyDown = (e: React.KeyboardEvent<HTMLTextAreaElement>) => {
    const ta = e.currentTarget;
    if (handleSlashKeyDown(e)) return;
    const mentionActive = mention && matches.length > 1 && mention.query.length > 0;
    if (mentionActive) {
      if (e.key === "ArrowDown") {
        e.preventDefault();
        setMention({ ...mention, active: (mention.active + 1) % matches.length });
        return;
      }
      if (e.key === "ArrowUp") {
        e.preventDefault();
        setMention({ ...mention, active: (mention.active - 1 + matches.length) % matches.length });
        return;
      }
      if (e.key === "Enter" || e.key === "Tab") {
        e.preventDefault();
        pickMention(matches[mention.active]);
        return;
      }
      if (e.key === "Escape") {
        e.preventDefault();
        setMention(null);
        return;
      }
    }
    if (e.key === "ArrowUp" || e.key === "ArrowDown") {
      const atStart = ta.selectionStart === 0 && ta.selectionEnd === 0;
      const atEnd = ta.selectionStart === input.length && ta.selectionEnd === input.length;
      if (e.key === "ArrowUp" && !atStart) return;
      if (e.key === "ArrowDown" && !atEnd) return;
      const next = inputHistory.navigate(e.key === "ArrowUp" ? "up" : "down", input);
      if (next !== null) {
        e.preventDefault();
        setInput(next);
        setMention(null);
        requestAnimationFrame(() => {
          const el = taRef.current;
          if (!el) return;
          const pos = next.length;
          el.setSelectionRange(pos, pos);
        });
        return;
      }
    }
    if (e.key === "Enter" && !e.shiftKey) {
      e.preventDefault();
      submit();
    }
  };

  // AssistantMessageList is memoized so typing does not reparse historical
  // Markdown. Keep this prop stable; an inline callback defeats that boundary.
  const handlePermissionResolved = useCallback(() => {
    setPermissionRequest(null);
  }, []);

  const inputPlaceholder = !projectDir
    ? t("chat.noProject")
    : busy
      ? t("chat.placeholderBusyQueue")
      : chatMode === "plan"
        ? t("chat.placeholderPlan")
        : messages.length === 0
          ? t("chat.placeholder")
          : t("chat.placeholderFollowUp");

  return {
    t, i18n, panelRef, contextUsage, showSessions, setShowSessions, newSession, fork, exportCurrent, importFromFile, sessionRef, toast, showToast, dragOver, sessions, switchSession, removeSession, runningIds, stopCurrent, planItems, setPlanItems, clearPlan, busy, stopping, taskPanelOpen, setTaskPanelOpen, messages, toolSteps, turnDiffsByTurnId, queuedView, removeQueued, interruptQueued, steerQueued, editQueued, pendingCards, scrollRef, hasMoreOlder, loadOlderHistory, onSelectPath, forkFromCheckpoint, restoreToCheckpoint, undoTurnChanges, markSubmitted, markActionSent, cards, restoreCard, onModeChange, onPlanDecision, modeOptions, onPlanBuild, permissionRequest, handlePermissionResolved, needsSetup, requestOpenSettings, error, setupError, firstTaskDone, firstTaskFailureHint, input, onInputChange, submit, inputPlaceholder, canSend, composerChips, setComposerChips, composerDbg, chipsSnapshot, taRef, onKeyDown, handlePaste, modelId, modelOptions, setModelId, handleAttach, chatMode, installedSkills, enabledSkills, setEnabledSkills, setToast, agents, activeAgent, setActiveAgent, modeNotice, slash, slashMatches, pickSlash, slashLabel, mention, matches, pickMention, CODEBASE_MENTION, GRAPH_MENTION,
  };
}