// ExtHostLanguageFeatures: registers vscode.languages.* providers and answers
// the renderer's $provideX RPC calls by invoking them against the synced docs.

import * as dto from "../common/dto";
import { IRPCProtocol } from "../common/proxyIdentifier";
import {
  ExtHostLanguageFeaturesShape,
  MainContext,
  MainThreadLanguageFeaturesShape,
} from "../common/protocol";
import { ExtHostCommands } from "./extHostCommands";
import { ExtHostDocuments } from "./extHostDocuments";
import * as conv from "./converters";
import * as types from "./types-impl";

const NONE = new types.CancellationTokenSource().token;

interface DocumentSelectorLike {
  language?: string;
  scheme?: string;
  pattern?: string;
}
type DocumentSelector = string | DocumentSelectorLike | (string | DocumentSelectorLike)[];

function selectorToLanguages(selector: DocumentSelector): string[] {
  const arr = Array.isArray(selector) ? selector : [selector];
  return arr.map((s) => (typeof s === "string" ? s : s.language ?? "*")).filter(Boolean);
}

export class ExtHostLanguageFeatures implements ExtHostLanguageFeaturesShape {
  private readonly proxy: MainThreadLanguageFeaturesShape;
  private nextHandle = 0;
  private readonly providers = new Map<number, unknown>();
  private readonly workspaceSymbolProviders = new Map<number, any>();

  constructor(
    rpc: IRPCProtocol,
    private readonly documents: ExtHostDocuments,
    private readonly commands: ExtHostCommands,
  ) {
    this.proxy = rpc.getProxy(MainContext.MainThreadLanguageFeatures);
  }

  private register(provider: unknown): number {
    const handle = this.nextHandle++;
    this.providers.set(handle, provider);
    return handle;
  }

  private disposable(handle: number): types.Disposable {
    return new types.Disposable(() => {
      this.providers.delete(handle);
      this.proxy.$unregister(handle);
    });
  }

  private docFor(uri: dto.UriComponents) {
    const doc = this.documents.getDocument(uri);
    if (!doc) throw new Error(`document not open: ${uri.path}`);
    return doc;
  }

  // ── registration API (called by apiFactory) ──────────────────────────────

