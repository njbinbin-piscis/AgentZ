// MainThread* implementations: the renderer side of the protocol. Each binds an
// extension capability to Monaco and/or the Tauri host, delegating provider
// callbacks back to the extension host via ExtHost* proxies.

import * as monaco from "monaco-editor";
import { invoke } from "@tauri-apps/api/core";

import type { IRPCProtocol } from "./common/proxyIdentifier";
import {
  ExtHostContext,
  MainContext,
  type CompatReportDto,
  type InitDataDto,
  type MainThreadCommandsShape,
  type MainThreadDebugShape,
  type MainThreadDiagnosticsShape,
  type MainThreadEditorsShape,
  type MainThreadLanguageFeaturesShape,
  type MainThreadMessageServiceShape,
  type MainThreadNotebookShape,
  type MainThreadOutputShape,
  type MainThreadQuickOpenShape,
  type MainThreadScmShape,
  type MainThreadStatusBarShape,
  type MainThreadTaskShape,
  type MainThreadTerminalShape,
  type MainThreadTestingShape,
  type MainThreadTreeViewsShape,
  type MainThreadWebviewsShape,
  type MainThreadWorkspaceShape,
} from "./common/protocol";
import type {
  DiagnosticDto,
  IRange,
  QuickPickItemDto,
  ScmGroupDto,
  StatusBarEntryDto,
  TaskDto,
  TestItemDto,
  TreeItemDto,
  UriComponents,
  WebviewPanelDto,
  WorkspaceEditDto,
  DebugConfigurationDto,
} from "./common/dto";
import * as conv from "./typeConverters";
import { uriToIdePath } from "../services/tauri/editorUri";
import { ideApi } from "../services/tauri/ide";
import { openVsxDownloadUrl, vsixInstallFromUrl } from "../services/tauri/vsix";
import { diskStamps } from "../services/diskStamps";
import { extensionUiStore } from "./extensionUiStore";
import { compatStore } from "./compatStore";
import { toMonacoLanguageConfig } from "./languageRegistry";

export interface MainThreadContext {
  rpc: IRPCProtocol;
  projectDir: string;
  /** Persisted extension configuration (settings.json-like). */
  config: Record<string, unknown>;
  saveConfig: (config: Record<string, unknown>) => void;
}

// ── Commands ────────────────────────────────────────────────────────────────

const BUILTIN_COMMANDS = new Set([
  "_agentz.updateCompat",
  "_agentz.reportMissingApi",
  "_agentz.showOpenDialog",
  "_agentz.showSaveDialog",
  "_agentz.secrets.get",
  "_agentz.secrets.store",
  "_agentz.secrets.delete",
  "setContext",
  "vscode.open",
  "revealLine",
  "workbench.action.files.save",
  "workbench.action.closeActiveEditor",
  "workbench.action.reloadWindow",
  "workbench.action.restartExtensionHost",
  "workbench.action.openSettings",
  "workbench.action.openGlobalSettings",
  "workbench.view.extensions",
  "workbench.extensions.action.showInstalledExtensions",
  "workbench.extensions.search",
  "workbench.extensions.installExtension",
  "workbench.action.showCommands",
  "workbench.action.quickOpen",
  "workbench.action.terminal.toggleTerminal",
  "workbench.action.terminal.new",
  "workbench.action.terminal.focus",
  "vscode.env.clipboard.readText",
  "vscode.env.clipboard.writeText",
]);

