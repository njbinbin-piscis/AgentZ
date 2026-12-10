/**
 * Editor host for AgentZ Native Plugin documents.
 *
 * Provides first-class dual editing on the SAME document:
 *   Visual Canvas (isolated plugin Webview) <-> Declarative ViewSpec <-> Monaco Source
 *
 * Tracks document revisions, supports Undo/Redo on visual edits, intercepts
 * `PERMISSION_DENIED:<perm>` with an in-context grant banner, routes
 * `openLocation` jumps to CodeZ, and requires explicit user review before
 * applying any proposed artifact (`changeset`, `skillDraft`, `connectorDraft`).
 */
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { invoke } from "@tauri-apps/api/core";
import CodeEditor, { type EditorConflictBannerProps } from "../workspaces/codez/CodeEditor";
import type { OpenTab } from "../workspaces/codez/types";
import DeclarativeViewRenderer from "./DeclarativeViewRenderer";
import {
  nativePluginApplyArtifact,
  nativePluginReadUiEntry,
  nativePluginRunJob,
  nativePluginSetPermissions,
  parsePermissionDenied,
} from "./nativePluginApi";
import { nativePluginRegistry } from "./nativePluginRegistry";
import { buildNativePluginSrcDoc, isBoundedWebviewMessage } from "./pluginWebviewSecurity";
import type {
  DeclarativeViewSpec,
  NativeDocumentMatch,
  PluginPermission,
  PluginUiEntryResponse,
  ProposedArtifact,
  SourceLocation,
  ViewSpecAction,
} from "./types";
import { deriveViewSpecFromDocument, validateViewSpec } from "./viewSpecValidator";
import "./plugins.css";

interface NativePluginEditorHostProps {
  tab: OpenTab;
  projectDir: string | null;
  match: NativeDocumentMatch;
  reveal?: { line: number; column: number; nonce: number } | null;
  onChange: (value: string) => void;
  onSave?: () => void;
  onOpenLocation?: (path: string, line?: number, column?: number) => void;
  conflict?: EditorConflictBannerProps | null;
}

type ActiveSurface = "canvas" | "declarative" | "source";