  registerCompletionItemProvider(selector: DocumentSelector, provider: any, triggerCharacters: string[]): types.Disposable {
    const handle = this.register(provider);
    this.proxy.$registerCompletionSupport(handle, selectorToLanguages(selector), triggerCharacters);
    return this.disposable(handle);
  }
  registerHoverProvider(selector: DocumentSelector, provider: any): types.Disposable {
    const handle = this.register(provider);
    this.proxy.$registerHoverProvider(handle, selectorToLanguages(selector));
    return this.disposable(handle);
  }
  registerDefinitionProvider(selector: DocumentSelector, provider: any): types.Disposable {
    const handle = this.register(provider);
    this.proxy.$registerDefinitionProvider(handle, selectorToLanguages(selector));
    return this.disposable(handle);
  }
  registerReferenceProvider(selector: DocumentSelector, provider: any): types.Disposable {
    const handle = this.register(provider);
    this.proxy.$registerReferenceProvider(handle, selectorToLanguages(selector));
    return this.disposable(handle);
  }
  registerDocumentHighlightProvider(selector: DocumentSelector, provider: any): types.Disposable {
    const handle = this.register(provider);
    this.proxy.$registerDocumentHighlightProvider(handle, selectorToLanguages(selector));
    return this.disposable(handle);
  }
  registerDocumentSymbolProvider(selector: DocumentSelector, provider: any): types.Disposable {
    const handle = this.register(provider);
    this.proxy.$registerDocumentSymbolProvider(handle, selectorToLanguages(selector));
    return this.disposable(handle);
  }
  registerDocumentFormattingEditProvider(selector: DocumentSelector, provider: any): types.Disposable {
    const handle = this.register(provider);
    this.proxy.$registerFormattingProvider(handle, selectorToLanguages(selector));
    return this.disposable(handle);
  }
  registerCodeActionsProvider(selector: DocumentSelector, provider: any): types.Disposable {
    const handle = this.register(provider);
    this.proxy.$registerCodeActionProvider(handle, selectorToLanguages(selector));
    return this.disposable(handle);
  }
  registerSignatureHelpProvider(selector: DocumentSelector, provider: any, triggerCharacters: string[]): types.Disposable {
    const handle = this.register(provider);
    this.proxy.$registerSignatureHelpProvider(handle, selectorToLanguages(selector), triggerCharacters);
    return this.disposable(handle);
  }
  registerTypeDefinitionProvider(selector: DocumentSelector, provider: any): types.Disposable {
    const handle = this.register(provider);
    this.proxy.$registerTypeDefinitionProvider(handle, selectorToLanguages(selector));
    return this.disposable(handle);
  }
  registerImplementationProvider(selector: DocumentSelector, provider: any): types.Disposable {
    const handle = this.register(provider);
    this.proxy.$registerImplementationProvider(handle, selectorToLanguages(selector));
    return this.disposable(handle);
  }
  registerRenameProvider(selector: DocumentSelector, provider: any): types.Disposable {
    const handle = this.register(provider);
    this.proxy.$registerRenameProvider(handle, selectorToLanguages(selector));
    return this.disposable(handle);
  }
  registerFoldingRangeProvider(selector: DocumentSelector, provider: any): types.Disposable {
    const handle = this.register(provider);
    this.proxy.$registerFoldingRangeProvider(handle, selectorToLanguages(selector));
    return this.disposable(handle);
  }
  registerCodeLensProvider(selector: DocumentSelector, provider: any): types.Disposable {
    const handle = this.register(provider);
    this.proxy.$registerCodeLensProvider(handle, selectorToLanguages(selector));
    return this.disposable(handle);
  }
  registerDocumentLinkProvider(selector: DocumentSelector, provider: any): types.Disposable {
    const handle = this.register(provider);
    this.proxy.$registerDocumentLinkProvider(handle, selectorToLanguages(selector));
    return this.disposable(handle);
  }
  registerDocumentRangeFormattingEditProvider(selector: DocumentSelector, provider: any): types.Disposable {
    const handle = this.register(provider);
    this.proxy.$registerDocumentRangeFormattingProvider(handle, selectorToLanguages(selector));
    return this.disposable(handle);
  }
  registerDocumentSemanticTokensProvider(
    selector: DocumentSelector,
    provider: any,
    legend: { tokenTypes: string[]; tokenModifiers: string[] },
  ): types.Disposable {
    const handle = this.register(provider);
    this.proxy.$registerDocumentSemanticTokensProvider(handle, selectorToLanguages(selector), {
      tokenTypes: [...(legend?.tokenTypes ?? [])],
      tokenModifiers: [...(legend?.tokenModifiers ?? [])],
    });
    return this.disposable(handle);
  }
  registerInlayHintsProvider(selector: DocumentSelector, provider: any): types.Disposable {
    const handle = this.register(provider);
    this.proxy.$registerInlayHintsProvider(handle, selectorToLanguages(selector));
    return this.disposable(handle);
  }
  registerColorProvider(selector: DocumentSelector, provider: any): types.Disposable {
    const handle = this.register(provider);
    this.proxy.$registerColorProvider(handle, selectorToLanguages(selector));
    return this.disposable(handle);
  }
  registerOnTypeFormattingEditProvider(
    selector: DocumentSelector,
    provider: any,
    firstTriggerCharacter: string,
    moreTriggerCharacters: string[] = [],
  ): types.Disposable {
    const handle = this.register(provider);
    const triggers = [firstTriggerCharacter, ...moreTriggerCharacters].filter(Boolean);
    this.proxy.$registerOnTypeFormattingProvider(handle, selectorToLanguages(selector), triggers);
    return this.disposable(handle);
  }
  registerWorkspaceSymbolProvider(provider: any): types.Disposable {
    const handle = this.nextHandle++;
    this.workspaceSymbolProviders.set(handle, provider);
    return new types.Disposable(() => {
      this.workspaceSymbolProviders.delete(handle);
    });
  }
  setLanguageConfiguration(languageId: string, configuration: Record<string, unknown>): types.Disposable {
    const handle = this.nextHandle++;
    const serialized = serializeLanguageConfig(configuration);
    this.proxy.$setLanguageConfiguration(handle, languageId, serialized);
    return this.disposable(handle);
  }