export class MainThreadCommands implements MainThreadCommandsShape {
  private readonly registered = new Set<string>();
  private readonly contextKeys = new Map<string, unknown>();
  private readonly extHost;
  private readonly extHostExt;
  constructor(rpc: IRPCProtocol) {
    this.extHost = rpc.getProxy(ExtHostContext.ExtHostCommands);
    this.extHostExt = rpc.getProxy(ExtHostContext.ExtHostExtensionService);
  }
  $registerCommand(id: string): void {
    this.registered.add(id);
  }
  $unregisterCommand(id: string): void {
    this.registered.delete(id);
  }
  async $executeCommand(id: string, args: unknown[]): Promise<unknown> {
    return this.execute(id, args);
  }
  /** Execute a command id (used by UI: tree items, status bar, menus). */
  async execute(id: string, args: unknown[] = []): Promise<unknown> {
    if (this.registered.has(id)) {
      return this.extHost.$executeContributedCommand(id, args);
    }
    if (BUILTIN_COMMANDS.has(id)) {
      return this.builtin(id, args);
    }
    try {
      await this.extHostExt.$activateByEvent(`onCommand:${id}`);
    } catch {
      // ignore activation error
    }
    if (this.registered.has(id)) {
      return this.extHost.$executeContributedCommand(id, args);
    }
    return this.builtin(id, args);
  }
  list(): string[] {
    return [...this.registered];
  }
  getContextKey(key: string): unknown {
    return this.contextKeys.get(key);
  }
  private openExternalUrl(url: string): void {
    void invoke("plugin:shell|open", { path: url }).catch(() => {
      if (typeof window !== "undefined" && typeof window.open === "function") {
        window.open(url, "_blank", "noopener,noreferrer");
      }
    });
  }
  private builtin(id: string, args: unknown[]): unknown {
    switch (id) {
      case "_agentz.updateCompat": {
        const report = args[0] as CompatReportDto | undefined;
        if (report && Array.isArray(report.extensions)) {
          compatStore.setReport(report);
        }
        return undefined;
      }
      case "_agentz.reportMissingApi": {
        const apiPath = args[0];
        if (typeof apiPath === "string" && apiPath.trim()) {
          compatStore.recordMissingPath(apiPath.trim());
        }
        return undefined;
      }
      case "_agentz.secrets.get": {
        const [extensionId, key] = args as [string, string];
        return invoke<string | null>("ext_secret_get", { extensionId, key })
          .then((value) => ({ ok: true, value }))
          .catch(() => ({ ok: false }));
      }
      case "_agentz.secrets.store": {
        const [extensionId, key, value] = args as [string, string, string];
        return invoke<void>("ext_secret_set", { extensionId, key, value })
          .then(() => ({ ok: true }))
          .catch(() => ({ ok: false }));
      }
      case "_agentz.secrets.delete": {
        const [extensionId, key] = args as [string, string];
        return invoke<void>("ext_secret_delete", { extensionId, key })
          .then(() => ({ ok: true }))
          .catch(() => ({ ok: false }));
      }
      case "_agentz.showOpenDialog": {
        return (async () => {
          const { open } = await import("@tauri-apps/plugin-dialog");
          const opts = (args[0] ?? {}) as {
            canSelectFiles?: boolean;
            canSelectFolders?: boolean;
            canSelectMany?: boolean;
            filters?: Record<string, string[]>;
            title?: string;
            defaultPath?: string;
          };
          const filters = opts.filters
            ? Object.entries(opts.filters).map(([name, extensions]) => ({ name, extensions }))
            : undefined;
          const selected = await open({
            multiple: opts.canSelectMany === true,
            directory: opts.canSelectFolders === true && opts.canSelectFiles === false,
            filters,
            title: opts.title,
            defaultPath: opts.defaultPath,
          });
          if (selected == null) return null;
          return selected;
        })();
      }
      case "_agentz.showSaveDialog": {
        return (async () => {
          const { save } = await import("@tauri-apps/plugin-dialog");
          const opts = (args[0] ?? {}) as {
            filters?: Record<string, string[]>;
            title?: string;
            defaultPath?: string;
          };
          const filters = opts.filters
            ? Object.entries(opts.filters).map(([name, extensions]) => ({ name, extensions }))
            : undefined;
          return save({
            filters,
            title: opts.title,
            defaultPath: opts.defaultPath,
          });
        })();
      }
      case "setContext":
        if (typeof args[0] === "string") {
          this.contextKeys.set(args[0], args[1]);
        }
        return undefined;
      case "vscode.open": {
        const target = args[0];
        if (!target) return false;
        if (typeof target === "string") {
          if (/^https?:\/\//i.test(target)) {
            this.openExternalUrl(target);
            return true;
          }
          const filePath = target.startsWith("file:")
            ? uriToIdePath(monaco.Uri.parse(target))
            : target;
          window.dispatchEvent(new CustomEvent("agentz-open-file", { detail: { path: filePath } }));
          return true;
        }
        if (typeof target === "object" && "scheme" in (target as Record<string, unknown>)) {
          const uriDto = target as UriComponents;
          if (uriDto.scheme === "http" || uriDto.scheme === "https") {
            const url = conv.dtoToUri(uriDto).toString(true);
            this.openExternalUrl(url);
            return true;
          }
          const filePath = uriToIdePath(conv.dtoToUri(uriDto));
          window.dispatchEvent(new CustomEvent("agentz-open-file", { detail: { path: filePath } }));
          return true;
        }
        return false;
      }
      case "workbench.action.reloadWindow":
      case "workbench.action.restartExtensionHost":
        window.dispatchEvent(new CustomEvent("agentz-reload-window"));
        return undefined;
      case "workbench.action.openSettings":
      case "workbench.action.openGlobalSettings":
        window.dispatchEvent(
          new CustomEvent("agentz-open-settings", {
            detail: { query: typeof args[0] === "string" ? args[0] : undefined },
          }),
        );
        return undefined;
      case "workbench.view.extensions":
      case "workbench.extensions.action.showInstalledExtensions":
        window.dispatchEvent(new CustomEvent("agentz-open-extensions"));
        return undefined;
      case "workbench.extensions.search":
      case "workbench.extensions.installExtension": {
        // Extensions use these to offer "Install" for a recommended extension id.
        // Install straight from Open VSX; anything that isn't an id just opens the panel.
        const raw = args[0];
        const extId = typeof raw === "string" ? raw.trim() : "";
        const m = /^([\w-]+)\.([\w.-]+)$/.exec(extId);
        if (!m) {
          window.dispatchEvent(new CustomEvent("agentz-open-extensions"));
          return undefined;
        }
        return (async () => {
          void extensionUiStore.pushMessage(2, `Installing ${extId} from Open VSX…`, undefined, []);
          try {
            const url = await openVsxDownloadUrl(m[1], m[2]);
            await vsixInstallFromUrl(url);
            void extensionUiStore.pushMessage(2, `Installed ${extId}. Restarting extension host…`, undefined, []);
            window.dispatchEvent(new CustomEvent("agentz-reload-window"));
          } catch (e) {
            console.error("[ext] install from Open VSX failed", extId, e);
            void extensionUiStore.pushMessage(0, `Failed to install ${extId}: ${String(e)}`, undefined, []);
            window.dispatchEvent(new CustomEvent("agentz-open-extensions"));
          }
        })();
      }
      case "workbench.action.showCommands":
        window.dispatchEvent(new CustomEvent("agentz-open-palette", { detail: { mode: "commands" } }));
        return undefined;
      case "workbench.action.quickOpen":
        window.dispatchEvent(new CustomEvent("agentz-open-palette", { detail: { mode: "files" } }));
        return undefined;
      case "workbench.action.terminal.toggleTerminal":
      case "workbench.action.terminal.new":
      case "workbench.action.terminal.focus":
        window.dispatchEvent(new CustomEvent("agentz-show-terminal"));
        return undefined;
      case "vscode.env.clipboard.readText":
        return typeof navigator !== "undefined" && navigator.clipboard?.readText
          ? navigator.clipboard.readText().catch(() => "")
          : Promise.resolve("");
      case "vscode.env.clipboard.writeText":
        return typeof navigator !== "undefined" && navigator.clipboard?.writeText
          ? navigator.clipboard.writeText(String(args[0] ?? "")).catch(() => undefined)
          : Promise.resolve();
      case "revealLine":
      case "workbench.action.files.save":
      case "workbench.action.closeActiveEditor":
        return undefined;
      default:
        console.debug("[ext] unhandled builtin command", id, args);
        return undefined;
    }
  }
}

// ── Language features ─────────────────────────────────────────────────────────

