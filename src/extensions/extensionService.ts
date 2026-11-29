// Orchestrates the renderer side of the extension ecosystem: launches the host
// sidecar, wires the RPC protocol + MainThread actors, syncs Monaco documents
// into the host, and initializes the extension registry.

import * as monaco from "monaco-editor";
import { invoke } from "@tauri-apps/api/core";

import { RPCProtocol } from "./common/rpcProtocol";
import { ExtHostContext, type InitDataDto } from "./common/protocol";
import type { ExtensionDescriptionDto, ModelChangedEventDto } from "./common/dto";
import { TauriExtHostTransport } from "./transport";
import { registerMainThreads, type MainThreadContext, type MainThreadHandles } from "./mainThreads";
import * as conv from "./typeConverters";
import { extensionUiStore } from "./extensionUiStore";
import { compatStore } from "./compatStore";
import { languageRegistry } from "./languageRegistry";
import { customEditorRegistry } from "./customEditorRegistry";
import { composerDbg } from "../utils/composerDebug";
import { parseRemoteDir, targetForAuthority, type RemoteTarget } from "./remoteTargets";
import type { InstalledExtension } from "../services/tauri/vsix";

interface InstalledExtensionRaw {
  id: string;
  name: string;
  publisher: string;
  version: string;
  display_name: string;
  description: string;
  main: string | null;
  extension_path: string;
  activation_events: string[];
  contributes: unknown;
  enabled: boolean;
}

export type { RemoteTarget };

function sameTarget(a: RemoteTarget, b: RemoteTarget): boolean {
  return JSON.stringify(a) === JSON.stringify(b);
}

const CONFIG_KEY = "agentz.ext.config";

function loadConfig(): Record<string, unknown> {
  try {
    const raw = localStorage.getItem(CONFIG_KEY);
    return raw ? (JSON.parse(raw) as Record<string, unknown>) : {};
  } catch {
    return {};
  }
}

function saveConfig(config: Record<string, unknown>): void {
  try {
    localStorage.setItem(CONFIG_KEY, JSON.stringify(config));
  } catch {
    /* ignore */
  }
}

export class ExtensionService {
  private rpc: RPCProtocol | undefined;
  private transport: TauriExtHostTransport | undefined;
  private handles: MainThreadHandles | undefined;
  private disposables: monaco.IDisposable[] = [];
  private started = false;
  /** Serializes start/stop so React effect cleanups cannot race startup. */
  private opChain: Promise<void> = Promise.resolve();
  /** Only the focused editor model is synced to the extension host (RPC reduction). */
  private activeModelKey: string | null = null;
  private remote: RemoteTarget = { kind: "local" };
  private reconnectAttempts = 0;
  private declarativeHydrated = false;
  projectDir = "";

  /**
   * Load declarative extension contributions (languages, grammars, icon themes,
   * custom editors) into renderer registries without requiring the Node
   * extension host process to be running.
   */
  async hydrateDeclarativeExtensions(force = false): Promise<void> {
    if (this.declarativeHydrated && !force) return;
    this.declarativeHydrated = true;
    try {
      const installed = await invoke<InstalledExtension[]>("vsix_list").catch(
        () => [] as InstalledExtension[],
      );
      languageRegistry.ingest(installed);
      customEditorRegistry.ingest(installed);
      await languageRegistry.restorePersistedIconTheme();
    } catch {
      /* ignore */
    }
  }

  setActiveEditorModel(model: monaco.editor.ITextModel | null): void {
    this.activeModelKey = model?.uri.toString() ?? null;
    if (model && this.rpc) {
      this.ensureModelSynced(model);
    }
  }

  private shouldSyncModel(model: monaco.editor.ITextModel): boolean {
    if (model.uri.scheme === "inmemory") return false;
    if (!this.activeModelKey) return true;
    return model.uri.toString() === this.activeModelKey;
  }

  get isRunning(): boolean {
    return this.started;
  }