  // ── RPC: provider invocation ──────────────────────────────────────────────

  async $provideCompletionItems(handle: number, uri: dto.UriComponents, position: dto.IPosition, triggerCharacter?: string): Promise<dto.CompletionListDto | undefined> {
    const provider = this.providers.get(handle) as any;
    if (!provider?.provideCompletionItems) return undefined;
    const doc = this.docFor(uri);
    const ctx = { triggerKind: triggerCharacter ? 1 : 0, triggerCharacter };
    const result = await provider.provideCompletionItems(doc, conv.toPosition(position), NONE, ctx);
    if (!result) return undefined;
    const items = Array.isArray(result) ? result : result.items;
    const isIncomplete = Array.isArray(result) ? false : !!result.isIncomplete;
    return { isIncomplete, items: items.map((i: types.CompletionItem) => conv.fromCompletionItem(i)) };
  }

  async $provideHover(handle: number, uri: dto.UriComponents, position: dto.IPosition): Promise<dto.HoverDto | undefined> {
    const provider = this.providers.get(handle) as any;
    if (!provider?.provideHover) return undefined;
    const result = await provider.provideHover(this.docFor(uri), conv.toPosition(position), NONE);
    return result ? conv.fromHover(result) : undefined;
  }

  async $provideDefinition(handle: number, uri: dto.UriComponents, position: dto.IPosition): Promise<dto.LocationDto[] | undefined> {
    const provider = this.providers.get(handle) as any;
    if (!provider?.provideDefinition) return undefined;
    const result = await provider.provideDefinition(this.docFor(uri), conv.toPosition(position), NONE);
    return normalizeLocations(result);
  }

  async $provideReferences(handle: number, uri: dto.UriComponents, position: dto.IPosition): Promise<dto.LocationDto[] | undefined> {
    const provider = this.providers.get(handle) as any;
    if (!provider?.provideReferences) return undefined;
    const result = await provider.provideReferences(this.docFor(uri), conv.toPosition(position), { includeDeclaration: true }, NONE);
    return normalizeLocations(result);
  }

  async $provideDocumentHighlights(handle: number, uri: dto.UriComponents, position: dto.IPosition): Promise<dto.DocumentHighlightDto[] | undefined> {
    const provider = this.providers.get(handle) as any;
    if (!provider?.provideDocumentHighlights) return undefined;
    const result = await provider.provideDocumentHighlights(this.docFor(uri), conv.toPosition(position), NONE);
    if (!result) return undefined;
    return result.map((h: any) => ({ range: conv.fromRange(h.range), kind: h.kind }));
  }

  async $provideDocumentSymbols(handle: number, uri: dto.UriComponents): Promise<dto.DocumentSymbolDto[] | undefined> {
    const provider = this.providers.get(handle) as any;
    if (!provider?.provideDocumentSymbols) return undefined;
    const result = await provider.provideDocumentSymbols(this.docFor(uri), NONE);
    if (!result) return undefined;
    return result.map((s: types.DocumentSymbol) => conv.fromDocumentSymbol(s));
  }

  async $provideDocumentFormattingEdits(handle: number, uri: dto.UriComponents): Promise<dto.TextEditDto[] | undefined> {
    const provider = this.providers.get(handle) as any;
    if (!provider?.provideDocumentFormattingEdits) return undefined;
    const opts = { tabSize: 2, insertSpaces: true };
    const result = await provider.provideDocumentFormattingEdits(this.docFor(uri), opts, NONE);
    if (!result) return undefined;
    return result.map((e: types.TextEdit) => conv.fromTextEdit(e));
  }