export class MainThreadLanguageFeatures implements MainThreadLanguageFeaturesShape {
  private readonly extHost;
  private readonly disposables = new Map<number, monaco.IDisposable>();
  constructor(rpc: IRPCProtocol) {
    this.extHost = rpc.getProxy(ExtHostContext.ExtHostLanguageFeatures);
  }
  private store(handle: number, d: monaco.IDisposable): void {
    this.disposables.set(handle, d);
  }
  private defaultRange(model: monaco.editor.ITextModel, position: monaco.Position): monaco.IRange {
    const word = model.getWordUntilPosition(position);
    return {
      startLineNumber: position.lineNumber,
      endLineNumber: position.lineNumber,
      startColumn: word.startColumn,
      endColumn: word.endColumn,
    };
  }

  $registerCompletionSupport(handle: number, selector: string[], triggerCharacters: string[]): void {
    let debounceTimer: ReturnType<typeof setTimeout> | undefined;
    let requestGen = 0;
    const d = monaco.languages.registerCompletionItemProvider(selector, {
      triggerCharacters,
      provideCompletionItems: (model, position, _ctx, token) =>
        new Promise((resolve) => {
          if (debounceTimer) clearTimeout(debounceTimer);
          debounceTimer = setTimeout(async () => {
            debounceTimer = undefined;
            if (token.isCancellationRequested) {
              resolve({ suggestions: [] });
              return;
            }
            const gen = ++requestGen;
            try {
              const list = await this.extHost.$provideCompletionItems(
                handle,
                conv.uriToDto(model.uri),
                conv.toDtoPosition(position),
                undefined,
              );
              if (token.isCancellationRequested || gen !== requestGen) {
                resolve({ suggestions: [] });
                return;
              }
              if (!list) {
                resolve({ suggestions: [] });
                return;
              }
              const range = this.defaultRange(model, position);
              resolve({
                suggestions: list.items.map((i) => conv.toMonacoCompletion(i, range)),
                incomplete: list.isIncomplete,
              });
            } catch {
              resolve({ suggestions: [] });
            }
          }, 150);
        }),
    });
    this.store(handle, d);
  }
  $registerHoverProvider(handle: number, selector: string[]): void {
    const d = monaco.languages.registerHoverProvider(selector, {
      provideHover: async (model, position) => {
        const hover = await this.extHost.$provideHover(handle, conv.uriToDto(model.uri), conv.toDtoPosition(position));
        return hover ? conv.toMonacoHover(hover) : undefined;
      },
    });
    this.store(handle, d);
  }
  $registerDefinitionProvider(handle: number, selector: string[]): void {
    const d = monaco.languages.registerDefinitionProvider(selector, {
      provideDefinition: async (model, position) => {
        const locs = await this.extHost.$provideDefinition(handle, conv.uriToDto(model.uri), conv.toDtoPosition(position));
        return locs ? locs.map(conv.toMonacoLocation) : undefined;
      },
    });
    this.store(handle, d);
  }
  $registerReferenceProvider(handle: number, selector: string[]): void {
    const d = monaco.languages.registerReferenceProvider(selector, {
      provideReferences: async (model, position) => {
        const locs = await this.extHost.$provideReferences(handle, conv.uriToDto(model.uri), conv.toDtoPosition(position));
        return locs ? locs.map(conv.toMonacoLocation) : undefined;
      },
    });
    this.store(handle, d);
  }
  $registerDocumentHighlightProvider(handle: number, selector: string[]): void {
    const d = monaco.languages.registerDocumentHighlightProvider(selector, {
      provideDocumentHighlights: async (model, position) => {
        const hls = await this.extHost.$provideDocumentHighlights(handle, conv.uriToDto(model.uri), conv.toDtoPosition(position));
        return hls ? hls.map((h) => ({ range: conv.toMonacoRange(h.range), kind: h.kind as monaco.languages.DocumentHighlightKind })) : undefined;
      },
    });
    this.store(handle, d);
  }
  $registerDocumentSymbolProvider(handle: number, selector: string[]): void {
    const d = monaco.languages.registerDocumentSymbolProvider(selector, {
      provideDocumentSymbols: async (model) => {
        const syms = await this.extHost.$provideDocumentSymbols(handle, conv.uriToDto(model.uri));
        return syms ? syms.map(conv.toMonacoDocumentSymbol) : undefined;
      },
    });
    this.store(handle, d);
  }
  $registerFormattingProvider(handle: number, selector: string[]): void {
    const d = monaco.languages.registerDocumentFormattingEditProvider(selector, {
      provideDocumentFormattingEdits: async (model) => {
        const edits = await this.extHost.$provideDocumentFormattingEdits(handle, conv.uriToDto(model.uri));
        return edits ? edits.map(conv.toMonacoTextEdit) : undefined;
      },
    });
    this.store(handle, d);
  }
  $registerCodeActionProvider(handle: number, selector: string[]): void {
    const d = monaco.languages.registerCodeActionProvider(selector, {
      provideCodeActions: async (model, range) => {
        const actions = await this.extHost.$provideCodeActions(handle, conv.uriToDto(model.uri), conv.fromMonacoRange(range));
        if (!actions) return { actions: [], dispose: () => undefined };
        return {
          actions: actions.map((a) => ({
            title: a.title,
            kind: a.kind,
            isPreferred: a.isPreferred,
            edit: a.edit ? this.toMonacoWorkspaceEdit(a.edit) : undefined,
            command: a.command ? { id: a.command.id, title: a.command.title, arguments: a.command.arguments } : undefined,
          })),
          dispose: () => undefined,
        };
      },
    });
    this.store(handle, d);
  }
  $registerSignatureHelpProvider(handle: number, selector: string[], triggerCharacters: string[]): void {
    const d = monaco.languages.registerSignatureHelpProvider(selector, {
      signatureHelpTriggerCharacters: triggerCharacters,
      provideSignatureHelp: async (model, position) => {
        const help = await this.extHost.$provideSignatureHelp(handle, conv.uriToDto(model.uri), conv.toDtoPosition(position));
        if (!help) return undefined;
        return {
          value: {
            signatures: help.signatures.map((s) => ({
              label: s.label,
              documentation: typeof s.documentation === "string" ? s.documentation : s.documentation?.value,
              parameters: s.parameters.map((p) => ({ label: p.label, documentation: p.documentation })),
            })),
            activeSignature: help.activeSignature,
            activeParameter: help.activeParameter,
          },
          dispose: () => undefined,
        };
      },
    });
    this.store(handle, d);
  }
  $registerTypeDefinitionProvider(handle: number, selector: string[]): void {
    const d = monaco.languages.registerTypeDefinitionProvider(selector, {
      provideTypeDefinition: async (model, position) => {
        const locs = await this.extHost.$provideTypeDefinition(handle, conv.uriToDto(model.uri), conv.toDtoPosition(position));
        return locs ? locs.map(conv.toMonacoLocation) : undefined;
      },
    });
    this.store(handle, d);
  }
  $registerImplementationProvider(handle: number, selector: string[]): void {
    const d = monaco.languages.registerImplementationProvider(selector, {
      provideImplementation: async (model, position) => {
        const locs = await this.extHost.$provideImplementation(handle, conv.uriToDto(model.uri), conv.toDtoPosition(position));
        return locs ? locs.map(conv.toMonacoLocation) : undefined;
      },
    });
    this.store(handle, d);
  }
  $registerRenameProvider(handle: number, selector: string[]): void {
    const d = monaco.languages.registerRenameProvider(selector, {
      provideRenameEdits: async (model, position, newName) => {
        const edit = await this.extHost.$provideRenameEdits(
          handle,
          conv.uriToDto(model.uri),
          conv.toDtoPosition(position),
          newName,
        );
        return edit ? this.toMonacoWorkspaceEdit(edit) : null;
      },
      resolveRenameLocation: async (model, position) => {
        const loc = await this.extHost.$resolveRenameLocation(
          handle,
          conv.uriToDto(model.uri),
          conv.toDtoPosition(position),
        );
        if (!loc) return null;
        return { range: conv.toMonacoRange(loc.range), text: loc.placeholder };
      },
    });
    this.store(handle, d);
  }
  $registerFoldingRangeProvider(handle: number, selector: string[]): void {
    const d = monaco.languages.registerFoldingRangeProvider(selector, {
      provideFoldingRanges: async (model) => {
        const ranges = await this.extHost.$provideFoldingRanges(handle, conv.uriToDto(model.uri));
        return ranges?.map((r) => ({
          start: r.start,
          end: r.end,
          kind: r.kind !== undefined ? (r.kind as unknown as monaco.languages.FoldingRangeKind) : undefined,
        }));
      },
    });
    this.store(handle, d);
  }
  $registerCodeLensProvider(handle: number, selector: string[]): void {
    const d = monaco.languages.registerCodeLensProvider(selector, {
      provideCodeLenses: async (model) => {
        const lenses = await this.extHost.$provideCodeLenses(handle, conv.uriToDto(model.uri));
        if (!lenses) return { lenses: [], dispose: () => undefined };
        return {
          lenses: lenses.map((l) => ({
            range: conv.toMonacoRange(l.range),
            command: l.command
              ? { id: l.command.id, title: l.command.title, arguments: l.command.arguments }
              : undefined,
          })),
          dispose: () => undefined,
        };
      },
    });
    this.store(handle, d);
  }
  $registerDocumentLinkProvider(handle: number, selector: string[]): void {
    const d = monaco.languages.registerLinkProvider(selector, {
      provideLinks: async (model) => {
        const links = await this.extHost.$provideDocumentLinks(handle, conv.uriToDto(model.uri));
        if (!links) return { links: [] };
        return {
          links: links.map((l) => ({
            range: conv.toMonacoRange(l.range),
            url: l.target,
            tooltip: l.tooltip,
          })),
        };
      },
    });
    this.store(handle, d);
  }
  $registerDocumentRangeFormattingProvider(handle: number, selector: string[]): void {
    const d = monaco.languages.registerDocumentRangeFormattingEditProvider(selector, {
      provideDocumentRangeFormattingEdits: async (model, range) => {
        const edits = await this.extHost.$provideDocumentRangeFormattingEdits(
          handle,
          conv.uriToDto(model.uri),
          conv.fromMonacoRange(range),
        );
        return edits ? edits.map(conv.toMonacoTextEdit) : undefined;
      },
    });
    this.store(handle, d);
  }
  $registerDocumentSemanticTokensProvider(
    handle: number,
    selector: string[],
    legend: { tokenTypes: string[]; tokenModifiers: string[] },
  ): void {
    const d = monaco.languages.registerDocumentSemanticTokensProvider(selector, {
      getLegend: () => legend,
      provideDocumentSemanticTokens: async (model) => {
        const res = await this.extHost.$provideDocumentSemanticTokens(handle, conv.uriToDto(model.uri));
        if (!res) return null;
        return { resultId: res.resultId, data: new Uint32Array(res.data) };
      },
      releaseDocumentSemanticTokens: () => undefined,
    });
    this.store(handle, d);
  }
  $registerInlayHintsProvider(handle: number, selector: string[]): void {
    const d = monaco.languages.registerInlayHintsProvider(selector, {
      provideInlayHints: async (model, range) => {
        const hints = await this.extHost.$provideInlayHints(
          handle,
          conv.uriToDto(model.uri),
          conv.fromMonacoRange(range),
        );
        if (!hints) return { hints: [], dispose: () => undefined };
        return {
          hints: hints.map((h) => ({
            position: { lineNumber: h.position.line + 1, column: h.position.character + 1 },
            label: h.label,
            kind: h.kind,
            tooltip: h.tooltip,
            paddingLeft: h.paddingLeft,
            paddingRight: h.paddingRight,
          })),
          dispose: () => undefined,
        };
      },
    });
    this.store(handle, d);
  }
  $registerColorProvider(handle: number, selector: string[]): void {
    const d = monaco.languages.registerColorProvider(selector, {
      provideDocumentColors: async (model) => {
        const colors = await this.extHost.$provideDocumentColors(handle, conv.uriToDto(model.uri));
        if (!colors) return [];
        return colors.map((c) => ({
          range: conv.toMonacoRange(c.range),
          color: c.color,
        }));
      },
      provideColorPresentations: async (model, colorInfo) => {
        const pres = await this.extHost.$provideColorPresentations(
          handle,
          conv.uriToDto(model.uri),
          colorInfo.color,
          conv.fromMonacoRange(colorInfo.range),
        );
        if (!pres) return [];
        return pres.map((p) => ({
          label: p.label,
          textEdit: p.textEdit ? conv.toMonacoTextEdit(p.textEdit) : undefined,
        }));
      },
    });
    this.store(handle, d);
  }
  $registerOnTypeFormattingProvider(handle: number, selector: string[], triggerCharacters: string[]): void {
    const d = monaco.languages.registerOnTypeFormattingEditProvider(selector, {
      autoFormatTriggerCharacters: triggerCharacters,
      provideOnTypeFormattingEdits: async (model, position, ch) => {
        const edits = await this.extHost.$provideOnTypeFormattingEdits(
          handle,
          conv.uriToDto(model.uri),
          conv.toDtoPosition(position),
          ch,
        );
        return edits ? edits.map(conv.toMonacoTextEdit) : undefined;
      },
    });
    this.store(handle, d);
  }
  $setLanguageConfiguration(
    handle: number,
    languageId: string,
    configuration: Record<string, unknown>,
  ): void {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const d = monaco.languages.setLanguageConfiguration(languageId, toMonacoLanguageConfig(configuration) as any);
    this.store(handle, d);
  }
  $unregister(handle: number): void {
    this.disposables.get(handle)?.dispose();
    this.disposables.delete(handle);
  }
  private toMonacoWorkspaceEdit(edit: WorkspaceEditDto): monaco.languages.WorkspaceEdit {
    const edits: monaco.languages.IWorkspaceTextEdit[] = [];
    for (const entry of edit.edits) {
      for (const e of entry.edits) {
        edits.push({
          resource: conv.dtoToUri(entry.resource),
          versionId: undefined,
          textEdit: { range: conv.toMonacoRange(e.range), text: e.text },
        });
      }
    }
    return { edits };
  }
}