  private runExclusive<T>(fn: () => Promise<T>): Promise<T> {
    const next = this.opChain.then(fn, fn);
    this.opChain = next.then(
      () => undefined,
      () => undefined,
    );
    return next;
  }

  /** Boot the extension host for a project and activate startup extensions. */
  /**
   * `projectDir` may be a local path or an `agentz-remote://` project URI; the
   * latter connects to the remembered target and runs the host there.
   */
  async start(projectDir: string, opts?: { force?: boolean; remote?: RemoteTarget }): Promise<void> {
    const parsedRemote = parseRemoteDir(projectDir);
    let remote: RemoteTarget = opts?.remote ?? { kind: "local" };
    const hostDir = parsedRemote ? parsedRemote.path : projectDir;
    if (parsedRemote && !opts?.remote) {
      const target = targetForAuthority(parsedRemote.authority);
      if (!target) throw new Error(`unknown remote ${parsedRemote.authority}`);
      remote = target;
    }
    return this.runExclusive(async () => {
      // Skip redundant restart — a stop+wireDocumentSync during an active chat
      // turn was freezing the renderer (black screen).
      if (
        !opts?.force &&
        this.started &&
        this.projectDir === projectDir &&
        sameTarget(this.remote, remote) &&
        this.rpc
      ) {
        composerDbg("extensionService.start skipped (already running)", { projectDir });
        return;
      }
      composerDbg("extensionService.start", {
        projectDir,
        alreadyStarted: this.started,
        currentDir: this.projectDir,
      });
      // Keep the latest project dir visible to UI actions (manual restart, etc.)
      // even while a prior stop is still draining on the op chain.
      this.projectDir = projectDir;
      await this.stopInternal();

    const [extensionsDir, installed] = await Promise.all([
      invoke<string>("vsix_extensions_dir").catch(() => ""),
      invoke<InstalledExtensionRaw[]>("vsix_list").catch(() => [] as InstalledExtensionRaw[]),
    ]);

    // Always ingest declarative contributions (languages, grammars, icon themes,
    // custom editors) on startup, even if all installed extensions are declarative-only.
    this.declarativeHydrated = true;
    languageRegistry.ingest(installed as unknown as InstalledExtension[]);
    customEditorRegistry.ingest(installed as unknown as InstalledExtension[]);
    void languageRegistry.restorePersistedIconTheme();

    let extensions: ExtensionDescriptionDto[] = installed
      .filter((e) => e.enabled)
      .map((e) => ({
        id: e.id,
        name: e.name,
        publisher: e.publisher,
        version: e.version,
        displayName: e.display_name,
        main: e.main ?? undefined,
        extensionPath: e.extension_path,
        activationEvents: e.activation_events,
        // Host reads package.json from extensionPath; omit huge contributes blobs.
      }));

    if (extensions.length === 0 && remote.kind === "local") {
      extensionUiStore.setRunning(false);
      extensionUiStore.setHostError("no_enabled_extensions");
      return;
    }

    this.transport = new TauriExtHostTransport((line) => extensionUiStore.appendHostLog(line));
    await this.transport.connect();

    // Register the ready waiter *before* spawning — the host can log "ready"
    // within milliseconds and we must not miss that line.
    // Remote deploys (upload + optional Node runtime) can take a while.
    const readyWait = this.transport.waitForReady(remote.kind === "local" ? 30_000 : 180_000);
    const status = await invoke<{ authority: string | null }>("ext_host_start", { projectDir: hostDir, remote });
    await readyWait;
    // Process is up — reflect that immediately so manual start / status bar
    // don't look like a no-op while $initialize is still in flight.
    extensionUiStore.setRunning(true);
    this.remote = remote;
    const authority = remote.kind === "local" ? null : status.authority;
    conv.setRemoteAuthority(authority);

    if (authority) {
      const synced = await invoke<{ paths: Record<string, string>; skipped: { id: string; reason: string }[] }>(
        "remote_sync_extensions",
        {
          extensions: extensions.map((e) => ({ id: e.id, version: e.version, extension_path: e.extensionPath })),
        },
      );
      for (const skip of synced.skipped) {
        extensionUiStore.appendHostLog(`extension ${skip.id} is not runnable on this remote: ${skip.reason}`);
      }
      extensions = extensions
        .filter((e) => synced.paths[e.id])
        .map((e) => ({ ...e, extensionPath: synced.paths[e.id] }));
    }

    this.rpc = new RPCProtocol(this.transport);
    this.reconnectAttempts = 0;
    this.transport.onConnectionLost((reason) => {
      this.rpc?.failAllPending(reason);
      extensionUiStore.setRunning(false);
      extensionUiStore.setHostError(reason);
      this.scheduleReconnect(projectDir, remote);
    });
    compatStore.reset();
    this.rpc.onMissingApi((nid, method) => compatStore.recordMissing(nid, method));

    const config = loadConfig();
    const ctx: MainThreadContext = { rpc: this.rpc, projectDir, config, saveConfig };

    const workspaceUri = authority
      ? monaco.Uri.from({ scheme: conv.REMOTE_SCHEME, authority, path: hostDir })
      : monaco.Uri.file(projectDir);
    const initData: InitDataDto = {
      workspaceFolders: [conv.uriToDto(workspaceUri)],
      configuration: config,
      extensions,
      extensionsDir,
    };
    this.handles = registerMainThreads(ctx, initData);

    const extHost = this.rpc.getProxy(ExtHostContext.ExtHostExtensionService);
    try {
      const report = await extHost.$initialize(initData);
      compatStore.setReport(report);
      extensionUiStore.setHostError(null);
    } catch (e) {
      extensionUiStore.setHostError(String(e));
      throw e;
    }

    // Sync open editors only after the handshake — flooding RPC before
    // $initialize was causing 45s timeouts when many models were open.
    this.wireDocumentSync();

    this.started = true;
    });
  }