  async $provideCodeActions(handle: number, uri: dto.UriComponents, range: dto.IRange): Promise<dto.CodeActionDto[] | undefined> {
    const provider = this.providers.get(handle) as any;
    if (!provider?.provideCodeActions) return undefined;
    const ctx = { diagnostics: [], only: undefined, triggerKind: 1 };
    const result = await provider.provideCodeActions(this.docFor(uri), conv.toRange(range), ctx, NONE);
    if (!result) return undefined;
    return result
      .map((a: any) => (a instanceof types.CodeAction ? conv.fromCodeAction(a) : a.command ? conv.fromCodeAction(Object.assign(new types.CodeAction(a.title), a)) : undefined))
      .filter(Boolean);
  }

  async $provideSignatureHelp(handle: number, uri: dto.UriComponents, position: dto.IPosition): Promise<dto.SignatureHelpDto | undefined> {
    const provider = this.providers.get(handle) as any;
    if (!provider?.provideSignatureHelp) return undefined;
    const ctx = { triggerKind: 1, isRetrigger: false };
    const result = await provider.provideSignatureHelp(this.docFor(uri), conv.toPosition(position), NONE, ctx);
    return result ? conv.fromSignatureHelp(result) : undefined;
  }

  async $provideTypeDefinition(handle: number, uri: dto.UriComponents, position: dto.IPosition): Promise<dto.LocationDto[] | undefined> {
    const provider = this.providers.get(handle) as any;
    if (!provider?.provideTypeDefinition) return undefined;
    return normalizeLocations(await provider.provideTypeDefinition(this.docFor(uri), conv.toPosition(position), NONE));
  }

  async $provideImplementation(handle: number, uri: dto.UriComponents, position: dto.IPosition): Promise<dto.LocationDto[] | undefined> {
    const provider = this.providers.get(handle) as any;
    if (!provider?.provideImplementation) return undefined;
    return normalizeLocations(await provider.provideImplementation(this.docFor(uri), conv.toPosition(position), NONE));
  }

  async $provideRenameEdits(
    handle: number,
    uri: dto.UriComponents,
    position: dto.IPosition,
    newName: string,
  ): Promise<dto.WorkspaceEditDto | undefined> {
    const provider = this.providers.get(handle) as any;
    if (!provider?.provideRenameEdits) return undefined;
    const result = await provider.provideRenameEdits(this.docFor(uri), conv.toPosition(position), newName, NONE);
    return result ? conv.fromWorkspaceEdit(result) : undefined;
  }

  async $resolveRenameLocation(
    handle: number,
    uri: dto.UriComponents,
    position: dto.IPosition,
  ): Promise<{ range: dto.IRange; placeholder: string } | undefined> {
    const provider = this.providers.get(handle) as any;
    if (!provider?.prepareRename) return undefined;
    const result = await provider.prepareRename(this.docFor(uri), conv.toPosition(position), NONE);
    if (!result) return undefined;
    if (result.range) {
      return { range: conv.fromRange(result.range), placeholder: result.placeholder ?? "" };
    }
    return { range: conv.fromRange(result), placeholder: "" };
  }

  async $provideFoldingRanges(
    handle: number,
    uri: dto.UriComponents,
  ): Promise<Array<{ start: number; end: number; kind?: number }> | undefined> {
    const provider = this.providers.get(handle) as any;
    if (!provider?.provideFoldingRanges) return undefined;
    const result = await provider.provideFoldingRanges(this.docFor(uri), {}, NONE);
    if (!result) return undefined;
    return result.map((r: any) => ({
      start: r.start,
      end: r.end,
      kind: typeof r.kind === "number" ? r.kind : r.kind?.value,
    }));
  }