// ── Diagnostics ───────────────────────────────────────────────────────────────

export class MainThreadDiagnostics implements MainThreadDiagnosticsShape {
  private readonly ownerUris = new Map<string, Set<string>>();
  $changeMany(owner: string, entries: [UriComponents, DiagnosticDto[]][]): void {
    const uris = this.ownerUris.get(owner) ?? new Set<string>();
    for (const [uriDto, diags] of entries) {
      const uri = conv.dtoToUri(uriDto);
      const model = monaco.editor.getModel(uri);
      if (model) {
        monaco.editor.setModelMarkers(model, owner, diags.map(conv.toMonacoMarker));
      }
      uris.add(uri.toString());
    }
    this.ownerUris.set(owner, uris);
  }
  $clear(owner: string): void {
    const uris = this.ownerUris.get(owner);
    if (!uris) return;
    for (const uriStr of uris) {
      const model = monaco.editor.getModel(monaco.Uri.parse(uriStr));
      if (model) monaco.editor.setModelMarkers(model, owner, []);
    }
    this.ownerUris.delete(owner);
  }
}

// ── Editors ───────────────────────────────────────────────────────────────────

export class MainThreadEditors implements MainThreadEditorsShape {
  private readonly decorationStyles = new Map<string, { className: string; isWholeLine: boolean; styleEl?: HTMLStyleElement }>();
  private readonly activeDecorations = new Map<string, string[]>();