  /** Remote hosts drop on network blips; retry with backoff (local crashes don't loop). */
  private scheduleReconnect(projectDir: string, remote: RemoteTarget): void {
    if (remote.kind === "local" || this.reconnectAttempts >= 5) return;
    const attempt = ++this.reconnectAttempts;
    const delay = Math.min(30_000, 1000 * 2 ** attempt);
    extensionUiStore.appendHostLog(`[remote] connection lost, reconnecting in ${delay / 1000}s (attempt ${attempt}/5)`);
    window.setTimeout(() => {
      if (this.projectDir !== projectDir || !sameTarget(this.remote, remote)) return;
      const attempts = this.reconnectAttempts;
      void this.start(projectDir, { force: true, remote })
        .then(() => (this.reconnectAttempts = 0))
        .catch((e) => {
          this.reconnectAttempts = attempts;
          extensionUiStore.setHostError(String(e));
          this.scheduleReconnect(projectDir, remote);
        });
    }, delay);
  }

  get remoteTarget(): RemoteTarget {
    return this.remote;
  }

  private modelSyncs = new Map<
    string,
    {
      changeSub: monaco.IDisposable;
      flushTimer: ReturnType<typeof setTimeout> | undefined;
      pendingChanges: ModelChangedEventDto["changes"];
    }
  >();

  private ensureModelSynced(model: monaco.editor.ITextModel): void {
    if (!this.rpc || !this.shouldSyncModel(model)) return;
    const key = model.uri.toString();
    if (this.modelSyncs.has(key)) return;

    const extHostDocs = this.rpc.getProxy(ExtHostContext.ExtHostDocuments);
    const MAX_SYNC_LINES = 2000;
    const MAX_SYNC_CHARS = 512_000;
    const rpc = this.rpc;
    window.setTimeout(() => {
      if (this.rpc !== rpc) return;
      const lines = model.getLinesContent();
      let syncLines = lines;
      const totalChars = lines.reduce((n, l) => n + l.length, 0);
      if (lines.length > MAX_SYNC_LINES || totalChars > MAX_SYNC_CHARS) {
        syncLines = lines.slice(0, MAX_SYNC_LINES);
      }
      void extHostDocs.$acceptModelOpened({
        uri: conv.uriToDto(model.uri),
        languageId: model.getLanguageId(),
        versionId: model.getVersionId(),
        lines: syncLines,
        eol: model.getEOL(),
      });
    }, 0);

    const changeSub = model.onDidChangeContent((e) => {
      if (!this.shouldSyncModel(model)) return;
      const state = this.modelSyncs.get(key);
      if (!state) return;
      for (const c of e.changes) {
        state.pendingChanges.push({
          range: conv.fromMonacoRange(c.range),
          text: c.text,
        });
      }
      this.scheduleModelFlush(model);
    });
    this.modelSyncs.set(key, { changeSub, flushTimer: undefined, pendingChanges: [] });
  }

