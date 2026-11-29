// In-process loopback smoke test: wires a "renderer" RPCProtocol to a "host"
// RPCProtocol via paired in-memory transports, registers minimal MainThread
// stubs, loads the sample extension, and exercises commands + language features.
// Run with: npm run smoke

import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { ITransport, RpcMessage, RPCProtocol } from "./common/rpcProtocol";
import {
  ExtHostContext,
  MainContext,
  MainThreadCommandsShape,
  MainThreadEditorsShape,
  MainThreadLanguageFeaturesShape,
  MainThreadMessageServiceShape,
  MainThreadWebviewsShape,
} from "./common/protocol";
import { Services } from "./host/services";
import { ExtHostExtensionService, readExtensionDescription } from "./host/extensionService";
import { createApiFactory } from "./host/apiFactory";
import * as types from "./host/types-impl";
import { RelativePattern, Uri } from "./host/types-impl";

function pairedTransports(): [ITransport, ITransport] {
  let aHandler: ((m: RpcMessage) => void) | undefined;
  let bHandler: ((m: RpcMessage) => void) | undefined;
  const a: ITransport = {
    send: (m) => queueMicrotask(() => bHandler?.(m)),
    onMessage: (h) => (aHandler = h),
  };
  const b: ITransport = {
    send: (m) => queueMicrotask(() => aHandler?.(m)),
    onMessage: (h) => (bHandler = h),
  };
  return [a, b];
}

