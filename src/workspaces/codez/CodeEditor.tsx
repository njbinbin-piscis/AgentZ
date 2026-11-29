import { useRef, useEffect, useCallback, useState, useSyncExternalStore } from "react";
import { useTranslation } from "react-i18next";
import Editor, { DiffEditor, type OnMount } from "@monaco-editor/react";
import type * as Monaco from "monaco-editor";
import { themeStore, ACTIVE_EDITOR_THEME_KEY, syncEditorThemeWithAppearance } from "./themeStore";
import {
  DEFAULT_EDITOR_FONT_SIZE,
  getEffectiveEditorFontSize,
  setEditorBaseFontSize,
  stepEditorBaseFontSize,
} from "../../theme";
import type { OpenTab } from "./types";
import {
  languageForFile,
  monacoLanguageForFileWithExtensions as monacoLanguageForFile,
  registerLspProviders,
  type LspProvidersRegistration,
  type LspHealth,
} from "../../services/tauri/lsp";
import { acquireLspSession } from "../../services/tauri/lspSession";
import { fileUriString } from "../../services/tauri/editorUri";
import { inlineEdit, aiInlineCompletion, cancelAiInlineCompletion } from "../../services/tauri/edit";
import { diffLines } from "./lineDiff";
import { registerPersistedSnippets } from "./extensionStore";
import { extensionService } from "../../extensions/extensionService";
import { languageRegistry } from "../../extensions/languageRegistry";
import { applyTextMateToMonaco } from "../../extensions/textmate";
import { attachBreakpointGutter } from "../../extensions/debug/breakpoints";
import "./InlineEdit.css";

/** localStorage flag gating AI Tab (ghost-text) completion. */
function tabCompleteEnabled(): boolean {
  return localStorage.getItem("agentz-tab-complete") !== "0";
}

function completionModelId(): string | null {
  const id = localStorage.getItem("agentz-completion-model-id");
  return id && id.trim() ? id : null;
}

/** Guard so the inline-completion provider is only registered once globally. */
let inlineCompletionRegistered = false;
const activeCompletionByDocument = new Map<string, string>();

/** Guard so persisted .vsix snippet providers are only registered once. */
let persistedSnippetsRegistered = false;
/** Guard so extension languages + TextMate grammars wire to Monaco once globally. */
let extensionLanguagesWired = false;

interface InlineEditState {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  range: any;
  original: string;
  before: string;
  after: string;
  instruction: string;
  proposed: string | null;
  busy: boolean;
  error: string | null;
  /// Set once the proposal is applied in-place for preview (green range).
  applied: {
    startLine: number;
    endLine: number;
    /** Exact generated range; used for a scoped inverse edit on Reject. */
    replacementRange: Monaco.IRange;
    /** Reject is safe only while the preview remains the latest model edit. */
    modelVersion: number;
  } | null;
}

export interface EditorConflictBannerProps {
  fileName: string;
  onViewDiff: () => void;
  onAcceptDisk: () => void;
  onKeepMine: () => void;
}

interface CodeEditorProps {
  tab: OpenTab;
  theme: string;
  projectDir: string | null;
  onChange: (value: string) => void;
  onSave?: () => void;
  /// When set (and matching this tab), move the cursor to line/column and
  /// reveal it. `nonce` forces re-reveal even for the same line.
  reveal?: { line: number; column: number; nonce: number } | null;
  conflict?: EditorConflictBannerProps | null;
}