  async $applyWorkspaceEdit(edit: WorkspaceEditDto): Promise<boolean> {
    let ok = true;
    for (const entry of edit.edits) {
      const uri = conv.dtoToUri(entry.resource);
      const model = monaco.editor.getModel(uri);
      if (model) {
        model.pushEditOperations(
          [],
          entry.edits.map((e) => ({ range: conv.toMonacoRange(e.range), text: e.text })),
          () => null,
        );
        continue;
      }
      // File is not open in Monaco: apply text edits directly on disk.
      const fullPath = uriToIdePath(uri);
      if (!fullPath) {
        ok = false;
        continue;
      }
      try {
        const fc = await ideApi.readFile(fullPath);
        const updated = applyTextEditsToString(fc.content, entry.edits);
        const digest = await ideApi.writeFile(fullPath, updated, fc.sha256 ?? undefined);
        if (digest) diskStamps.set(fullPath, digest);
      } catch {
        ok = false;
      }
    }
    return ok;
  }
  $revealRange(uri: UriComponents, range: IRange): void {
    const model = monaco.editor.getModel(conv.dtoToUri(uri));
    if (!model) return;
    for (const editor of monaco.editor.getEditors()) {
      if (editor.getModel() === model) {
        editor.revealRangeInCenter(conv.toMonacoRange(range));
      }
    }
  }
  $registerDecorationType(key: string, options: Record<string, unknown>): void {
    const className = `agentz-ext-deco-${key.replace(/[^a-zA-Z0-9_-]/g, "_")}`;
    const cssProps: string[] = [];
    if (typeof options.backgroundColor === "string") cssProps.push(`background-color: ${options.backgroundColor};`);
    if (typeof options.color === "string") cssProps.push(`color: ${options.color} !important;`);
    if (typeof options.border === "string") cssProps.push(`border: ${options.border};`);
    if (typeof options.outline === "string") cssProps.push(`outline: ${options.outline};`);
    if (typeof options.textDecoration === "string") cssProps.push(`text-decoration: ${options.textDecoration};`);
    if (typeof options.fontStyle === "string") cssProps.push(`font-style: ${options.fontStyle};`);
    if (typeof options.fontWeight === "string") cssProps.push(`font-weight: ${options.fontWeight};`);
    if (typeof options.opacity === "string") cssProps.push(`opacity: ${options.opacity};`);
    let styleEl: HTMLStyleElement | undefined;
    if (typeof document !== "undefined" && cssProps.length > 0) {
      styleEl = document.createElement("style");
      styleEl.textContent = `.${className} { ${cssProps.join(" ")} }`;
      document.head.appendChild(styleEl);
    }
    this.decorationStyles.set(key, {
      className,
      isWholeLine: options.isWholeLine === true,
      styleEl,
    });
  }
  $removeDecorationType(key: string): void {
    const style = this.decorationStyles.get(key);
    style?.styleEl?.remove();
    this.decorationStyles.delete(key);
    for (const [mapKey, ids] of [...this.activeDecorations.entries()]) {
      if (!mapKey.endsWith(`::${key}`)) continue;
      const uriStr = mapKey.slice(0, -(key.length + 2));
      const model = monaco.editor.getModel(monaco.Uri.parse(uriStr));
      if (model) model.deltaDecorations(ids, []);
      this.activeDecorations.delete(mapKey);
    }
  }
  $setDecorations(
    uri: UriComponents,
    key: string,
    ranges: Array<{ range: IRange; hoverMessage?: string }>,
  ): void {
    const monacoUri = conv.dtoToUri(uri);
    const model = monaco.editor.getModel(monacoUri);
    if (!model) return;
    const style = this.decorationStyles.get(key);
    const mapKey = `${monacoUri.toString()}::${key}`;
    const prev = this.activeDecorations.get(mapKey) ?? [];
    const next = model.deltaDecorations(
      prev,
      ranges.map((r) => ({
        range: conv.toMonacoRange(r.range),
        options: {
          isWholeLine: style?.isWholeLine ?? false,
          inlineClassName: style?.isWholeLine ? undefined : style?.className,
          className: style?.isWholeLine ? style?.className : undefined,
          hoverMessage: r.hoverMessage ? { value: r.hoverMessage } : undefined,
        },
      })),
    );
    this.activeDecorations.set(mapKey, next);
  }
}