  private scheduleModelFlush(model: monaco.editor.ITextModel): void {
    const key = model.uri.toString();
    const state = this.modelSyncs.get(key);
    if (!state || !this.rpc) return;
    if (state.flushTimer) return;
    const CHANGE_DEBOUNCE_MS = 50;
    state.flushTimer = setTimeout(() => this.flushModelChanges(model), CHANGE_DEBOUNCE_MS);
  }

  private flushModelChanges(model: monaco.editor.ITextModel): void {
    if (!this.rpc) return;
    const extHostDocs = this.rpc.getProxy(ExtHostContext.ExtHostDocuments);
    const key = model.uri.toString();
    const state = this.modelSyncs.get(key);
    if (!state || state.pendingChanges.length === 0) return;
    const changes = state.pendingChanges;
    state.pendingChanges = [];
    state.flushTimer = undefined;
    const event: ModelChangedEventDto = {
      uri: conv.uriToDto(model.uri),
      versionId: model.getVersionId(),
      eol: model.getEOL(),
      changes,
    };
    void extHostDocs.$acceptModelChanged(event);
  }

  private closeModelSync(model: monaco.editor.ITextModel): void {
    const key = model.uri.toString();
    const state = this.modelSyncs.get(key);
    if (!state) return;
    if (state.flushTimer) clearTimeout(state.flushTimer);
    state.changeSub.dispose();
    this.modelSyncs.delete(key);
  }

  /** Push currently-open Monaco models to the host and keep them in sync. */
  private wireDocumentSync(): void {
    const extHostDocs = this.rpc!.getProxy(ExtHostContext.ExtHostDocuments);
    const extHost = this.rpc!.getProxy(ExtHostContext.ExtHostExtensionService);

    const openModel = (model: monaco.editor.ITextModel) => {
      this.ensureModelSynced(model);
      const langId = model.getLanguageId();
      if (langId && langId !== "plaintext") {
        void extHost.$activateByEvent(`onLanguage:${langId}`);
      }
    };

    for (const model of monaco.editor.getModels()) openModel(model);
    this.disposables.push(monaco.editor.onDidCreateModel(openModel));
    this.disposables.push(
      monaco.editor.onDidChangeModelLanguage((e) => {
        const langId = e.model.getLanguageId();
        if (langId && langId !== "plaintext") {
          void extHost.$activateByEvent(`onLanguage:${langId}`);
        }
      }),
    );
    this.disposables.push(
      monaco.editor.onWillDisposeModel((model) => {
        this.flushModelChanges(model);
        this.closeModelSync(model);
        void extHostDocs.$acceptModelClosed(conv.uriToDto(model.uri));
      }),
    );
    this.disposables.push({
      dispose: () => {
        for (const state of this.modelSyncs.values()) {
          if (state.flushTimer) clearTimeout(state.flushTimer);
          state.changeSub.dispose();
        }
        this.modelSyncs.clear();
        this.activeModelKey = null;
      },
    });
  }

  /** Execute a command id (UI: tree items, status bar, menus, palette). */
  async executeCommand(id: string, ...args: unknown[]): Promise<unknown> {
    if (!this.handles) throw new Error("extension host not started");
    return this.handles.commands.execute(id, args);
  }