  async $provideCodeLenses(
    handle: number,
    uri: dto.UriComponents,
  ): Promise<Array<{ range: dto.IRange; command?: dto.CommandDto }> | undefined> {
    const provider = this.providers.get(handle) as any;
    if (!provider?.provideCodeLenses) return undefined;
    const result = await provider.provideCodeLenses(this.docFor(uri), NONE);
    if (!result) return undefined;
    return result.map((l: any) => ({
      range: conv.fromRange(l.range),
      command: l.command
        ? { id: l.command.command ?? l.command.id, title: l.command.title, arguments: l.command.arguments }
        : undefined,
    }));
  }

  async $provideDocumentLinks(
    handle: number,
    uri: dto.UriComponents,
  ): Promise<Array<{ range: dto.IRange; target?: string; tooltip?: string }> | undefined> {
    const provider = this.providers.get(handle) as any;
    if (!provider?.provideDocumentLinks) return undefined;
    const result = await provider.provideDocumentLinks(this.docFor(uri), NONE);
    if (!result) return undefined;
    return result.map((l: any) => ({
      range: conv.fromRange(l.range),
      target: l.target?.toString?.() ?? (typeof l.target === "string" ? l.target : undefined),
      tooltip: l.tooltip,
    }));
  }

  async $provideDocumentRangeFormattingEdits(
    handle: number,
    uri: dto.UriComponents,
    range: dto.IRange,
  ): Promise<dto.TextEditDto[] | undefined> {
    const provider = this.providers.get(handle) as any;
    if (!provider?.provideDocumentRangeFormattingEdits) return undefined;
    const opts = { tabSize: 2, insertSpaces: true };
    const result = await provider.provideDocumentRangeFormattingEdits(
      this.docFor(uri),
      conv.toRange(range),
      opts,
      NONE,
    );
    if (!result) return undefined;
    return result.map((e: types.TextEdit) => conv.fromTextEdit(e));
  }

  async $provideDocumentSemanticTokens(
    handle: number,
    uri: dto.UriComponents,
  ): Promise<{ resultId?: string; data: number[] } | undefined> {
    const provider = this.providers.get(handle) as any;
    if (!provider) return undefined;
    const doc = this.docFor(uri);
    const res =
      typeof provider.provideDocumentSemanticTokens === "function"
        ? await provider.provideDocumentSemanticTokens(doc, NONE)
        : typeof provider.provideDocumentRangeSemanticTokens === "function"
          ? await provider.provideDocumentRangeSemanticTokens(
              doc,
              new types.Range(0, 0, Math.max(0, doc.lineCount - 1), 1_000_000),
              NONE,
            )
          : undefined;
    if (!res?.data) return undefined;
    return {
      resultId: res.resultId,
      data: Array.from(res.data as ArrayLike<number>),
    };
  }

  async $provideInlayHints(
    handle: number,
    uri: dto.UriComponents,
    range: dto.IRange,
  ): Promise<
    | Array<{
        position: dto.IPosition;
        label: string;
        kind?: number;
        tooltip?: string;
        paddingLeft?: boolean;
        paddingRight?: boolean;
      }>
    | undefined
  > {
    const provider = this.providers.get(handle) as any;
    if (!provider?.provideInlayHints) return undefined;
    const result = await provider.provideInlayHints(this.docFor(uri), conv.toRange(range), NONE);
    if (!result) return undefined;
    return result.map((h: any) => ({
      position: conv.fromPosition(h.position),
      label:
        typeof h.label === "string"
          ? h.label
          : Array.isArray(h.label)
            ? h.label.map((p: any) => p?.value ?? "").join("")
            : String(h.label ?? ""),
      kind: typeof h.kind === "number" ? h.kind : undefined,
      tooltip: typeof h.tooltip === "string" ? h.tooltip : h.tooltip?.value,
      paddingLeft: Boolean(h.paddingLeft),
      paddingRight: Boolean(h.paddingRight),
    }));
  }