export default function NativePluginEditorHost({
  tab,
  projectDir,
  match,
  reveal,
  onChange,
  onSave,
  onOpenLocation,
  conflict,
}: NativePluginEditorHostProps) {
  const { t } = useTranslation();
  const hasWebview = match.view?.mode === "webview" && Boolean(match.view.entry);
  const [surface, setSurface] = useState<ActiveSurface>(
    hasWebview ? "canvas" : "declarative",
  );
  const [uiEntry, setUiEntry] = useState<PluginUiEntryResponse | null>(null);
  const [uiError, setUiError] = useState<string | null>(null);
  const [emittedSpec, setEmittedSpec] = useState<DeclarativeViewSpec | null>(null);

  // Revision & undo/redo stack for visual edits (kept synchronized with `tab.content`).
  const [revision, setRevision] = useState<number>(1);
  const revisionRef = useRef<number>(1);
  const lastContentRef = useRef<string>(tab.content);
  const undoStackRef = useRef<string[]>([]);
  const redoStackRef = useRef<string[]>([]);
  const [historyTick, setHistoryTick] = useState(0);

  // Permission prompt + Artifact review + Status toast
  const [pendingPermission, setPendingPermission] = useState<PluginPermission | null>(null);
  const [pendingArtifact, setPendingArtifact] = useState<ProposedArtifact | null>(null);
  const [applyingArtifact, setApplyingArtifact] = useState(false);
  const [statusMsg, setStatusMsg] = useState<string | null>(null);
  const [jobBusy, setJobBusy] = useState(false);

  const iframeRef = useRef<HTMLIFrameElement>(null);
  const pluginRef = useRef(match.plugin);
  pluginRef.current = match.plugin;

  // Reset per-document state when switching tabs or plugins.
  useEffect(() => {
    setSurface(hasWebview ? "canvas" : "declarative");
    setEmittedSpec(null);
    setPendingPermission(null);
    setPendingArtifact(null);
    setStatusMsg(null);
    undoStackRef.current = [];
    redoStackRef.current = [];
    lastContentRef.current = tab.content;
    revisionRef.current = 1;
    setRevision(1);
    setHistoryTick((n) => n + 1);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [tab.path, match.plugin.id, hasWebview]);

  // Increment document revision whenever `tab.content` changes (from Monaco or Canvas).
  useEffect(() => {
    if (tab.content !== lastContentRef.current) {
      lastContentRef.current = tab.content;
      revisionRef.current += 1;
      setRevision(revisionRef.current);
    }
  }, [tab.content]);

  // Load webview HTML entry + register scoped resource token on mount.
  useEffect(() => {
    if (!hasWebview || !match.view) {
      setUiEntry(null);
      return;
    }
    let cancelled = false;
    let activeToken: string | null = null;
    setUiError(null);
    void (async () => {
      try {
        const res = await nativePluginReadUiEntry(match.plugin.id, match.view!.id);
        if (cancelled) {
          void invoke("webview_resources_unregister", { token: res.resourceToken }).catch(() => {});
          return;
        }
        activeToken = res.resourceToken;
        setUiEntry(res);
      } catch (e) {
        if (!cancelled) setUiError(String(e));
      }
    })();
    return () => {
      cancelled = true;
      if (activeToken) {
        void invoke("webview_resources_unregister", { token: activeToken }).catch(() => {});
      }
    };
  }, [hasWebview, match.plugin.id, match.view]);

  const postToIframe = useCallback((payload: Record<string, unknown>) => {
    iframeRef.current?.contentWindow?.postMessage(
      { __agentzNativePlugin: true, ...payload },
      "*",
    );
  }, []);

  const pushDocumentSnapshot = useCallback(() => {
    postToIframe({
      kind: "host.document",
      document: {
        path: tab.path,
        name: tab.name,
        content: tab.content,
        revision: revisionRef.current,
        dirty: tab.isDirty,
        projectDir,
        grantedPermissions: pluginRef.current.grantedPermissions,
      },
    });
  }, [postToIframe, projectDir, tab.content, tab.isDirty, tab.name, tab.path]);

  // Push fresh document state into the isolated canvas whenever content/revision/permissions change.
  useEffect(() => {
    if (surface === "canvas" && uiEntry) {
      pushDocumentSnapshot();
    }
  }, [surface, uiEntry, revision, tab.isDirty, match.plugin.grantedPermissions, pushDocumentSnapshot]);

  const applyVisualEdit = useCallback(
    (nextContent: string, baseRevision: number): { ok: boolean; revision: number; error?: string } => {
      if (baseRevision !== revisionRef.current) {
        return {
          ok: false,
          revision: revisionRef.current,
          error: `STALE_REVISION: expected ${revisionRef.current}, got ${baseRevision}`,
        };
      }
      if (!pluginRef.current.grantedPermissions.includes("documents.proposeEdit")) {
        setPendingPermission("documents.proposeEdit");
        return {
          ok: false,
          revision: revisionRef.current,
          error: "PERMISSION_DENIED:documents.proposeEdit",
        };
      }
      undoStackRef.current.push(lastContentRef.current);
      if (undoStackRef.current.length > 50) undoStackRef.current.shift();
      redoStackRef.current = [];
      lastContentRef.current = nextContent;
      revisionRef.current += 1;
      setRevision(revisionRef.current);
      setHistoryTick((n) => n + 1);
      onChange(nextContent);
      return { ok: true, revision: revisionRef.current };
    },
    [onChange],
  );

  const handleUndo = useCallback(() => {
    const prev = undoStackRef.current.pop();
    if (prev === undefined) return;
    redoStackRef.current.push(lastContentRef.current);
    lastContentRef.current = prev;
    revisionRef.current += 1;
    setRevision(revisionRef.current);
    setHistoryTick((n) => n + 1);
    onChange(prev);
  }, [onChange]);

  const handleRedo = useCallback(() => {
    const next = redoStackRef.current.pop();
    if (next === undefined) return;
    undoStackRef.current.push(lastContentRef.current);
    lastContentRef.current = next;
    revisionRef.current += 1;
    setRevision(revisionRef.current);
    setHistoryTick((n) => n + 1);
    onChange(next);
  }, [onChange]);

  const executeJob = useCallback(
    async (jobId: string, params: Record<string, unknown> = {}) => {
      setJobBusy(true);
      setStatusMsg(null);
      try {
        const res = await nativePluginRunJob(match.plugin.id, jobId, projectDir, params);
        if (res.artifacts && res.artifacts.length > 0) {
          setPendingArtifact(res.artifacts[0]);
        }
        return res;
      } catch (e) {
        const denied = parsePermissionDenied(e);
        if (denied) setPendingPermission(denied);
        throw e;
      } finally {
        setJobBusy(false);
      }
    },
    [match.plugin.id, projectDir],
  );

  // Listen to typed RPC calls coming from the sandboxed plugin Webview.
  useEffect(() => {
    const onMessage = (event: MessageEvent) => {
      if (event.source !== iframeRef.current?.contentWindow || event.origin !== "null") return;
      const data = event.data;
      if (!data || typeof data !== "object" || data.__agentzNativePlugin !== true) return;
      if (!isBoundedWebviewMessage(data)) return;

      if (data.kind === "ui.ready") {
        pushDocumentSnapshot();
        return;
      }
      if (data.kind !== "rpc.req") return;

      const reqId = String(data.id ?? "");
      const method = String(data.method ?? "");
      const params = (data.params && typeof data.params === "object"
        ? data.params
        : {}) as Record<string, unknown>;

      const replyOk = (result: unknown) =>
        postToIframe({ kind: "rpc.res", id: reqId, ok: true, result });
      const replyErr = (error: string) =>
        postToIframe({ kind: "rpc.res", id: reqId, ok: false, error });

      void (async () => {
        try {
          switch (method) {
            case "documents.proposeEdit": {
              const content = typeof params.content === "string" ? params.content : "";
              const baseRev = typeof params.baseRevision === "number" ? params.baseRevision : -1;
              const outcome = applyVisualEdit(content, baseRev);
              if (outcome.ok) replyOk({ revision: outcome.revision });
              else replyErr(outcome.error ?? "Edit rejected");
              break;
            }
            case "editor.openLocation": {
              const targetPath = typeof params.path === "string" ? params.path : "";
              const line = typeof params.line === "number" ? params.line : 1;
              const column = typeof params.column === "number" ? params.column : 1;
              if (!targetPath) {
                replyErr("Missing path");
                return;
              }
              onOpenLocation?.(targetPath, line, column);
              replyOk({ opened: true });
              break;
            }
            case "jobs.run": {
              const jobId = typeof params.jobId === "string" ? params.jobId : "";
              const jobParams =
                params.params && typeof params.params === "object"
                  ? (params.params as Record<string, unknown>)
                  : {};
              const result = await executeJob(jobId, jobParams);
              replyOk(result);
              break;
            }
            case "artifacts.propose": {
              if (!pluginRef.current.grantedPermissions.includes("artifacts.propose")) {
                setPendingPermission("artifacts.propose");
                replyErr("PERMISSION_DENIED:artifacts.propose");
                return;
              }
              const artifact = params.artifact as ProposedArtifact | undefined;
              if (!artifact || !artifact.kind || !artifact.title) {
                replyErr("Invalid artifact payload");
                return;
              }
              setPendingArtifact(artifact);
              replyOk({ queuedForReview: true });
              break;
            }
            case "permissions.request": {
              const perm = params.permission as PluginPermission | undefined;
              if (perm && pluginRef.current.manifest.permissions?.includes(perm)) {
                setPendingPermission(perm);
                replyOk({ prompted: true });
              } else {
                replyErr("Permission not declared in manifest");
              }
              break;
            }
            case "view.emitViewSpec": {
              const validated = validateViewSpec(params.spec);
              if (!validated.ok) {
                replyErr(validated.error);
                return;
              }
              setEmittedSpec(validated.spec);
              replyOk({ accepted: true });
              break;
            }
            default:
              replyErr(`Unknown host RPC method: ${method}`);
          }
        } catch (e) {
          replyErr(String(e));
        }
      })();
    };

    window.addEventListener("message", onMessage);
    return () => window.removeEventListener("message", onMessage);
  }, [applyVisualEdit, executeJob, onOpenLocation, postToIframe, pushDocumentSnapshot]);

  const grantPendingPermission = useCallback(async () => {
    if (!pendingPermission) return;
    const next = Array.from(
      new Set([...pluginRef.current.grantedPermissions, pendingPermission]),
    );
    await nativePluginSetPermissions(match.plugin.id, next);
    await nativePluginRegistry.refresh();
    setStatusMsg(t("nativePlugins.permissionGranted", { perm: pendingPermission }));
    setPendingPermission(null);
  }, [match.plugin.id, pendingPermission, t]);

  const approvePendingArtifact = useCallback(async () => {
    if (!pendingArtifact) return;
    setApplyingArtifact(true);
    try {
      const applied = await nativePluginApplyArtifact(
        match.plugin.id,
        projectDir,
        pendingArtifact,
      );
      setStatusMsg(applied.message);
      setPendingArtifact(null);
    } catch (e) {
      const denied = parsePermissionDenied(e);
      if (denied) setPendingPermission(denied);
      setStatusMsg(String(e));
    } finally {
      setApplyingArtifact(false);
    }
  }, [match.plugin.id, pendingArtifact, projectDir]);

  const derivedSpec = useMemo(
    () => emittedSpec ?? deriveViewSpecFromDocument(tab.content, tab.name),
    [emittedSpec, tab.content, tab.name],
  );

  const srcDoc = useMemo(() => {
    if (!uiEntry) return "";
    return buildNativePluginSrcDoc(
      uiEntry.html,
      uiEntry.enableScripts,
      uiEntry.resourceToken,
    );
  }, [uiEntry]);

  const handleDeclarativeLocation = useCallback(
    (loc: SourceLocation) => {
      onOpenLocation?.(loc.path, loc.line ?? 1, loc.column ?? 1);
    },
    [onOpenLocation],
  );

  const handleDeclarativeAction = useCallback(
    (action: ViewSpecAction) => {
      if (action.jobId) {
        void executeJob(action.jobId, action.params ?? {}).catch((e) => {
          setStatusMsg(String(e));
        });
      }
    },
    [executeJob],
  );

  // Reference historyTick so undo/redo button disabled state stays fresh.
  const canUndo = historyTick >= 0 && undoStackRef.current.length > 0;
  const canRedo = historyTick >= 0 && redoStackRef.current.length > 0;

  return (
    <div className="agentz-file-view-body azp-editor-host">
      <div className="agentz-file-view-toolbar azp-toolbar">
        <span className="azp-plugin-pill" title={match.plugin.id}>
          {match.plugin.manifest.displayName || match.plugin.manifest.name} · v{match.plugin.version}
        </span>

        {hasWebview && (
          <button
            type="button"
            className={surface === "canvas" ? "active" : ""}
            onClick={() => setSurface("canvas")}
          >
            {t("nativePlugins.viewCanvas")}
          </button>
        )}

        {derivedSpec && (
          <button
            type="button"
            className={surface === "declarative" ? "active" : ""}
            onClick={() => setSurface("declarative")}
          >
            {t("nativePlugins.viewDeclarative")}
          </button>
        )}

        <button
          type="button"
          className={surface === "source" ? "active" : ""}
          onClick={() => setSurface("source")}
        >
          {t("ide.viewSource")}
        </button>

        <div className="azp-toolbar-spacer" />

        {surface !== "source" && (
          <>
            <button
              type="button"
              onClick={handleUndo}
              disabled={!canUndo}
              title={t("nativePlugins.undoVisual")}
            >
              {t("nativePlugins.undo")}
            </button>
            <button
              type="button"
              onClick={handleRedo}
              disabled={!canRedo}
              title={t("nativePlugins.redoVisual")}
            >
              {t("nativePlugins.redo")}
            </button>
            {onSave && (
              <button
                type="button"
                onClick={onSave}
                disabled={!tab.isDirty}
              >
                {t("nativePlugins.save")}
              </button>
            )}
          </>
        )}

        <span className="azp-rev-badge">rev {revision}</span>
        {jobBusy && <span className="azp-rev-badge">{t("nativePlugins.jobRunning")}</span>}
      </div>

      {pendingPermission && (
        <div className="azp-banner azp-banner-warn">
          <span>
            {t("nativePlugins.permissionPrompt", {
              plugin: match.plugin.id,
              perm: pendingPermission,
            })}
          </span>
          <div className="azp-banner-actions">
            <button
              type="button"
              className="azp-btn azp-btn-primary"
              onClick={() => void grantPendingPermission()}
            >
              {t("nativePlugins.grant")}
            </button>
            <button
              type="button"
              className="azp-btn azp-btn-secondary"
              onClick={() => setPendingPermission(null)}
            >
              {t("nativePlugins.deny")}
            </button>
          </div>
        </div>
      )}

      {statusMsg && (
        <div className="azp-banner azp-banner-info">
          <span>{statusMsg}</span>
          <button
            type="button"
            className="azp-btn azp-btn-secondary"
            onClick={() => setStatusMsg(null)}
          >
            {t("common.dismiss")}
          </button>
        </div>
      )}

      <div className="azp-surface-body">
        {surface === "source" ? (
          <CodeEditor
            tab={tab}
            theme="violet"
            projectDir={projectDir}
            reveal={reveal}
            onChange={onChange}
            onSave={onSave}
            conflict={conflict}
          />
        ) : surface === "declarative" && derivedSpec ? (
          <DeclarativeViewRenderer
            spec={derivedSpec}
            onOpenLocation={handleDeclarativeLocation}
            onRunAction={handleDeclarativeAction}
          />
        ) : uiError ? (
          <div className="agentz-preview-failed">{uiError}</div>
        ) : !srcDoc ? (
          <div className="agentz-preview-failed">{t("nativePlugins.loadingView")}</div>
        ) : (
          <iframe
            ref={iframeRef}
            className="agentz-webview-frame"
            title={match.view?.title ?? tab.name}
            sandbox={uiEntry?.enableScripts ? "allow-scripts" : ""}
            referrerPolicy="no-referrer"
            srcDoc={srcDoc}
          />
        )}
      </div>

      {pendingArtifact && (
        <div className="azp-modal-overlay" onClick={() => !applyingArtifact && setPendingArtifact(null)}>
          <div className="azp-modal" onClick={(e) => e.stopPropagation()}>
            <div className="azp-modal-header">
              <strong>{t("nativePlugins.artifactReviewTitle")}</strong>
              <span className="azp-badge">{pendingArtifact.kind}</span>
            </div>
            <div className="azp-modal-sub">
              <strong>{pendingArtifact.title}</strong>
              {pendingArtifact.summary ? ` — ${pendingArtifact.summary}` : ""}
            </div>
            <div className="azp-modal-body">
              {pendingArtifact.kind === "agentz.changeset" &&
                (pendingArtifact.files ?? []).map((f) => (
                  <div key={f.path} className="azp-artifact-file">
                    <div className="azp-artifact-file-path">{f.path}</div>
                    <pre className="azp-artifact-pre">{f.content}</pre>
                  </div>
                ))}
              {pendingArtifact.kind === "agentz.skillDraft" && (
                <div className="azp-artifact-file">
                  <div className="azp-artifact-file-path">
                    skills/draft/{pendingArtifact.skillSlug ?? pendingArtifact.id}/SKILL.md
                  </div>
                  <pre className="azp-artifact-pre">{pendingArtifact.skillMarkdown ?? ""}</pre>
                </div>
              )}
              {pendingArtifact.kind === "agentz.connectorDraft" && (
                <div className="azp-artifact-file">
                  <div className="azp-artifact-file-path">
                    connectors/{pendingArtifact.connectorId ?? pendingArtifact.id}/connector.json (enabled: false)
                  </div>
                  <pre className="azp-artifact-pre">
                    {JSON.stringify(pendingArtifact.connectorJson ?? {}, null, 2)}
                  </pre>
                </div>
              )}
              {pendingArtifact.kind === "fde.evidence" && (
                <pre className="azp-artifact-pre">
                  {JSON.stringify(pendingArtifact.evidence ?? {}, null, 2)}
                </pre>
              )}
            </div>
            <div className="azp-modal-footer">
              <button
                type="button"
                className="azp-btn azp-btn-secondary"
                disabled={applyingArtifact}
                onClick={() => setPendingArtifact(null)}
              >
                {t("common.cancel")}
              </button>
              {pendingArtifact.kind !== "fde.evidence" && (
                <button
                  type="button"
                  className="azp-btn azp-btn-primary"
                  disabled={applyingArtifact}
                  onClick={() => void approvePendingArtifact()}
                >
                  {applyingArtifact
                    ? t("nativePlugins.applying")
                    : t("nativePlugins.approveAndApply")}
                </button>
              )}
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