  /**
   * Ask the extension host to resolve a custom editor for `viewType` + file path.
   * Activates `onCustomEditor:viewType` first. Returns the webview handle or null.
   */
  async resolveCustomEditor(viewType: string, filePath: string, title?: string): Promise<string | null> {
    if (!this.rpc) return null;
    await this.activateByEvent(`onCustomEditor:${viewType}`).catch(() => undefined);
    const webviews = this.rpc.getProxy(ExtHostContext.ExtHostWebviews);
    const uri = monaco.Uri.file(filePath);
    return webviews.$resolveCustomEditor(viewType, conv.uriToDto(uri), title ?? filePath);
  }

  listCommands(): string[] {
    return this.handles?.commands.list() ?? [];
  }

  /** Return all manifest-contributed and runtime-registered commands with human-readable titles. */
  listContributedCommands(): { command: string; title: string; category?: string }[] {
    const out = new Map<string, { command: string; title: string; category?: string }>();
    const extensions = this.handles?.initData.extensions ?? [];
    for (const ext of extensions) {
      const contrib = ext.contributes as Record<string, unknown> | undefined;
      const cmds = contrib?.commands;
      if (!Array.isArray(cmds)) continue;
      for (const raw of cmds) {
        if (!raw || typeof raw !== "object") continue;
        const c = raw as { command?: unknown; title?: unknown; category?: unknown };
        if (typeof c.command !== "string" || !c.command) continue;
        const title =
          typeof c.title === "string" && c.title
            ? c.title
            : c.command;
        const category =
          typeof c.category === "string" && c.category
            ? c.category
            : ext.displayName || ext.name;
        out.set(c.command, { command: c.command, title, category });
      }
    }
    for (const id of this.listCommands()) {
      if (!out.has(id) && !id.startsWith("_")) {
        out.set(id, { command: id, title: id });
      }
    }
    return [...out.values()];
  }