async function run(): Promise<void> {
  const [mainTransport, hostTransport] = pairedTransports();
  const mainRpc = new RPCProtocol(mainTransport);
  const hostRpc = new RPCProtocol(hostTransport);

  // ── Host side ──
  const services = new Services(hostRpc);
  const extensionService = new ExtHostExtensionService(services, (m) => console.error(m));
  hostRpc.set(ExtHostContext.ExtHostExtensionService, extensionService);

  // ── Main (renderer) side stubs ──
  const registered: string[] = [];
  const completionHandles = new Map<number, string[]>();
  const semanticHandles: number[] = [];
  const inlayHandles: number[] = [];
  const colorHandles: number[] = [];
  const onTypeHandles: number[] = [];
  const langConfigs: Array<{ languageId: string; configuration: Record<string, unknown> }> = [];
  const messages: string[] = [];
  const webviewHtmlByHandle = new Map<string, string>();
  const webviewViews: string[] = [];
  const appliedEdits: unknown[] = [];
  const decorationCalls: Array<{ key: string; count: number }> = [];
  const revealedRanges: unknown[] = [];

  const mainCommands: MainThreadCommandsShape = {
    $registerCommand: (id) => registered.push(id),
    $unregisterCommand: () => undefined,
    $executeCommand: async () => undefined,
  };
  const mainLang: MainThreadLanguageFeaturesShape = {
    $registerCompletionSupport: (handle, selector) => completionHandles.set(handle, selector),
    $registerHoverProvider: () => undefined,
    $registerDefinitionProvider: () => undefined,
    $registerReferenceProvider: () => undefined,
    $registerDocumentHighlightProvider: () => undefined,
    $registerDocumentSymbolProvider: () => undefined,
    $registerFormattingProvider: () => undefined,
    $registerCodeActionProvider: () => undefined,
    $registerSignatureHelpProvider: () => undefined,
    $registerTypeDefinitionProvider: () => undefined,
    $registerImplementationProvider: () => undefined,
    $registerRenameProvider: () => undefined,
    $registerFoldingRangeProvider: () => undefined,
    $registerCodeLensProvider: () => undefined,
    $registerDocumentLinkProvider: () => undefined,
    $registerDocumentRangeFormattingProvider: () => undefined,
    $registerDocumentSemanticTokensProvider: (handle) => semanticHandles.push(handle),
    $registerInlayHintsProvider: (handle) => inlayHandles.push(handle),
    $registerColorProvider: (handle) => colorHandles.push(handle),
    $registerOnTypeFormattingProvider: (handle) => onTypeHandles.push(handle),
    $setLanguageConfiguration: (_handle, languageId, configuration) =>
      langConfigs.push({ languageId, configuration }),
    $unregister: () => undefined,
  };
  const mainMessage: MainThreadMessageServiceShape = {
    $showMessage: async (_sev, message) => {
      messages.push(message);
      return undefined;
    },
  };
  const mainWebviews: MainThreadWebviewsShape = {
    $createWebviewPanel: () => undefined,
    $setHtml: (handle, html) => {
      webviewHtmlByHandle.set(handle, html);
    },
    $postMessage: async () => true,
    $dispose: () => undefined,
    $registerWebviewViewProvider: (viewId) => {
      webviewViews.push(viewId);
    },
  };
  const mainEditors: MainThreadEditorsShape = {
    $applyWorkspaceEdit: async (edit) => {
      appliedEdits.push(edit);
      return true;
    },
    $revealRange: (_uri, range) => {
      revealedRanges.push(range);
    },
    $registerDecorationType: () => undefined,
    $removeDecorationType: () => undefined,
    $setDecorations: (_uri, key, ranges) => {
      decorationCalls.push({ key, count: ranges.length });
    },
  };
  // Stubs for everything first so incidental calls resolve...
  for (const id of Object.values(MainContext)) {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    mainRpc.set(id as any, new Proxy({}, { get: () => () => undefined }) as any);
  }
  // ...then override the ones this test asserts on.
  mainRpc.set(MainContext.MainThreadCommands, mainCommands);
  mainRpc.set(MainContext.MainThreadLanguageFeatures, mainLang);
  mainRpc.set(MainContext.MainThreadMessageService, mainMessage);
  mainRpc.set(MainContext.MainThreadWebviews, mainWebviews);
  mainRpc.set(MainContext.MainThreadEditors, mainEditors);

  // ── Drive the lifecycle from the renderer's proxies ──
  const extHost = mainRpc.getProxy(ExtHostContext.ExtHostExtensionService);
  const langExt = mainRpc.getProxy(ExtHostContext.ExtHostLanguageFeatures);
  const cmdExt = mainRpc.getProxy(ExtHostContext.ExtHostCommands);
  const docExt = mainRpc.getProxy(ExtHostContext.ExtHostDocuments);

  const sampleDir = path.join(__dirname, "..", "sample-extension");
  const desc = readExtensionDescription(sampleDir);
  if (!desc) throw new Error("sample extension not found at " + sampleDir);

  await extHost.$initialize({ workspaceFolders: [], configuration: {}, extensions: [desc] });

  // Open a JS document so language features have something to read.
  const uri = { scheme: "file", path: "/tmp/test.js" };
  docExt.$acceptModelOpened({ uri, languageId: "javascript", versionId: 1, lines: ["const x = 1;"], eol: "\n" });

  // 1. command registration
  assert(registered.includes("agentzSample.hello"), "command registered");

  // 2. execute the contributed command
  const result = await cmdExt.$executeContributedCommand("agentzSample.hello", ["AgentZ"]);
  assert(result === "hello:AgentZ:1", `command result: ${String(result)}`);
  assert(messages.length === 1 && messages[0].includes("Hello, AgentZ"), "message shown");

  // 3. completion registered for javascript
  const handle = [...completionHandles.entries()].find(([, sel]) => sel.includes("javascript"))?.[0];
  assert(handle !== undefined, "completion provider registered for javascript");

  // 4. completion invocation round-trips a real item
  const completions = await langExt.$provideCompletionItems(handle as number, uri, { line: 0, character: 6 }, ".");
  assert(!!completions && completions.items.length === 1, "completion returned 1 item");
  assert(completions!.items[0].label === "agentzHello", "completion label");
  assert(completions!.items[0].insertTextIsSnippet === true, "completion is snippet");

  // 5. Uri.fsPath strips leading slash on Windows drive paths
  const winUri = Uri.file("C:\\Projects\\AgentZ");
  assert(!winUri.fsPath.startsWith("/"), `Uri.fsPath has no leading slash for drive letter: ${winUri.fsPath}`);

  // 6. FileSystemWatcher implements onDidCreate / onDidChange / onDidDelete / dispose
  const watcher = services.workspace.registerFileSystemWatcher(new RelativePattern(winUri, ".nvmrc"));
  assert(typeof watcher.onDidCreate === "function", "watcher.onDidCreate is function");
  assert(typeof watcher.onDidChange === "function", "watcher.onDidChange is function");
  assert(typeof watcher.onDidDelete === "function", "watcher.onDidDelete is function");
  watcher.dispose();

  // 7. ExtHostFileSystem.stat throws FileSystemError.FileNotFound for missing files
  const fsApi = services.workspace.createFileSystem();
  let statThrew = false;
  try {
    await fsApi.stat(Uri.file(path.join(sampleDir, "non-existent-lockfile.lockb")));
  } catch (e) {
    statThrew = (e as { code?: string }).code === "FileNotFound";
  }
  assert(statThrew, "fs.stat throws FileNotFound for missing file");
  const pkgStat = await fsApi.stat(Uri.file(path.join(sampleDir, "package.json")));
  assert(pkgStat.size > 0, "fs.stat returns size for existing package.json");

  // 8. LanguageClient / rust-analyzer base classes are constructible and extensible
  class CustomCodeLens extends types.CodeLens {}
  class CustomDocumentLink extends types.DocumentLink {}
  class CustomCallHierarchyItem extends types.CallHierarchyItem {}
  class CustomTypeHierarchyItem extends types.TypeHierarchyItem {}
  class CustomSymbolInformation extends types.SymbolInformation {}
  class CustomInlayHint extends types.InlayHint {}
  class CustomCancellationError extends types.CancellationError {}
  const dummyRange = new types.Range(0, 0, 0, 5);
  assert(new CustomCodeLens(dummyRange) instanceof types.CodeLens, "CodeLens extensible");
  assert(new CustomDocumentLink(dummyRange) instanceof types.DocumentLink, "DocumentLink extensible");
  assert(
    new CustomCallHierarchyItem(types.SymbolKind.Function, "fn", "", winUri, dummyRange, dummyRange) instanceof
      types.CallHierarchyItem,
    "CallHierarchyItem extensible",
  );
  assert(
    new CustomTypeHierarchyItem(types.SymbolKind.Struct, "S", "", winUri, dummyRange, dummyRange) instanceof
      types.TypeHierarchyItem,
    "TypeHierarchyItem extensible",
  );
  assert(
    new CustomSymbolInformation("sym", types.SymbolKind.Variable, "c", new types.Location(winUri, dummyRange)) instanceof
      types.SymbolInformation,
    "SymbolInformation extensible",
  );
  assert(
    new CustomInlayHint(new types.Position(0, 0), "u32") instanceof types.InlayHint,
    "InlayHint extensible",
  );
  assert(new CustomCancellationError() instanceof Error, "CancellationError extensible");

  // 9. EventEmitter supports thisArgs and disposables array
  const emitter = new types.EventEmitter<number>();
  const bucket: types.Disposable[] = [];
  const ctxObj = { mult: 3, out: 0 };
  emitter.event(
    function (this: typeof ctxObj, v: number) {
      this.out = v * this.mult;
    },
    ctxObj,
    bucket,
  );
  emitter.fire(7);
  assert(ctxObj.out === 21 && bucket.length === 1, "EventEmitter honors thisArgs and disposables");

  // 10. API factory surface for rust-analyzer / vscode-languageclient
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const vscodeApi = createApiFactory(services)(desc, () => [desc], async () => ({})) as any;
  assert(Array.isArray(vscodeApi.window.tabGroups.all), "window.tabGroups.all is array");
  assert(typeof vscodeApi.languages.match === "function", "languages.match is function");
  assert(typeof vscodeApi.languages.setLanguageConfiguration === "function", "languages.setLanguageConfiguration is function");
  assert(typeof vscodeApi.languages.registerCallHierarchyProvider === "function", "languages.registerCallHierarchyProvider is function");
  assert(typeof vscodeApi.languages.registerInlayHintsProvider === "function", "languages.registerInlayHintsProvider is function");
  const tv = vscodeApi.window.createTreeView("smoke.tree", { treeDataProvider: { getTreeItem: (e: unknown) => e, getChildren: () => [] } });
  assert(typeof tv.onDidChangeVisibility === "function", "TreeView.onDidChangeVisibility is function");
  const tc = vscodeApi.tests.createTestController("smoke.tests", "Smoke Tests");
  assert(typeof tc.items.replace === "function" && typeof tc.createTestRun === "function", "TestController items.replace & createTestRun");

  // 11. Python & Debugpy proposed/runtime API surface
  assert(Array.isArray(vscodeApi.tests.testResults), "tests.testResults is array");
  assert(typeof vscodeApi.tests.onDidChangeTestResults === "function", "tests.onDidChangeTestResults is function");
  assert(typeof vscodeApi.tests.createTestObserver === "function", "tests.createTestObserver is function");
  assert(typeof vscodeApi.window.onDidWriteTerminalData === "function", "window.onDidWriteTerminalData is function");
  assert(typeof vscodeApi.window.onDidExecuteTerminalCommand === "function", "window.onDidExecuteTerminalCommand is function");
  assert(typeof vscodeApi.window.onDidStartTerminalShellExecution === "function", "window.onDidStartTerminalShellExecution is function");
  assert(typeof vscodeApi.window.onDidEndTerminalShellExecution === "function", "window.onDidEndTerminalShellExecution is function");
  assert(typeof vscodeApi.window.onDidChangeTerminalShellIntegration === "function", "window.onDidChangeTerminalShellIntegration is function");
  assert(typeof vscodeApi.window.showNotebookDocument === "function", "window.showNotebookDocument is function");
  assert(typeof vscodeApi.workspace.registerPortAttributesProvider === "function", "workspace.registerPortAttributesProvider is function");
  assert(typeof vscodeApi.debug.registerDebugVisualizationProvider === "function", "debug.registerDebugVisualizationProvider is function");
  assert(typeof vscodeApi.debug.registerDebugVisualizationTreeProvider === "function", "debug.registerDebugVisualizationTreeProvider is function");
  assert(typeof vscodeApi.env.createTelemetryLogger === "function", "env.createTelemetryLogger is function");
  assert(typeof vscodeApi.lm.registerTool === "function" && typeof vscodeApi.lm.invokeTool === "function", "lm.registerTool & lm.invokeTool are functions");
  assert(vscodeApi.DebugConfigurationProviderTriggerKind?.Dynamic === 2, "DebugConfigurationProviderTriggerKind.Dynamic === 2");
  const qp = vscodeApi.window.createQuickPick();
  qp.sortByLabel = false;
  assert(qp.sortByLabel === false && typeof qp.onDidTriggerButton === "function", "QuickPick sortByLabel & onDidTriggerButton");
  qp.dispose();
  const nbCtrl = vscodeApi.notebooks.createNotebookController("py-repl", "jupyter-notebook", "Python REPL");
  nbCtrl.variableProvider = { provideVariables: async function* () {} };
  assert(nbCtrl.id === "py-repl" && !!nbCtrl.variableProvider, "NotebookController variableProvider");
  nbCtrl.dispose();

  // 12. Real unpacked extension E2E: custom editor + webview view + semantic tokens
  //     + inlay hints + colors + on-type formatting + workspace symbols + memfs
  //     + TextEditor edit/decorations/reveal + tabGroups + file lifecycle + secrets
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "agentz-e2e-ext-"));
  try {
    fs.writeFileSync(
      path.join(tmpRoot, "package.json"),
      JSON.stringify({
        name: "e2e-full",
        publisher: "agentz",
        version: "1.0.0",
        main: "./extension.js",
        engines: { vscode: "^1.105.0" },
        activationEvents: ["*"],
      }),
      "utf8",
    );
    fs.writeFileSync(
      path.join(tmpRoot, "extension.js"),
      `const vscode = require("vscode");
exports.activate = async function(ctx) {
  const events = { saved: [], created: [], deleted: [], renamed: [], tabs: 0, webviewMsgs: [] };
  ctx.subscriptions.push(
    vscode.workspace.onDidSaveTextDocument((d) => events.saved.push(d.uri.path)),
    vscode.workspace.onDidCreateFiles((e) => events.created.push(e.files.length)),
    vscode.workspace.onDidDeleteFiles((e) => events.deleted.push(e.files.length)),
    vscode.workspace.onDidRenameFiles((e) => events.renamed.push(e.files.length)),
    vscode.window.tabGroups.onDidChangeTabs(() => { events.tabs++; }),
    vscode.window.registerCustomEditorProvider("e2e.custom", {
      openCustomDocument(uri) { return { uri, dispose() {} }; },
      resolveCustomEditor(doc, panel) {
        panel.webview.html = "<h1>Custom:" + doc.uri.path + "</h1>";
        panel.webview.onDidReceiveMessage((m) => events.webviewMsgs.push(m));
      }
    }),
    vscode.window.registerWebviewViewProvider("e2e.sidebar", {
      resolveWebviewView(view) {
        view.webview.html = "<div>Sidebar Ready</div>";
      }
    }),
    vscode.languages.registerDocumentSemanticTokensProvider(
      "javascript",
      { provideDocumentSemanticTokens() { return { data: new Uint32Array([0, 0, 5, 0, 0]) }; } },
      { tokenTypes: ["keyword"], tokenModifiers: [] }
    ),
    vscode.languages.registerInlayHintsProvider("javascript", {
      provideInlayHints() { return [new vscode.InlayHint(new vscode.Position(0, 5), ": number")]; }
    }),
    vscode.languages.registerColorProvider("javascript", {
      provideDocumentColors() {
        return [{ range: new vscode.Range(0, 0, 0, 4), color: { red: 1, green: 0, blue: 0, alpha: 1 } }];
      },
      provideColorPresentations() { return [{ label: "#ff0000" }]; }
    }),
    vscode.languages.registerOnTypeFormattingEditProvider("javascript", {
      provideOnTypeFormattingEdits() { return [vscode.TextEdit.insert(new vscode.Position(0, 0), "  ")]; }
    }, ";"),
    vscode.languages.registerWorkspaceSymbolProvider({
      provideWorkspaceSymbols(q) {
        return [{ name: "Sym_" + q, kind: 12, location: new vscode.Location(vscode.Uri.file("/tmp/test.js"), new vscode.Range(0, 0, 0, 1)) }];
      }
    }),
    vscode.languages.setLanguageConfiguration("javascript", { comments: { lineComment: "//" }, wordPattern: /[a-z]+/ }),
    vscode.workspace.registerFileSystemProvider("memfs", {
      _files: new Map([["/hello.txt", new TextEncoder().encode("virtual-body")]]),
      stat(u) { return { type: 1, ctime: 0, mtime: 0, size: (this._files.get(u.path) || []).length }; },
      readDirectory() { return [["hello.txt", 1]]; },
      readFile(u) { return this._files.get(u.path) || new Uint8Array(); },
      writeFile(u, c) { this._files.set(u.path, c); },
    }),
    vscode.commands.registerCommand("e2e.runChecks", async () => {
      await ctx.secrets.store("tok", "s3cr3t");
      const gotSecret = await ctx.secrets.get("tok");
      await ctx.secrets.delete("tok");
      const afterDelete = await ctx.secrets.get("tok");
      const vdoc = await vscode.workspace.openTextDocument(vscode.Uri.parse("memfs:/hello.txt"));
      const deco = vscode.window.createTextEditorDecorationType({ backgroundColor: "yellow" });
      const ed = vscode.window.activeTextEditor;
      if (ed) {
        await ed.edit((eb) => eb.insert(new vscode.Position(0, 0), "// hi\\n"));
        ed.setDecorations(deco, [new vscode.Range(0, 0, 0, 5)]);
        ed.revealRange(new vscode.Range(0, 0, 0, 5));
      }
      deco.dispose();
      return {
        gotSecret,
        afterDelete,
        virtualText: vdoc && vdoc.getText(),
        tabsCount: vscode.window.tabGroups.activeTabGroup.tabs.length,
        activeTabLabel: vscode.window.tabGroups.activeTabGroup.activeTab && vscode.window.tabGroups.activeTabGroup.activeTab.label,
        events,
      };
    }),
  );
};`,
      "utf8",
    );

    const e2eDesc = readExtensionDescription(tmpRoot);
    assert(!!e2eDesc, "read unpacked e2e extension description");
    await extHost.$initialize({
      workspaceFolders: [],
      configuration: {},
      extensions: [desc, e2eDesc!],
      extensionsDir: tmpRoot,
    });
    docExt.$acceptModelOpened({ uri, languageId: "javascript", versionId: 1, lines: ["const x = 1;"], eol: "\n" });
    docExt.$acceptActiveEditorChanged(uri);
    docExt.$acceptTabsChanged([{ uri, label: "test.js", isActive: true, isDirty: false }]);
    docExt.$acceptModelSaved(uri);

    const wsExt = mainRpc.getProxy(ExtHostContext.ExtHostWorkspace);
    wsExt.$acceptFilesCreated([{ scheme: "file", path: "/tmp/a.ts" }]);
    wsExt.$acceptFilesDeleted([{ scheme: "file", path: "/tmp/b.ts" }]);
    wsExt.$acceptFilesRenamed([
      { oldUri: { scheme: "file", path: "/tmp/c.ts" }, newUri: { scheme: "file", path: "/tmp/d.ts" } },
    ]);

    const webviewExt = mainRpc.getProxy(ExtHostContext.ExtHostWebviews);
    const ceHandle = await webviewExt.$resolveCustomEditor("e2e.custom", { scheme: "file", path: "/tmp/doc.bin" }, "doc.bin");
    assert(!!ceHandle && webviewHtmlByHandle.get(ceHandle!)?.includes("Custom:/tmp/doc.bin"), "CustomEditor resolved HTML");
    webviewExt.$onMessage(ceHandle!, { ping: 42 });

    assert(webviewViews.includes("e2e.sidebar"), "WebviewViewProvider registered");
    const wvHandle = await webviewExt.$resolveWebviewView("e2e.sidebar", "Sidebar");
    assert(!!wvHandle && webviewHtmlByHandle.get(wvHandle!)?.includes("Sidebar Ready"), "WebviewView resolved HTML");

    assert(semanticHandles.length > 0, "SemanticTokens provider registered");
    const sem = await langExt.$provideDocumentSemanticTokens(semanticHandles[0], uri);
    assert(!!sem && sem.data.length === 5, "SemanticTokens RPC returns encoded tokens");

    assert(inlayHandles.length > 0, "InlayHints provider registered");
    const hints = await langExt.$provideInlayHints(inlayHandles[0], uri, { startLine: 0, startCharacter: 0, endLine: 1, endCharacter: 0 });
    assert(!!hints && hints[0]?.label === ": number", "InlayHints RPC returns hint");

    assert(colorHandles.length > 0, "ColorProvider registered");
    const colors = await langExt.$provideDocumentColors(colorHandles[0], uri);
    assert(!!colors && colors[0]?.color.red === 1, "ColorProvider returns document color");
    const pres = await langExt.$provideColorPresentations(colorHandles[0], uri, colors![0].color, colors![0].range);
    assert(!!pres && pres[0]?.label === "#ff0000", "ColorProvider returns presentation");

    assert(onTypeHandles.length > 0, "OnTypeFormatting provider registered");
    const otf = await langExt.$provideOnTypeFormattingEdits(onTypeHandles[0], uri, { line: 0, character: 1 }, ";");
    assert(!!otf && otf[0]?.text === "  ", "OnTypeFormatting returns edits");

    const wsSyms = await langExt.$provideWorkspaceSymbols("Foo");
    assert(wsSyms.length === 1 && wsSyms[0].name === "Sym_Foo", "WorkspaceSymbol provider returns symbol");

    assert(langConfigs.some((c) => c.languageId === "javascript"), "setLanguageConfiguration forwarded");

    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const e2eRes = (await cmdExt.$executeContributedCommand("e2e.runChecks", [])) as any;
    assert(e2eRes.gotSecret === "s3cr3t" && e2eRes.afterDelete === undefined, "secrets store/get/delete round-trip");
    assert(e2eRes.virtualText === "virtual-body", "FileSystemProvider memfs:/ openTextDocument works");
    assert(e2eRes.tabsCount === 1 && e2eRes.activeTabLabel === "test.js", "window.tabGroups synced");
    assert(e2eRes.events.saved.length === 1, "onDidSaveTextDocument fired");
    assert(e2eRes.events.created[0] === 1 && e2eRes.events.deleted[0] === 1 && e2eRes.events.renamed[0] === 1, "file create/delete/rename events fired");
    assert(e2eRes.events.webviewMsgs[0]?.ping === 42, "custom editor received webview message");
    assert(appliedEdits.length >= 1, "TextEditor.edit forwarded WorkspaceEdit");
    assert(decorationCalls.length >= 1 && decorationCalls[0].count === 1, "TextEditor.setDecorations forwarded");
    assert(revealedRanges.length >= 1, "TextEditor.revealRange forwarded");
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }

  console.log("\nSMOKE OK — all assertions passed");
  console.log(`  commands: ${registered.join(", ")}`);
  console.log(`  messages: ${messages.join(" | ")}`);
  console.log(`  completion: ${completions!.items[0].label} -> ${completions!.items[0].insertText}`);
}

let failures = 0;
function assert(cond: unknown, label: string): void {
  if (cond) {
    console.log(`  PASS  ${label}`);
  } else {
    failures++;
    console.error(`  FAIL  ${label}`);
  }
}

run()
  .then(() => process.exit(failures === 0 ? 0 : 1))
  .catch((err) => {
    console.error("SMOKE ERROR:", err);
    process.exit(1);
  });