  async $provideDocumentColors(
    handle: number,
    uri: dto.UriComponents,
  ): Promise<Array<{ range: dto.IRange; color: { red: number; green: number; blue: number; alpha: number } }> | undefined> {
    const provider = this.providers.get(handle) as any;
    if (!provider?.provideDocumentColors) return undefined;
    const result = await provider.provideDocumentColors(this.docFor(uri), NONE);
    if (!result) return undefined;
    return result.map((c: any) => ({
      range: conv.fromRange(c.range),
      color: {
        red: c.color?.red ?? 0,
        green: c.color?.green ?? 0,
        blue: c.color?.blue ?? 0,
        alpha: c.color?.alpha ?? 1,
      },
    }));
  }

  async $provideColorPresentations(
    handle: number,
    uri: dto.UriComponents,
    color: { red: number; green: number; blue: number; alpha: number },
    range: dto.IRange,
  ): Promise<Array<{ label: string; textEdit?: dto.TextEditDto }> | undefined> {
    const provider = this.providers.get(handle) as any;
    if (!provider?.provideColorPresentations) return undefined;
    const result = await provider.provideColorPresentations(
      color,
      { document: this.docFor(uri), range: conv.toRange(range) },
      NONE,
    );
    if (!result) return undefined;
    return result.map((p: any) => ({
      label: String(p.label ?? ""),
      textEdit: p.textEdit ? conv.fromTextEdit(p.textEdit) : undefined,
    }));
  }

  async $provideOnTypeFormattingEdits(
    handle: number,
    uri: dto.UriComponents,
    position: dto.IPosition,
    ch: string,
  ): Promise<dto.TextEditDto[] | undefined> {
    const provider = this.providers.get(handle) as any;
    if (!provider?.provideOnTypeFormattingEdits) return undefined;
    const opts = { tabSize: 2, insertSpaces: true };
    const result = await provider.provideOnTypeFormattingEdits(
      this.docFor(uri),
      conv.toPosition(position),
      ch,
      opts,
      NONE,
    );
    if (!result) return undefined;
    return result.map((e: types.TextEdit) => conv.fromTextEdit(e));
  }

  async $provideWorkspaceSymbols(
    query: string,
  ): Promise<Array<{ name: string; kind: number; containerName?: string; location: dto.LocationDto }>> {
    const out: Array<{ name: string; kind: number; containerName?: string; location: dto.LocationDto }> = [];
    for (const provider of this.workspaceSymbolProviders.values()) {
      if (!provider?.provideWorkspaceSymbols) continue;
      try {
        const res = await provider.provideWorkspaceSymbols(query, NONE);
        if (!Array.isArray(res)) continue;
        for (const sym of res) {
          if (!sym?.location?.uri || !sym?.location?.range) continue;
          out.push({
            name: String(sym.name ?? ""),
            kind: typeof sym.kind === "number" ? sym.kind : 0,
            containerName: sym.containerName,
            location: {
              uri: sym.location.uri.toJSON(),
              range: conv.fromRange(sym.location.range),
            },
          });
        }
      } catch {
        /* ignore failing provider */
      }
    }
    return out;
  }
}

function serializeLanguageConfig(conf: Record<string, unknown>): Record<string, unknown> {
  const serializeVal = (v: unknown): unknown => {
    if (v instanceof RegExp) return v.source;
    if (Array.isArray(v)) return v.map(serializeVal);
    if (v && typeof v === "object") {
      const obj: Record<string, unknown> = {};
      for (const [k, val] of Object.entries(v)) obj[k] = serializeVal(val);
      return obj;
    }
    return v;
  };
  return serializeVal(conf) as Record<string, unknown>;
}

function normalizeLocations(result: unknown): dto.LocationDto[] | undefined {
  if (!result) return undefined;
  const arr = Array.isArray(result) ? result : [result];
  return arr
    .map((l: any) => {
      if (l instanceof types.Location) return conv.fromLocation(l);
      if (l.targetUri && l.targetRange) return { uri: l.targetUri.toJSON(), range: conv.fromRange(l.targetRange) };
      return undefined;
    })
    .filter(Boolean) as dto.LocationDto[];
}