  /** Return extension-contributed `editor/title` and `editor/title/run` actions matching the active file. */
  listEditorTitleActions(activeFilePath?: string | null): { command: string; title: string }[] {
    const extensions = this.handles?.initData.extensions ?? [];
    if (extensions.length === 0) return [];
    const cmdTitles = new Map<string, string>();
    for (const item of this.listContributedCommands()) {
      cmdTitles.set(item.command, item.title);
    }
    const fileName = activeFilePath
      ? activeFilePath.replace(/\\/g, "/").split("/").pop() ?? ""
      : "";
    const extName = fileName.includes(".") ? `.${fileName.split(".").pop()?.toLowerCase()}` : "";
    const extLangMap: Record<string, string> = {
      ".py": "python",
      ".pyw": "python",
      ".pyi": "python",
      ".rs": "rust",
      ".ts": "typescript",
      ".tsx": "typescriptreact",
      ".js": "javascript",
      ".jsx": "javascriptreact",
      ".mjs": "javascript",
      ".cjs": "javascript",
      ".json": "json",
      ".md": "markdown",
      ".toml": "toml",
      ".yaml": "yaml",
      ".yml": "yaml",
      ".go": "go",
      ".java": "java",
      ".c": "c",
      ".cpp": "cpp",
      ".h": "c",
      ".hpp": "cpp",
      ".sh": "shellscript",
    };
    const langId = extLangMap[extName] ?? "";

    const matchesWhen = (when?: string): boolean => {
      if (!when || !when.trim()) return true;
      const clauses = when.split(/&&/).map((s) => s.trim());
      for (const clause of clauses) {
        if (!clause) continue;
        if (clause === "!isInDiffEditor" || clause === "!virtualWorkspace" || clause === "shellExecutionSupported") {
          continue;
        }
        if (clause === "isInDiffEditor" || clause === "virtualWorkspace") {
          return false;
        }
        const eqMatch = clause.match(/^resourceFilename\s*==\s*(.+)$/);
        if (eqMatch) {
          if (fileName !== eqMatch[1].trim().replace(/^['"]|['"]$/g, "")) return false;
          continue;
        }
        const extMatch = clause.match(/^resourceExtname\s*==\s*(.+)$/);
        if (extMatch) {
          if (extName !== extMatch[1].trim().replace(/^['"]|['"]$/g, "").toLowerCase()) return false;
          continue;
        }
        const langMatch = clause.match(/^(?:resourceLangId|editorLangId)\s*==\s*(.+)$/);
        if (langMatch) {
          const expectedLang = langMatch[1].trim().replace(/^['"]|['"]$/g, "");
          if (langId !== expectedLang) return false;
          continue;
        }
        if (clause.startsWith("!")) {
          const ctxVal = this.handles?.commands.getContextKey(clause.slice(1).trim());
          if (ctxVal === true) return false;
          continue;
        }
        const ctxVal = this.handles?.commands.getContextKey(clause);
        if (ctxVal === false) return false;
      }
      return true;
    };

    const actions = new Map<string, { command: string; title: string }>();
    for (const ext of extensions) {
      const contrib = ext.contributes as Record<string, unknown> | undefined;
      const menus = contrib?.menus as Record<string, unknown> | undefined;
      if (!menus || typeof menus !== "object") continue;
      for (const menuKey of ["editor/title", "editor/title/run"]) {
        const entries = menus[menuKey];
        if (!Array.isArray(entries)) continue;
        for (const raw of entries) {
          if (!raw || typeof raw !== "object") continue;
          const entry = raw as { command?: unknown; when?: unknown };
          if (typeof entry.command !== "string" || !entry.command) continue;
          if (!matchesWhen(typeof entry.when === "string" ? entry.when : undefined)) continue;
          const title = cmdTitles.get(entry.command) ?? entry.command;
          actions.set(entry.command, { command: entry.command, title });
        }
      }
    }
    return [...actions.values()];
  }

  /** Fire an activation event (e.g. onLanguage:python, onCommand:foo). */
  async activateByEvent(event: string): Promise<void> {
    if (!this.rpc) return;
    const extHost = this.rpc.getProxy(ExtHostContext.ExtHostExtensionService);
    await extHost.$activateByEvent(event);
  }

  /** Post a message from a webview iframe back to the owning extension. */
  postWebviewMessage(handle: string, message: unknown): void {
    this.handles?.webviews.postToExtension(handle, message);
  }

  /** Dispose a webview panel (revokes resource token + notifies extension). */
  disposeWebview(handle: string): void {
    this.handles?.webviews.$dispose(handle);
  }

  /** Resolve a registered WebviewViewProvider by viewId, returning its handle. */
  async resolveWebviewView(viewId: string, title = ""): Promise<string | null> {
    if (!this.rpc) return null;
    try {
      await this.activateByEvent(`onView:${viewId}`);
    } catch {
      /* ignore */
    }
    const proxy = this.rpc.getProxy(ExtHostContext.ExtHostWebviews);
    return proxy.$resolveWebviewView(viewId, title);
  }

  /** Notify the extension host that a text document was saved. */
  notifyFileSaved(fullPath: string): void {
    if (!this.rpc) return;
    const docs = this.rpc.getProxy(ExtHostContext.ExtHostDocuments);
    docs.$acceptModelSaved(conv.uriToDto(monaco.Uri.file(fullPath)));
  }

  /** Notify the extension host that workspace files were created. */
  notifyFilesCreated(paths: string[]): void {
    if (!this.rpc || paths.length === 0) return;
    const ws = this.rpc.getProxy(ExtHostContext.ExtHostWorkspace);
    ws.$acceptFilesCreated(paths.map((p) => conv.uriToDto(monaco.Uri.file(p))));
  }

  /** Notify the extension host that workspace files were deleted. */
  notifyFilesDeleted(paths: string[]): void {
    if (!this.rpc || paths.length === 0) return;
    const ws = this.rpc.getProxy(ExtHostContext.ExtHostWorkspace);
    ws.$acceptFilesDeleted(paths.map((p) => conv.uriToDto(monaco.Uri.file(p))));
  }

  /** Notify the extension host that workspace files were renamed. */
  notifyFilesRenamed(files: Array<{ oldPath: string; newPath: string }>): void {
    if (!this.rpc || files.length === 0) return;
    const ws = this.rpc.getProxy(ExtHostContext.ExtHostWorkspace);
    ws.$acceptFilesRenamed(
      files.map((f) => ({
        oldUri: conv.uriToDto(monaco.Uri.file(f.oldPath)),
        newUri: conv.uriToDto(monaco.Uri.file(f.newPath)),
      })),
    );
  }

  /** Sync currently open editor tabs into the extension host (`window.tabGroups`). */
  syncTabs(
    tabs: Array<{ fullPath: string; label: string; isActive: boolean; isDirty: boolean }>,
  ): void {
    if (!this.rpc) return;
    const docs = this.rpc.getProxy(ExtHostContext.ExtHostDocuments);
    docs.$acceptTabsChanged(
      tabs.map((t) => ({
        uri: conv.uriToDto(monaco.Uri.file(t.fullPath)),
        label: t.label,
        isActive: t.isActive,
        isDirty: t.isDirty,
      })),
    );
  }

  /** Query registered WorkspaceSymbolProviders across extensions. */
  async provideWorkspaceSymbols(query: string) {
    if (!this.rpc) return [];
    const lang = this.rpc.getProxy(ExtHostContext.ExtHostLanguageFeatures);
    return lang.$provideWorkspaceSymbols(query);
  }

  /** Lazily fetch a tree view node's children from the owning extension. */
  async getTreeChildren(viewId: string, parentHandle?: string) {
    if (!this.rpc) return [];
    const proxy = this.rpc.getProxy(ExtHostContext.ExtHostTreeViews);
    return proxy.$getChildren(viewId, parentHandle);
  }

  /** Ask the extension's test controller to run the given test ids. */
  async runTests(controllerId: string, testIds: string[]): Promise<void> {
    if (!this.rpc) return;
    const proxy = this.rpc.getProxy(ExtHostContext.ExtHostTesting);
    await proxy.$runTests(controllerId, testIds);
  }

  /** View types for which an extension registered a notebook serializer. */
  notebookViewTypes(): string[] {
    return this.handles?.notebook.viewTypes() ?? [];
  }

  /** Ask the owning extension to parse raw notebook bytes into cells. */
  async deserializeNotebook(viewType: string, content: string) {
    if (!this.rpc) throw new Error("extension host not started");
    const proxy = this.rpc.getProxy(ExtHostContext.ExtHostNotebook);
    return proxy.$deserializeNotebook(viewType, content);
  }

  /** Ask the owning extension to serialize cells back into file content. */
  async serializeNotebook(viewType: string, doc: import("./common/dto").NotebookDocumentDto): Promise<string> {
    if (!this.rpc) throw new Error("extension host not started");
    const proxy = this.rpc.getProxy(ExtHostContext.ExtHostNotebook);
    return proxy.$serializeNotebook(viewType, doc);
  }

  async stop(): Promise<void> {
    return this.runExclusive(() => this.stopInternal());
  }

  private async stopInternal(): Promise<void> {
    if (!this.started && !this.rpc && !this.transport) {
      composerDbg("extensionService.stopInternal skipped (not running)");
      return;
    }
    composerDbg("extensionService.stopInternal", {
      started: this.started,
      projectDir: this.projectDir,
      stack: new Error().stack?.split("\n").slice(1, 6).join(" | "),
    });
    for (const d of this.disposables) d.dispose();
    this.disposables = [];
    this.rpc?.dispose();
    this.rpc = undefined;
    this.transport?.dispose();
    this.transport = undefined;
    this.handles = undefined;
    this.started = false;
    conv.setRemoteAuthority(null);
    extensionUiStore.setRunning(false);
    try {
      await invoke("ext_host_stop");
    } catch {
      /* ignore */
    }
  }
}

export const extensionService = new ExtensionService();