function applyTextEditsToString(
  content: string,
  edits: Array<{ range: IRange; text: string }>,
): string {
  const eol = content.includes("\r\n") ? "\r\n" : "\n";
  const lines = content.split(/\r\n|\n/);
  const lineStarts: number[] = [];
  let offset = 0;
  for (const line of lines) {
    lineStarts.push(offset);
    offset += line.length + eol.length;
  }
  const offsetAt = (line: number, ch: number): number => {
    const clampedLine = Math.max(0, Math.min(line, lines.length - 1));
    const base = lineStarts[clampedLine] ?? content.length;
    return Math.min(content.length, base + Math.max(0, ch));
  };
  const resolved = edits
    .map((e) => ({
      start: offsetAt(e.range.startLine, e.range.startCharacter),
      end: offsetAt(e.range.endLine, e.range.endCharacter),
      text: e.text,
    }))
    .sort((a, b) => b.start - a.start || b.end - a.end);
  let out = content;
  for (const r of resolved) {
    out = out.slice(0, r.start) + r.text + out.slice(r.end);
  }
  return out;
}

// ── Workspace + filesystem + configuration ───────────────────────────────────

export class MainThreadWorkspace implements MainThreadWorkspaceShape {
  constructor(private readonly ctx: MainThreadContext) {}
  async $getConfiguration(section: string | undefined): Promise<Record<string, unknown>> {
    void section;
    return this.ctx.config;
  }
  async $updateConfiguration(section: string, value: unknown, _target: number): Promise<void> {
    this.ctx.config[section] = value;
    this.ctx.saveConfig(this.ctx.config);
  }
  async $findFiles(include: string, _exclude: string | undefined, maxResults: number): Promise<UriComponents[]> {
    try {
      const nodes = await invoke<{ path: string; is_dir?: boolean; isDir?: boolean }[]>("ide_list_files", {
        projectDir: this.ctx.projectDir,
        depth: 12,
      });
      const pattern = include.replace(/\*\*/g, "").replace(/\*/g, "");
      const matched = nodes
        .filter((n) => !(n.is_dir ?? n.isDir))
        .filter((n) => (pattern ? n.path.includes(pattern.replace(/^\.\//, "")) : true))
        .slice(0, maxResults);
      return matched.map((n) => conv.uriToDto(monaco.Uri.file(n.path)));
    } catch {
      return [];
    }
  }
  async $readFile(uri: UriComponents): Promise<string> {
    const res = await invoke<{ content: string }>("ide_read_file", { path: uriToIdePath(conv.dtoToUri(uri)) });
    return res.content;
  }
  async $writeFile(uri: UriComponents, content: string): Promise<void> {
    await invoke<void>("ide_write_file", { path: uriToIdePath(conv.dtoToUri(uri)), content });
  }
  async $stat(uri: UriComponents): Promise<{ type: number; size: number } | null> {
    try {
      const res = await invoke<{ content: string }>("ide_read_file", { path: uriToIdePath(conv.dtoToUri(uri)) });
      return { type: 1, size: res.content.length };
    } catch {
      return null;
    }
  }
  async $readDirectory(uri: UriComponents): Promise<[string, number][]> {
    try {
      const nodes = await invoke<{ name: string; path: string; is_dir?: boolean; isDir?: boolean }[]>("ide_list_files", {
        projectDir: uriToIdePath(conv.dtoToUri(uri)),
        depth: 1,
      });
      return nodes.map((n) => [n.name, (n.is_dir ?? n.isDir) ? 2 : 1]);
    } catch {
      return [];
    }
  }
  async $delete(uri: UriComponents, _recursive: boolean): Promise<void> {
    try {
      await invoke<void>("ide_file_action", { path: uriToIdePath(conv.dtoToUri(uri)), action: "delete" });
    } catch {
      /* best-effort */
    }
  }
}

// ── Documents (open/save triggers; sync is driven from extensionService) ──────

export class MainThreadDocuments {
  async $tryOpenDocument(_uri: UriComponents): Promise<void> {
    /* opening surfaces is handled by the IDE shell */
  }
  async $trySaveDocument(uri: UriComponents): Promise<boolean> {
    const model = monaco.editor.getModel(conv.dtoToUri(uri));
    if (!model) return false;
    // Same contract as CodeZ's saveFile: send the digest of the bytes last read so the backend
    // refuses to overwrite a file that changed on disk, then record the new digest.
    const fullPath = uriToIdePath(conv.dtoToUri(uri));
    try {
      const digest = await ideApi.writeFile(fullPath, model.getValue(), diskStamps.get(fullPath));
      if (digest) diskStamps.set(fullPath, digest);
      else diskStamps.delete(fullPath);
      return true;
    } catch {
      return false;
    }
  }
}

// ── Window UI (messages, status bar, output, quick input) ─────────────────────

export class MainThreadMessageService implements MainThreadMessageServiceShape {
  $showMessage(severity: number, message: string, options: { detail?: string }, items: string[]): Promise<string | undefined> {
    return extensionUiStore.pushMessage(severity, message, options?.detail, items);
  }
}

export class MainThreadStatusBar implements MainThreadStatusBarShape {
  $setEntry(entry: StatusBarEntryDto): void {
    extensionUiStore.setStatusBar(entry);
  }
  $dispose(id: string): void {
    extensionUiStore.removeStatusBar(id);
  }
}

export class MainThreadOutput implements MainThreadOutputShape {
  $register(channelId: string, label: string): void {
    extensionUiStore.registerOutput(channelId, label);
  }
  $append(channelId: string, value: string): void {
    extensionUiStore.appendOutput(channelId, value);
  }
  $clear(channelId: string): void {
    extensionUiStore.clearOutput(channelId);
  }
  $show(channelId: string): void {
    extensionUiStore.showOutput(channelId);
  }
}

export class MainThreadQuickOpen implements MainThreadQuickOpenShape {
  async $showQuickPick(_instanceId: number, items: QuickPickItemDto[], placeHolder: string | undefined, canPickMany: boolean): Promise<QuickPickItemDto | QuickPickItemDto[] | undefined> {
    const result = await extensionUiStore.showQuickPick({ items, placeHolder, canPickMany });
    return result as QuickPickItemDto | QuickPickItemDto[] | undefined;
  }
  $showInputBox(prompt: string | undefined, value: string | undefined, placeHolder: string | undefined, password: boolean): Promise<string | undefined> {
    return extensionUiStore.showInputBox({ prompt, value, placeHolder, password });
  }
}

// ── Tree views ────────────────────────────────────────────────────────────────

export class MainThreadTreeViews implements MainThreadTreeViewsShape {
  $registerView(viewId: string): void {
    extensionUiStore.registerTreeView(viewId);
  }
  $refresh(viewId: string, items: TreeItemDto[]): void {
    extensionUiStore.setTreeRoots(viewId, items);
  }
}

// ── Webviews ──────────────────────────────────────────────────────────────────

export class MainThreadWebviews implements MainThreadWebviewsShape {
  private readonly extHost;
  private readonly disposedHandles = new Set<string>();
  constructor(rpc: IRPCProtocol) {
    this.extHost = rpc.getProxy(ExtHostContext.ExtHostWebviews);
  }
  $createWebviewPanel(panel: WebviewPanelDto): void {
    this.disposedHandles.delete(panel.handle);
    void invoke<void>("webview_resources_register", {
      token: panel.resourceToken,
      roots: panel.resourceRoots,
    })
      .catch((error) => console.error("Failed to register extension webview resources:", error))
      .finally(() => {
        if (this.disposedHandles.has(panel.handle)) {
          void invoke<void>("webview_resources_unregister", { token: panel.resourceToken })
            .catch((error) => console.error("Failed to revoke extension webview resources:", error));
          return;
        }
        extensionUiStore.setWebview({
          handle: panel.handle,
          resourceToken: panel.resourceToken,
          viewType: panel.viewType,
          title: panel.title,
          html: "",
          enableScripts: panel.options?.enableScripts === true,
          editorResource: panel.editorResource,
        });
      });
  }
  $setHtml(handle: string, html: string): void {
    extensionUiStore.setWebviewHtml(handle, html);
  }
  async $postMessage(handle: string, message: unknown): Promise<boolean> {
    // Forward to the iframe (handled by the WebviewHost React component bus).
    window.dispatchEvent(new CustomEvent("agentz-webview-post", { detail: { handle, message } }));
    return true;
  }
  $dispose(handle: string): void {
    this.disposedHandles.add(handle);
    const removed = extensionUiStore.removeWebview(handle);
    if (removed?.resourceToken) {
      void invoke<void>("webview_resources_unregister", { token: removed.resourceToken })
        .catch((error) => console.error("Failed to revoke extension webview resources:", error));
    }
    this.extHost.$onDidDispose(handle);
  }
  $registerWebviewViewProvider(viewId: string): void {
    // Auto-resolve registered WebviewViewProviders so they surface immediately
    // in the Extensions panel alongside WebviewPanels.
    void this.extHost.$resolveWebviewView(viewId, viewId).catch(() => undefined);
  }
  /** Called by the WebviewHost component when the iframe posts to the extension. */
  postToExtension(handle: string, message: unknown): void {
    this.extHost.$onMessage(handle, message);
  }
}

// ── Terminal (reuse the IDE PTY) ──────────────────────────────────────────────

export class MainThreadTerminal implements MainThreadTerminalShape {
  constructor(private readonly ctx: MainThreadContext) {}
  async $createTerminal(id: string, name: string): Promise<void> {
    window.dispatchEvent(
      new CustomEvent("agentz-ext-terminal-create", {
        detail: { id, name, projectDir: this.ctx.projectDir },
      }),
    );
    try {
      await invoke<void>("ide_terminal_create", { terminalId: id, projectDir: this.ctx.projectDir });
    } catch {
      /* terminal surface may not be mounted */
    }
  }
  $sendText(id: string, text: string, addNewLine: boolean): void {
    const data = addNewLine ? text + "\n" : text;
    window.dispatchEvent(new CustomEvent("agentz-show-terminal", { detail: { id } }));
    window.dispatchEvent(
      new CustomEvent("agentz-ext-terminal-send", {
        detail: { id, text, addNewLine, data },
      }),
    );
    void invoke("ide_terminal_write", { terminalId: id, data }).catch(() => undefined);
  }
  $show(id: string): void {
    window.dispatchEvent(new CustomEvent("agentz-show-terminal", { detail: { id } }));
  }
  $dispose(id: string): void {
    invoke("ide_terminal_destroy", { terminalId: id }).catch((err: unknown) => {
      // A session that is already gone counts as closed.
      const message = String(err);
      if (!/not found/i.test(message)) {
        console.warn("terminal dispose failed", id, message);
      }
    });
  }
}

// ── SCM ───────────────────────────────────────────────────────────────────────

export class MainThreadScm implements MainThreadScmShape {
  $registerSourceControl(handle: number, id: string, label: string, rootUri: UriComponents | undefined): void {
    extensionUiStore.registerScm({ handle, id, label, rootPath: rootUri ? uriToIdePath(conv.dtoToUri(rootUri)) : undefined, groups: [] });
  }
  $updateGroups(handle: number, groups: ScmGroupDto[]): void {
    extensionUiStore.updateScmGroups(handle, groups);
  }
  $unregisterSourceControl(handle: number): void {
    extensionUiStore.removeScm(handle);
  }
}

// ── Tasks (run via Tauri PTY) ─────────────────────────────────────────────────

export class MainThreadTask implements MainThreadTaskShape {
  constructor(private readonly ctx: MainThreadContext) {}
  $registerTaskProvider(_handle: number, _type: string): void {
    /* providers are pulled on demand */
  }
  $unregisterTaskProvider(_handle: number): void {
    /* no-op */
  }
  async $executeTask(task: TaskDto): Promise<void> {
    const id = `task-${task.id}-${Date.now()}`;
    const cmd = [task.command, ...(task.args ?? [])].filter(Boolean).join(" ");
    try {
      await invoke<void>("ide_terminal_create", { terminalId: id, projectDir: task.cwd ?? this.ctx.projectDir });
      await invoke<void>("ide_terminal_write", { terminalId: id, data: cmd + "\n" });
      window.dispatchEvent(new CustomEvent("agentz-show-terminal"));
    } catch (err) {
      console.error("[ext] task execution failed", err);
    }
  }
}

// ── Debug ─────────────────────────────────────────────────────────────────────

export class MainThreadDebug implements MainThreadDebugShape {
  private readonly extHost;
  constructor(rpc: IRPCProtocol) {
    this.extHost = rpc.getProxy(ExtHostContext.ExtHostDebug);
  }
  $registerDebugConfigurationProvider(_type: string): void {
    /* tracked host-side */
  }
  async $startDebugging(config: DebugConfigurationDto): Promise<boolean> {
    const resolved = await this.extHost.$resolveDebugConfiguration(config.type, config);
    extensionUiStore.appendDebugOutput(`Starting debug session: ${JSON.stringify(resolved ?? config)}`);
    window.dispatchEvent(new CustomEvent("agentz-debug-start", { detail: resolved ?? config }));
    return true;
  }
  $appendDebugOutput(category: string, output: string): void {
    extensionUiStore.appendDebugOutput(`[${category}] ${output}`);
  }
}

// ── Testing ───────────────────────────────────────────────────────────────────

export class MainThreadTesting implements MainThreadTestingShape {
  $registerTestController(controllerId: string, label: string): void {
    extensionUiStore.registerTestController(controllerId, label);
  }
  $publishTestItems(controllerId: string, items: TestItemDto[]): void {
    extensionUiStore.publishTestItems(controllerId, items);
  }
  $unregisterTestController(controllerId: string): void {
    extensionUiStore.removeTestController(controllerId);
  }
}

// ── Notebook ──────────────────────────────────────────────────────────────────

export class MainThreadNotebook implements MainThreadNotebookShape {
  private readonly registered = new Set<string>();
  $registerNotebookSerializer(viewType: string): void {
    this.registered.add(viewType);
  }
  $unregisterNotebookSerializer(viewType: string): void {
    this.registered.delete(viewType);
  }
  has(viewType: string): boolean {
    return this.registered.has(viewType);
  }
  viewTypes(): string[] {
    return [...this.registered];
  }
}

// ── Registration ──────────────────────────────────────────────────────────────

export interface MainThreadHandles {
  commands: MainThreadCommands;
  webviews: MainThreadWebviews;
  notebook: MainThreadNotebook;
  initData: InitDataDto;
}

export function registerMainThreads(ctx: MainThreadContext, initData: InitDataDto): MainThreadHandles {
  const { rpc } = ctx;
  const commands = new MainThreadCommands(rpc);
  const languageFeatures = new MainThreadLanguageFeatures(rpc);
  const diagnostics = new MainThreadDiagnostics();
  const editors = new MainThreadEditors();
  const workspace = new MainThreadWorkspace(ctx);
  const documents = new MainThreadDocuments();
  const messages = new MainThreadMessageService();
  const statusBar = new MainThreadStatusBar();
  const output = new MainThreadOutput();
  const quickOpen = new MainThreadQuickOpen();
  const treeViews = new MainThreadTreeViews();
  const webviews = new MainThreadWebviews(rpc);
  const terminal = new MainThreadTerminal(ctx);
  const scm = new MainThreadScm();
  const task = new MainThreadTask(ctx);
  const debug = new MainThreadDebug(rpc);
  const testing = new MainThreadTesting();
  const notebook = new MainThreadNotebook();

  rpc.set(MainContext.MainThreadCommands, commands);
  rpc.set(MainContext.MainThreadLanguageFeatures, languageFeatures);
  rpc.set(MainContext.MainThreadDiagnostics, diagnostics);
  rpc.set(MainContext.MainThreadEditors, editors);
  rpc.set(MainContext.MainThreadWorkspace, workspace);
  rpc.set(MainContext.MainThreadDocuments, documents);
  rpc.set(MainContext.MainThreadMessageService, messages);
  rpc.set(MainContext.MainThreadStatusBar, statusBar);
  rpc.set(MainContext.MainThreadOutput, output);
  rpc.set(MainContext.MainThreadQuickOpen, quickOpen);
  rpc.set(MainContext.MainThreadTreeViews, treeViews);
  rpc.set(MainContext.MainThreadWebviews, webviews);
  rpc.set(MainContext.MainThreadTerminal, terminal);
  rpc.set(MainContext.MainThreadScm, scm);
  rpc.set(MainContext.MainThreadTask, task);
  rpc.set(MainContext.MainThreadDebug, debug);
  rpc.set(MainContext.MainThreadTesting, testing);
  rpc.set(MainContext.MainThreadNotebook, notebook);

  return { commands, webviews, notebook, initData };
}