export default function CodeEditor({ tab, projectDir, onChange, onSave, reveal, conflict }: CodeEditorProps) {
  const { t } = useTranslation();
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const editorRef = useRef<any>(null);
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const diffEditorRef = useRef<any>(null);
  const [editorFontSize, setEditorFontSize] = useState<number>(() =>
    getEffectiveEditorFontSize(),
  );
  const lspRef = useRef<LspProvidersRegistration | null>(null);
  const lspGenerationRef = useRef(0);
  const lspClientRef = useRef<import("../../services/tauri/lsp").LspClient | null>(null);
  // Monaco namespace captured at mount; the LSP effect below needs it to wire
  // providers/markers after `onMount` has fired (which happens only once).
  const monacoRef = useRef<typeof Monaco | null>(null);
  const [monacoReady, setMonacoReady] = useState(false);
  const [lspHealth, setLspHealth] = useState<LspHealth>("idle");
  const didChangeTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const bpDisposeRef = useRef<any>(null);
  const [inline, setInline] = useState<InlineEditState | null>(null);
  const inlineStateRef = useRef<InlineEditState | null>(null);
  inlineStateRef.current = inline;
  const inlineRequestGenerationRef = useRef(0);
  const activeTabPathRef = useRef(tab.path);
  activeTabPathRef.current = tab.path;
  const editorTheme = useSyncExternalStore(themeStore.subscribe, themeStore.getSnapshot);

  // Move the cursor to a target line/column and center it (used by Search
  // "go to result" and other navigation). Reads the latest `reveal` via a ref.
  const revealRef = useRef(reveal);
  revealRef.current = reveal;
  const applyReveal = useCallback(() => {
    const editor = editorRef.current;
    const r = revealRef.current;
    if (!editor || !r) return;
    const line = Math.max(1, r.line || 1);
    const column = Math.max(1, r.column || 1);
    editor.revealLineInCenter?.(line);
    editor.setPosition?.({ lineNumber: line, column });
    editor.focus?.();
  }, []);

  useEffect(() => {
    if (reveal) applyReveal();
  }, [reveal, applyReveal]);

  useEffect(() => {
    const syncFontSize = () => {
      const nextSize = getEffectiveEditorFontSize();
      setEditorFontSize(nextSize);
      editorRef.current?.updateOptions?.({ fontSize: nextSize });
      diffEditorRef.current?.updateOptions?.({ fontSize: nextSize });
    };
    window.addEventListener("agentz-font-scale", syncFontSize);
    return () => window.removeEventListener("agentz-font-scale", syncFontSize);
  }, []);

  // Monaco decorations (green "added" lines) + view zone (red "removed" block)
  // backing the in-editor inline diff preview.
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const decoRef = useRef<any>(null);
  const viewZoneIdRef = useRef<string | null>(null);

  const clearInlinePreview = useCallback(() => {
    const editor = editorRef.current;
    decoRef.current?.clear?.();
    decoRef.current = null;
    if (editor && viewZoneIdRef.current) {
      const id = viewZoneIdRef.current;
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      editor.changeViewZones((acc: any) => acc.removeZone(id));
      viewZoneIdRef.current = null;
    }
  }, []);

  // Open the Cmd-K inline-edit widget for the current selection (or line).
  const openInlineRef = useRef<() => void>(() => {});
  openInlineRef.current = () => {
    const editor = editorRef.current;
    if (!editor || tab.isReadOnly) return;
    const model = editor.getModel?.();
    if (!model) return;
    if (inlineStateRef.current) clearInlinePreview();
    let sel = editor.getSelection?.();
    if (!sel) return;
    if (sel.isEmpty?.()) {
      // Expand an empty selection to the whole current line.
      const ln = sel.startLineNumber;
      sel = {
        startLineNumber: ln,
        startColumn: 1,
        endLineNumber: ln,
        endColumn: model.getLineMaxColumn(ln),
      };
    }
    const original = model.getValueInRange(sel);
    const totalLines = model.getLineCount();
    const beforeStart = Math.max(1, sel.startLineNumber - 40);
    const afterEnd = Math.min(totalLines, sel.endLineNumber + 40);
    const before =
      sel.startLineNumber > 1
        ? model.getValueInRange({
            startLineNumber: beforeStart,
            startColumn: 1,
            endLineNumber: sel.startLineNumber,
            endColumn: 1,
          })
        : "";
    const after =
      sel.endLineNumber < totalLines
        ? model.getValueInRange({
            startLineNumber: sel.endLineNumber,
            startColumn: model.getLineMaxColumn(sel.endLineNumber),
            endLineNumber: afterEnd,
            endColumn: model.getLineMaxColumn(afterEnd),
          })
        : "";
    setInline({
      range: sel,
      original,
      before,
      after,
      instruction: "",
      proposed: null,
      busy: false,
      error: null,
      applied: null,
    });
  };

  // Apply the proposal in-place and render the inline diff: green decorations
  // over the new lines + a red view zone above showing the replaced original.
  const applyInlinePreview = useCallback((s: InlineEditState, proposed: string) => {
    const editor = editorRef.current;
    const model = editor?.getModel?.();
    if (!editor || !model) return null;

    editor.executeEdits("agentz-inline-edit", [{ range: s.range, text: proposed }]);

    const startLine: number = s.range.startLineNumber;
    const proposedLineCount = proposed.length === 0 ? 0 : proposed.split("\n").length;
    const endLine = startLine + proposedLineCount - 1;

    // Line-level diff so only changed lines are highlighted (not the whole
    // block): added lines get a green decoration in place; removed lines are
    // collected into the red view zone above.
    const origLines = s.original.length === 0 ? [] : s.original.split("\n");
    const newLines = proposed.length === 0 ? [] : proposed.split("\n");
    const ops = diffLines(origLines, newLines);

    const addedDecos = ops
      .filter((o) => o.type === "add")
      .map((o) => ({
        range: {
          startLineNumber: startLine + o.bIndex,
          startColumn: 1,
          endLineNumber: startLine + o.bIndex,
          endColumn: 1,
        },
        options: { isWholeLine: true, className: "agentz-inline-added-line" },
      }));
    if (addedDecos.length > 0) {
      decoRef.current = editor.createDecorationsCollection(addedDecos);
    }

    // Red "removed" block: only the lines that were actually deleted/changed.
    const removed = ops.filter((o) => o.type === "remove").map((o) => o.text);
    if (removed.length > 0) {
      const dom = document.createElement("div");
      dom.className = "agentz-inline-removed-zone";
      dom.textContent = removed.join("\n");
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      editor.changeViewZones((acc: any) => {
        viewZoneIdRef.current = acc.addZone({
          afterLineNumber: Math.max(0, startLine - 1),
          heightInLines: removed.length,
          domNode: dom,
        });
      });
    }

    const replacementRange: Monaco.IRange = proposedLineCount === 0
      ? {
          startLineNumber: startLine,
          startColumn: s.range.startColumn,
          endLineNumber: startLine,
          endColumn: s.range.startColumn,
        }
      : {
          startLineNumber: startLine,
          startColumn: s.range.startColumn,
          endLineNumber: endLine,
          endColumn:
            proposedLineCount === 1
              ? s.range.startColumn + proposed.length
              : proposed.split("\n").slice(-1)[0].length + 1,
        };
    editor.revealLineInCenter?.(startLine);
    return { startLine, endLine, replacementRange, modelVersion: model.getVersionId() };
  }, []);

  const runInline = useCallback(async () => {
    const s = inlineStateRef.current;
    if (!s || !s.instruction.trim() || s.busy) return;
    const editor = editorRef.current;
    const requestModelUri = editor?.getModel?.()?.uri?.toString?.() ?? "";
    const requestPath = tab.path;
    const requestGeneration = ++inlineRequestGenerationRef.current;
    setInline((cur) => (cur ? { ...cur, busy: true, error: null } : cur));
    try {
      const proposed = await inlineEdit({
        instruction: s.instruction,
        selection: s.original,
        language: tab.language || languageForFile(tab.path),
        beforeContext: s.before,
        afterContext: s.after,
      });
      const fresh = inlineStateRef.current;
      const currentModelUri = editorRef.current?.getModel?.()?.uri?.toString?.() ?? "";
      if (
        !fresh ||
        requestGeneration !== inlineRequestGenerationRef.current ||
        requestPath !== activeTabPathRef.current ||
        requestModelUri !== currentModelUri
      ) {
        return; // cancelled, superseded, or switched to another editor model
      }
      const applied = applyInlinePreview(fresh, proposed);
      setInline((cur) => (cur ? { ...cur, proposed, busy: false, applied } : cur));
    } catch (e) {
      setInline((cur) => (cur ? { ...cur, busy: false, error: String(e) } : cur));
    }
  }, [tab.language, tab.path, applyInlinePreview]);

  // Chat "Apply": replace the whole buffer with a proposed code block and show
  // the same inline diff preview (green added / red removed) so the user can
  // accept (Enter) or reject (Esc) it — reusing the Cmd-K machinery.
  const applyProposedRef = useRef<(code: string) => void>(() => {});
  applyProposedRef.current = (proposed: string) => {
    const editor = editorRef.current;
    const model = editor?.getModel?.();
    if (!editor || !model || tab.isReadOnly) return;
    if (inlineStateRef.current) clearInlinePreview();
    const fullRange = model.getFullModelRange();
    const original = model.getValue();
    const state: InlineEditState = {
      range: fullRange,
      original,
      before: "",
      after: "",
      instruction: "(chat apply)",
      proposed,
      busy: false,
      error: null,
      applied: null,
    };
    const applied = applyInlinePreview(state, proposed);
    setInline({ ...state, applied });
    editor.focus?.();
  };

  // Register this editor as the active Apply target while it is mounted.
  useEffect(() => {
    const handler = (code: string) => applyProposedRef.current(code);
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    (window as any).__agentz_apply_handler = handler;
    return () => {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      if ((window as any).__agentz_apply_handler === handler) {
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        (window as any).__agentz_apply_handler = null;
      }
    };
  }, [tab.path]);

  // Accept: keep the applied text, just drop the diff overlay.
  const acceptInline = useCallback(() => {
    clearInlinePreview();
    setInline(null);
  }, [clearInlinePreview]);

  // Reject only the preview edit. Generic Monaco undo could erase a user edit
  // made after the preview was generated, so use a guarded inverse edit.
  const rejectInline = useCallback(() => {
    const editor = editorRef.current;
    const state = inlineStateRef.current;
    const applied = state?.applied;
    const model = editor?.getModel?.();
    if (editor && model && state && applied) {
      if (model.getVersionId() !== applied.modelVersion) {
        setInline((cur) => cur ? {
          ...cur,
          error: "The document changed after this preview; reject it manually to avoid overwriting your edit.",
        } : cur);
        return;
      }
      editor.executeEdits("agentz-inline-reject", [{
        range: applied.replacementRange,
        text: state.original,
      }]);
    }
    clearInlinePreview();
    setInline(null);
  }, [clearInlinePreview]);

  // Cancel before any proposal was applied.
  const cancelInline = useCallback(() => {
    clearInlinePreview();
    setInline(null);
  }, [clearInlinePreview]);

  // Drop any open inline-edit preview when the file changes (its decorations
  // belong to the previous model).
  useEffect(() => {
    clearInlinePreview();
    setInline(null);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [tab.path]);

  // While the inline diff is applied, Enter accepts and Esc rejects even though
  // keyboard focus is back in the editor.
  useEffect(() => {
    if (!inline?.applied) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Enter") {
        e.preventDefault();
        e.stopPropagation();
        acceptInline();
      } else if (e.key === "Escape") {
        e.preventDefault();
        e.stopPropagation();
        rejectInline();
      }
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, [inline?.applied, acceptInline, rejectInline]);

  // Track the content currently in the editor so we can distinguish:
  //   * Monaco's `onChange` firing during initial `value` hydration / tab
  //     switches (same content → must NOT mark dirty)
  //   * A genuine user keystroke (different content → mark dirty)
  //
  // Without this, opening the 2nd/3rd file triggered a spurious dirty dot
  // because Monaco re-emits onChange with the same content after the parent
  // re-renders the <Editor> with a new `value` prop.
  const lastContentRef = useRef<string>(tab.content);

  // Update lastContentRef synchronously when the tab changes, BEFORE
  // Monaco's onChange fires during the render pass. The useEffect below
  // also sets it (for safety), but that runs AFTER render — too late,
  // because @monaco-editor/react's internal model update + onChange
  // callback happen during the React commit phase.
  const lastPathRef = useRef<string>(tab.path);
  if (tab.path !== lastPathRef.current) {
    lastContentRef.current = tab.content;
    lastPathRef.current = tab.path;
  } else if (!tab.isDirty && tab.content !== lastContentRef.current) {
    // External disk sync — update tracked content before Monaco onChange fires.
    lastContentRef.current = tab.content;
  }

  // Stable ref for the latest onSave callback so Monaco's Ctrl+S command
  // does not need to be re-registered every render.
  const onSaveRef = useRef(onSave);
  onSaveRef.current = onSave;

  // Stable ref for the latest onChange callback so the Monaco command
  // closure always sees the current callback without being recreated.
  const onChangeRef = useRef(onChange);
  onChangeRef.current = onChange;

  const handleMount: OnMount = useCallback(
    (editor, monaco) => {
      editorRef.current = editor;
      monacoRef.current = monaco;
      setMonacoReady(true);
      const model = editor.getModel?.();
      if (model) extensionService.setActiveEditorModel(model);
      editor.onDidFocusEditorWidget?.(() => {
        const m = editor.getModel?.();
        if (m) extensionService.setActiveEditorModel(m);
      });
      // Add Ctrl+S / Cmd+S save shortcut — delegates to the parent's onSave
      // so the actual disk write (ideApi.writeFile) runs from the IDE layer
      // where tab state + project dir live.
      editor.addCommand(
        // eslint-disable-next-line no-bitwise
        2048 | 49, // KeyMod.CtrlCmd | KeyCode.KeyS
        () => {
          onSaveRef.current?.();
        },
      );

      // Cmd-K / Ctrl-K — open the inline edit widget for the selection.
      editor.addCommand(
        // eslint-disable-next-line no-bitwise
        2048 | 41, // KeyMod.CtrlCmd | KeyCode.KeyK
        () => {
          openInlineRef.current();
        },
      );

      // Ctrl/Cmd + = (zoom in), Ctrl/Cmd + - (zoom out), Ctrl/Cmd + 0 (reset editor font size)
      editor.addCommand(
        // eslint-disable-next-line no-bitwise
        2048 | 86, // KeyMod.CtrlCmd | KeyCode.Equal
        () => {
          stepEditorBaseFontSize(1);
        },
      );
      editor.addCommand(
        // eslint-disable-next-line no-bitwise
        2048 | 88, // KeyMod.CtrlCmd | KeyCode.Minus
        () => {
          stepEditorBaseFontSize(-1);
        },
      );
      editor.addCommand(
        // eslint-disable-next-line no-bitwise
        2048 | 21, // KeyMod.CtrlCmd | KeyCode.Digit0
        () => {
          setEditorBaseFontSize(DEFAULT_EDITOR_FONT_SIZE);
        },
      );
      editor.updateOptions?.({
        fontSize: getEffectiveEditorFontSize(),
        mouseWheelZoom: true,
      });

      // Restore a previously imported .vsix theme (persisted by ExtensionsPanel)
      // so it applies on startup without opening the Extensions panel.
      try {
        const raw = localStorage.getItem(ACTIVE_EDITOR_THEME_KEY);
        if (raw) {
          const saved = JSON.parse(raw) as { id: string; data: unknown };
          // eslint-disable-next-line @typescript-eslint/no-explicit-any
          monaco.editor.defineTheme(saved.id, saved.data as any);
          monaco.editor.setTheme(saved.id);
          themeStore.set(saved.id);
        } else {
          syncEditorThemeWithAppearance();
        }
      } catch {
        // ignore corrupt persisted theme
      }

      // If this editor was opened to navigate to a specific position
      // (e.g. a search result), apply it now that the editor exists.
      if (revealRef.current) {
        requestAnimationFrame(() => applyReveal());
      }

      // ── Persisted .vsix snippets (M6) ──────────────────────────────
      // Re-register snippet completion providers from imported extensions so
      // they work on startup without opening the Extensions panel.
      if (!persistedSnippetsRegistered) {
        persistedSnippetsRegistered = true;
        try {
          registerPersistedSnippets(monaco);
        } catch {
          // non-fatal
        }
      }

      // ── Extension languages + TextMate grammars ────────────────────
      // Hydrate declarative extension contributions (languages, grammars,
      // icon themes, custom editors) on first editor mount and re-apply
      // whenever extensions are installed/toggled.
      if (!extensionLanguagesWired) {
        extensionLanguagesWired = true;
        const applyExtLangs = () => {
          void languageRegistry
            .applyToMonaco(monaco)
            .then(() => applyTextMateToMonaco(monaco))
            .catch(() => {
              /* non-fatal */
            });
        };
        languageRegistry.subscribe(applyExtLangs);
        void extensionService.hydrateDeclarativeExtensions().then(applyExtLangs);
      }

      // ── AI Tab completion (ghost text) ─────────────────────────────
      // Register a single global provider (keyed by a flag) so multiple tab
      // mounts don't stack providers. Monaco cancels the previous request's
      // token on each keystroke, which naturally debounces.
      if (!inlineCompletionRegistered) {
        inlineCompletionRegistered = true;
        monaco.languages.registerInlineCompletionsProvider(
          { pattern: "**" },
          {
            // eslint-disable-next-line @typescript-eslint/no-explicit-any
            provideInlineCompletions: async (model: any, position: any, _ctx: any, token: any) => {
              if (!tabCompleteEnabled()) return { items: [] };
              const offset = model.getOffsetAt(position);
              const full: string = model.getValue();
              const prefix = full.slice(0, offset);
              const suffix = full.slice(offset);
              // Skip trivial / whitespace-only contexts to cut noise + cost.
              if (prefix.trim().length < 3) return { items: [] };
              // Debounce: wait, then bail if the user kept typing.
              await new Promise((r) => setTimeout(r, 350));
              if (token?.isCancellationRequested) return { items: [] };
              try {
                const documentId = model.uri?.toString?.() ?? model.id ?? "unknown";
                const previousRequest = activeCompletionByDocument.get(documentId);
                if (previousRequest) void cancelAiInlineCompletion(previousRequest);
                const requestId = crypto.randomUUID();
                activeCompletionByDocument.set(documentId, requestId);
                const cancelListener = token?.onCancellationRequested?.(() => {
                  void cancelAiInlineCompletion(requestId);
                });
                const text = await aiInlineCompletion({
                  requestId,
                  prefix,
                  suffix,
                  language: model.getLanguageId?.() ?? null,
                  modelId: completionModelId(),
                });
                cancelListener?.dispose?.();
                if (activeCompletionByDocument.get(documentId) === requestId) {
                  activeCompletionByDocument.delete(documentId);
                }
                if (token?.isCancellationRequested || !text) return { items: [] };
                return {
                  items: [
                    {
                      insertText: text,
                      range: {
                        startLineNumber: position.lineNumber,
                        startColumn: position.column,
                        endLineNumber: position.lineNumber,
                        endColumn: position.column,
                      },
                    },
                  ],
                };
              } catch {
                return { items: [] };
              }
            },
            freeInlineCompletions: () => {},
          },
        );
      }

      // ── Debug breakpoints (DAP) — gutter toggling + rendering ───────
      const fullPath = projectDir ? `${projectDir}/${tab.path}` : tab.path;
      bpDisposeRef.current?.dispose?.();
      if (!tab.isReadOnly) {
        try {
          bpDisposeRef.current = attachBreakpointGutter(editor, monaco, fullPath);
        } catch {
          // non-fatal
        }
      }
    },
    [tab.path, tab.isReadOnly, projectDir, applyReveal],
  );

  // ── LSP: shared session + per-document lifecycle ────────────────────
  // Re-binds providers and the open-document registration whenever the visible
  // file (or project/language) changes. The connection itself is shared per
  // project+language via lspSession, so switching tabs no longer kills LSP.
  const tabContentRef = useRef(tab.content);
  tabContentRef.current = tab.content;

  useEffect(() => {
    if (!monacoReady || !projectDir) return;
    const monaco = monacoRef.current;
    const lang = languageForFile(tab.path);
    if (!monaco || !lang) {
      setLspHealth("idle");
      return;
    }

    const fullPath = `${projectDir}/${tab.path}`;
    const docLangId = monacoLanguageForFile(tab.path) || tab.language || lang;
    const generation = ++lspGenerationRef.current;
    let disposed = false;
    let registration: LspProvidersRegistration | null = null;
    let release: (() => void) | null = null;
    let client: import("../../services/tauri/lsp").LspClient | null = null;
    let unsubscribeHealth: (() => void) | null = null;
    setLspHealth("connecting");

    acquireLspSession(projectDir, lang)
      .then((handle) => {
        if (disposed || generation !== lspGenerationRef.current) {
          handle.release();
          return;
        }
        client = handle.client;
        unsubscribeHealth = client.subscribeHealth((health) => {
          if (!disposed && generation === lspGenerationRef.current) setLspHealth(health);
        });
        release = handle.release;
        lspClientRef.current = handle.client;
        registration = registerLspProviders(monaco, handle.client, fullPath);
        lspRef.current = registration;
        handle.client.openDocument(fullPath, docLangId, tabContentRef.current);
        // Pull diagnostics where supported; push diagnostics arrive anyway.
        void handle.client.requestDiagnostics(fullPath);
      })
      .catch((e) => {
        if (!disposed && generation === lspGenerationRef.current) {
          const msg = String(e ?? "");
          const notInstalled =
            msg.includes("No available LSP server") ||
            msg.includes("unsupported language") ||
            msg.includes("not installed") ||
            msg.includes("LSP executable unavailable");
          setLspHealth(notInstalled ? "idle" : "unavailable");
        }
        // LSP server may not be installed — degrade silently.
        console.debug("[LSP] unavailable for", lang, ":", e);
      });

    return () => {
      disposed = true;
      unsubscribeHealth?.();
      registration?.dispose();
      lspRef.current = null;
      if (client) client.closeDocument(fullPath);
      if (release) {
        release();
        lspClientRef.current = null;
      }
    };
  }, [monacoReady, projectDir, tab.path, tab.language]);

  useEffect(() => {
    const editor = editorRef.current as { setValue?: (v: string) => void } | null;
    if (!editor?.setValue) return;
    if (tab.path !== lastPathRef.current) {
      editor.setValue(tab.content);
      lastContentRef.current = tab.content;
      lastPathRef.current = tab.path;
    } else if (!tab.isDirty && tab.content !== lastContentRef.current) {
      editor.setValue(tab.content);
      lastContentRef.current = tab.content;
    }
  }, [tab.path, tab.content, tab.isDirty]);

  // Breakpoint gutter + pending didChange timer are torn down per tab;
  // the LSP session lifecycle is handled by the effect above.
  useEffect(() => {
    return () => {
      if (didChangeTimerRef.current) clearTimeout(didChangeTimerRef.current);
      bpDisposeRef.current?.dispose?.();
      bpDisposeRef.current = null;
    };
  }, [tab.path]);

  const editorLanguage =
    monacoLanguageForFile(tab.path) || tab.language || "plaintext";
  const source = typeof tab.content === "string" ? tab.content : "";
  const isLargeDocument = source.length > 200_000;

  // Give Monaco a real file:// model URI so LSP providers (which match on the
  // same URI) and diagnostics line up instead of defaulting to inmemory://.
  let editorModelPath: string | undefined;
  if (projectDir) {
    try {
      editorModelPath = fileUriString(`${projectDir}/${tab.path}`);
    } catch (e) {
      console.error("[AgentZ] editor uri failed", tab.path, e);
    }
  }

  if (tab.isDiff && tab.originalContent !== undefined) {
    return (
      <div className="agentz-editor-wrap">
        <DiffEditor
          height="100%"
          theme={editorTheme}
          language={editorLanguage}
          original={tab.originalContent}
          modified={source}
          onMount={(diffEditor) => {
            diffEditorRef.current = diffEditor;
            diffEditor.updateOptions?.({ fontSize: getEffectiveEditorFontSize() });
          }}
          options={{
            readOnly: true,
            renderSideBySide: true,
            minimap: { enabled: false },
            fontSize: editorFontSize,
            fontFamily: 'Consolas, "Courier New", monospace',
            scrollBeyondLastLine: false,
          }}
        />
      </div>
    );
  }

  return (
    <div className="agentz-editor-wrap">
      {conflict && (
        <div className="ide-conflict-banner" role="alert" data-testid="editor-conflict-banner">
          <span className="ide-conflict-banner-msg">
            {t("ide.conflictBanner.message", { name: conflict.fileName })}
          </span>
          <div className="ide-conflict-banner-actions">
            <button
              type="button"
              className="ide-conflict-btn"
              onClick={conflict.onViewDiff}
              data-testid="conflict-view-diff"
            >
              {t("ide.conflictBanner.viewDiff")}
            </button>
            <button
              type="button"
              className="ide-conflict-btn ide-conflict-btn-accept"
              onClick={conflict.onAcceptDisk}
              data-testid="conflict-accept-disk"
            >
              {t("ide.conflictBanner.acceptDisk")}
            </button>
            <button
              type="button"
              className="ide-conflict-btn ide-conflict-btn-keep"
              onClick={conflict.onKeepMine}
              data-testid="conflict-keep-mine"
            >
              {t("ide.conflictBanner.keepMine")}
            </button>
          </div>
        </div>
      )}
      {lspHealth !== "idle" && lspHealth !== "ready" && (
        <span className="agentz-lsp-health" role="status">
          {lspHealth === "recovering" ? t("ide.lspRecovering") : lspHealth === "connecting" ? t("ide.lspConnecting") : t("ide.lspUnavailable")}
        </span>
      )}
      <Editor
        height="100%"
        theme={editorTheme}
        language={editorLanguage}
        path={editorModelPath}
        keepCurrentModel
        // Keep edits in Monaco's persistent file-backed model. A controlled
        // value makes the wrapper revisit the buffer after every keystroke and
        // is a frequent source of scroll/cursor jitter in large files.
        defaultValue={source}
        loading={<div className="ide-file-loading"><div className="ide-file-loading-spinner" /></div>}
        onChange={(v) => {
          const next = v || "";
          // Only propagate to parent (which sets isDirty=true) when the
          // new content actually differs from what we last pushed in.
          // Monaco fires onChange with the same content during initial
          // hydration and after setValue() — those must be ignored or
          // switching tabs would show a spurious dirty dot.
          if (next !== lastContentRef.current) {
            lastContentRef.current = next;
            onChangeRef.current(next);
            const client = lspClientRef.current;
            const dir = projectDir;
            if (client && dir) {
              const fullPath = `${dir}/${tab.path}`;
              if (didChangeTimerRef.current) clearTimeout(didChangeTimerRef.current);
              didChangeTimerRef.current = setTimeout(() => {
                didChangeTimerRef.current = null;
                client.sendDidChange(fullPath, next);
              }, 300);
            }
          }
        }}
        onMount={handleMount}
        options={{
          readOnly: tab.isReadOnly,
          minimap: { enabled: !isLargeDocument },
          glyphMargin: true,
          fontSize: editorFontSize,
          mouseWheelZoom: true,
          fontFamily: 'Consolas, "Courier New", monospace',
          scrollBeyondLastLine: false,
          wordWrap: isLargeDocument ? "off" : "on",
          lineNumbers: "on",
          renderWhitespace: "selection",
          bracketPairColorization: { enabled: true },
          folding: true,
          automaticLayout: true,
          tabSize: 2,
          inlineSuggest: { enabled: true },
          largeFileOptimizations: true,
          stopRenderingLineAfter: isLargeDocument ? 10_000 : -1,
        }}
      />

      {inline && (
        <div className="agentz-inline-edit">
          {inline.applied ? (
            <div className="agentz-inline-edit-bar">
              <span className="agentz-inline-edit-hint">{t("ide.inlineEditReview")}</span>
              <button className="agentz-inline-accept" onClick={acceptInline}>
                {t("ide.inlineEditAccept")} ⏎
              </button>
              <button className="agentz-inline-edit-cancel" onClick={rejectInline}>
                {t("ide.inlineEditReject")} ⎋
              </button>
            </div>
          ) : (
            <div className="agentz-inline-edit-bar">
              <input
                autoFocus
                className="agentz-inline-edit-input"
                placeholder={t("ide.inlineEditPlaceholder")}
                value={inline.instruction}
                onChange={(e) =>
                  setInline((cur) => (cur ? { ...cur, instruction: e.target.value } : cur))
                }
                onKeyDown={(e) => {
                  if (e.key === "Enter") {
                    e.preventDefault();
                    void runInline();
                  } else if (e.key === "Escape") {
                    e.preventDefault();
                    cancelInline();
                  }
                }}
              />
              <button
                onClick={() => void runInline()}
                disabled={inline.busy || !inline.instruction.trim()}
              >
                {inline.busy ? "…" : "Generate"}
              </button>
              <button className="agentz-inline-edit-cancel" onClick={cancelInline}>
                Cancel
              </button>
            </div>
          )}
          {inline.error && <div className="agentz-inline-edit-error">{inline.error}</div>}
        </div>
      )}
    </div>
  );
}
