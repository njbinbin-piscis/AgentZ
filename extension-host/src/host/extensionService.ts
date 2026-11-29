// ExtHostExtensionService: scans installed extensions, intercepts
// require('vscode') to inject our API, and activates extensions by event.

import * as fs from "fs";
import * as path from "path";
import Module from "module";

import { ExtensionDescriptionDto } from "../common/dto";
import {
  CompatReportDto,
  ExtensionCompatDto,
  ExtHostExtensionServiceShape,
  HOST_VSCODE_VERSION,
  InitDataDto,
} from "../common/protocol";
import { Services } from "./services";
import { buildExtensionObject, createApiFactory, ExtensionContext, Memento } from "./apiFactory";
import { EventEmitter, Uri } from "./types-impl";
import { satisfies } from "./semver";

function extractConfigurationDefaults(contributes: unknown): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  if (!contributes || typeof contributes !== "object") return out;
  const rawConfig = (contributes as { configuration?: unknown }).configuration;
  const blocks = Array.isArray(rawConfig) ? rawConfig : rawConfig ? [rawConfig] : [];
  for (const block of blocks) {
    if (!block || typeof block !== "object") continue;
    const props = (block as { properties?: Record<string, unknown> }).properties;
    if (!props || typeof props !== "object") continue;
    for (const [key, schema] of Object.entries(props)) {
      if (schema && typeof schema === "object" && "default" in schema) {
        out[key] = (schema as { default: unknown }).default;
      }
    }
  }
  return out;
}

function workspaceContainsMatch(root: string, rawPattern: string): boolean {
  const cleanRel = rawPattern.replace(/^\*\*\/+/, "").replace(/^\.\/+/, "");
  if (!cleanRel) return false;
  if (!cleanRel.includes("*")) {
    try {
      if (fs.existsSync(path.join(root, cleanRel))) return true;
    } catch {
      // ignore
    }
    if (rawPattern.startsWith("**/")) {
      try {
        for (const entry of fs.readdirSync(root, { withFileTypes: true })) {
          if (entry.isDirectory() && entry.name !== "node_modules" && !entry.name.startsWith(".")) {
            if (fs.existsSync(path.join(root, entry.name, cleanRel))) return true;
          }
        }
      } catch {
        // ignore
      }
    }
    return false;
  }
  if (cleanRel.startsWith("*/") && !cleanRel.slice(2).includes("*")) {
    const subRel = cleanRel.slice(2);
    try {
      if (fs.existsSync(path.join(root, subRel))) return true;
      for (const entry of fs.readdirSync(root, { withFileTypes: true })) {
        if (entry.isDirectory() && entry.name !== "node_modules" && !entry.name.startsWith(".")) {
          if (fs.existsSync(path.join(root, entry.name, subRel))) return true;
        }
      }
    } catch {
      // ignore
    }
  }
  return false;
}

// Proposed API names this host actually implements. Anything an extension
// declares in `enabledApiProposals` outside this set is reported as unsupported.
const SUPPORTED_PROPOSALS = new Set<string>([
  "contribEditorContentMenu",
  "contribViewsWelcome",
  "quickPickSortByLabel",
  "quickPickItemTooltip",
  "testObserver",
  "terminalDataWriteEvent",
  "terminalExecuteCommandEvent",
  "terminalShellIntegration",
  "codeActionAI",
  "notebookReplDocument",
  "notebookVariableProvider",
  "portsAttributes",
  "debugVisualization",
]);

interface ActivatedExtension {
  description: ExtensionDescriptionDto;
  module?: { activate?: (ctx: ExtensionContext) => unknown; deactivate?: () => unknown };
  exports?: unknown;
  context: ExtensionContext;
}

export class ExtHostExtensionService implements ExtHostExtensionServiceShape {
  private readonly apiFactory: ReturnType<typeof createApiFactory>;
  private readonly registry = new Map<string, ExtensionDescriptionDto>();
  private readonly activated = new Map<string, Promise<ActivatedExtension>>();
  private readonly compat = new Map<string, ExtensionCompatDto>();
  private readonly logger: (msg: string) => void;

  constructor(private readonly services: Services, logger: (msg: string) => void) {
    this.apiFactory = createApiFactory(services);
    this.logger = logger;
    this.patchRequire();
  }

  register(descriptions: ExtensionDescriptionDto[]): void {
    const configDefaults: Record<string, unknown> = {};
    for (const d of descriptions) {
      if (d.extensionPath && (d.contributes === undefined || d.engines === undefined)) {
        const diskDesc = readExtensionDescription(d.extensionPath);
        if (diskDesc) {
          d.contributes ??= diskDesc.contributes;
          d.engines ??= diskDesc.engines;
          d.enabledApiProposals ??= diskDesc.enabledApiProposals;
          d.displayName ??= diskDesc.displayName;
          d.main ??= diskDesc.main;
          if (!d.activationEvents || d.activationEvents.length === 0) {
            d.activationEvents = diskDesc.activationEvents;
          }
        }
      }
      Object.assign(configDefaults, extractConfigurationDefaults(d.contributes));
      const events = new Set<string>(d.activationEvents ?? []);
      const contrib = d.contributes as Record<string, unknown> | undefined;
      if (contrib && typeof contrib === "object") {
        const cmds = contrib.commands;
        if (Array.isArray(cmds)) {
          for (const c of cmds) {
            if (c && typeof c === "object" && typeof (c as { command?: unknown }).command === "string") {
              events.add(`onCommand:${(c as { command: string }).command}`);
            }
          }
        }
        const langs = contrib.languages;
        if (Array.isArray(langs)) {
          for (const l of langs) {
            if (l && typeof l === "object" && typeof (l as { id?: unknown }).id === "string") {
              events.add(`onLanguage:${(l as { id: string }).id}`);
            }
          }
        }
        const views = contrib.views;
        if (views && typeof views === "object") {
          for (const viewList of Object.values(views as Record<string, unknown>)) {
            if (Array.isArray(viewList)) {
              for (const v of viewList) {
                if (v && typeof v === "object" && typeof (v as { id?: unknown }).id === "string") {
                  events.add(`onView:${(v as { id: string }).id}`);
                }
              }
            }
          }
        }
        const debuggers = contrib.debuggers;
        if (Array.isArray(debuggers)) {
          for (const dbg of debuggers) {
            if (dbg && typeof dbg === "object" && typeof (dbg as { type?: unknown }).type === "string") {
              events.add("onDebug");
              events.add("onDebugInitialConfigurations");
              events.add(`onDebugResolve:${(dbg as { type: string }).type}`);
            }
          }
        }
        const taskDefs = contrib.taskDefinitions;
        if (Array.isArray(taskDefs)) {
          for (const td of taskDefs) {
            if (td && typeof td === "object" && typeof (td as { type?: unknown }).type === "string") {
              events.add(`onTaskType:${(td as { type: string }).type}`);
            }
          }
        }
      }
      if (events.size === 0 && d.main) {
        events.add("onStartupFinished");
      }
      d.activationEvents = [...events];
      this.registry.set(d.id, d);
    }
    this.services.workspace.registerConfigurationDefaults(configDefaults);
  }

  private apiForExtension(description: ExtensionDescriptionDto): Record<string, unknown> {
    return this.apiFactory(
      description,
      () => [...this.registry.values()],
      (id: string) => this.activate(id).then((a) => a.exports),
    );
  }

  private notifyCompatUpdated(): void {
    void this.services.commands
      .executeCommand("_agentz.updateCompat", {
        hostVersion: HOST_VSCODE_VERSION,
        extensions: [...this.compat.values()],
      })
      .catch(() => undefined);
  }

  /** Evaluate engines.vscode + enabledApiProposals against this host. */
  private checkCompat(d: ExtensionDescriptionDto): ExtensionCompatDto {
    const enginesVscode = d.engines?.vscode;
    let softWarning: string | undefined;
    if (enginesVscode && enginesVscode !== "*") {
      if (!satisfies(HOST_VSCODE_VERSION, enginesVscode)) {
        softWarning = `requires VS Code ${enginesVscode}, host advertises ${HOST_VSCODE_VERSION} (soft-compat: activating anyway)`;
      }
    }
    const unsupported = (d.enabledApiProposals ?? []).filter((p) => !SUPPORTED_PROPOSALS.has(p));
    // Only unsupported proposed APIs hard-block activation. Version skew is a warning.
    const compatible = unsupported.length === 0;
    const reason = unsupported.length
      ? `unsupported proposed API: ${unsupported.join(", ")}`
      : softWarning;
    return {
      id: d.id,
      displayName: d.displayName,
      version: d.version,
      enginesVscode,
      compatible,
      reason,
      softWarning,
      unsupportedProposals: unsupported.length ? unsupported : undefined,
      activated: compatible && !d.main,
    };
  }

  // Make require('vscode') resolve to our API object for the extension whose
  // code is currently executing (tracked via the loaded module path).
  private patchRequire(): void {
    const self = this;
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const originalLoad = (Module as any)._load;
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    (Module as any)._load = function (request: string, parent: any, isMain: boolean) {
      if (request === "vscode") {
        const description = self.findOwningExtension(parent?.filename);
        return self.apiForExtension(description ?? self.fallbackDescription());
      }
      return originalLoad.call(this, request, parent, isMain);
    };
  }

  private findOwningExtension(filename?: string): ExtensionDescriptionDto | undefined {
    if (!filename) return undefined;
    const normFile = filename.replace(/\\/g, "/").toLowerCase();
    let best: ExtensionDescriptionDto | undefined;
    for (const d of this.registry.values()) {
      const normExt = d.extensionPath.replace(/\\/g, "/").toLowerCase();
      if (normExt && normFile.startsWith(normExt) && (!best || d.extensionPath.length > best.extensionPath.length)) {
        best = d;
      }
    }
    return best;
  }

  private fallbackDescription(): ExtensionDescriptionDto {
    return { id: "unknown", name: "unknown", publisher: "unknown", version: "0.0.0", extensionPath: "", activationEvents: [] };
  }

  private makeContext(description: ExtensionDescriptionDto): ExtensionContext {
    const extensionUri = Uri.file(description.extensionPath);
    const subscriptions: { dispose(): unknown }[] = [];
    const globalStorageDir = description.extensionPath
      ? path.join(description.extensionPath, ".globalStorage")
      : "";
    const workspaceStorageDir = globalStorageDir ? path.join(globalStorageDir, "workspace") : undefined;
    const logDir = path.join(description.extensionPath, ".log");
    const envCollection = new Map<string, { value: string; type: number }>();
    const createEnvCollection = (): Record<string, unknown> => ({
      persistent: true,
      description: undefined,
      replace: (variable: string, value: string) => envCollection.set(variable, { value, type: 1 }),
      append: (variable: string, value: string) => envCollection.set(variable, { value, type: 2 }),
      prepend: (variable: string, value: string) => envCollection.set(variable, { value, type: 3 }),
      get: (variable: string) => envCollection.get(variable),
      forEach: (cb: (variable: string, mutator: { value: string; type: number }, collection: unknown) => void) => {
        envCollection.forEach((v, k) => cb(k, v, envCollection));
      },
      delete: (variable: string) => envCollection.delete(variable),
      clear: () => envCollection.clear(),
      getScoped: () => createEnvCollection(),
      [Symbol.iterator]: () => envCollection.entries(),
    });
    return {
      subscriptions,
      extensionPath: description.extensionPath,
      extensionUri,
      globalState: new Memento(globalStorageDir ? path.join(globalStorageDir, "globalState.json") : undefined),
      workspaceState: new Memento(globalStorageDir ? path.join(globalStorageDir, "workspaceState.json") : undefined),
      asAbsolutePath: (relative: string) => path.join(description.extensionPath, relative),
      storageUri: workspaceStorageDir ? Uri.file(workspaceStorageDir) : undefined,
      storagePath: workspaceStorageDir,
      globalStorageUri: Uri.file(globalStorageDir || path.join(description.extensionPath, ".globalStorage")),
      globalStoragePath: globalStorageDir || path.join(description.extensionPath, ".globalStorage"),
      logUri: Uri.file(logDir),
      logPath: logDir,
      extensionMode: 1,
      extension: buildExtensionObject(description, (id: string) => this.activate(id).then((a) => a.exports)),
      environmentVariableCollection: createEnvCollection(),
      languageModelAccessInformation: {
        onDidChange: new EventEmitter<void>().event,
        canSendRequest: () => false,
      },
      secrets: (() => {
        const secretsFile = globalStorageDir
          ? path.join(globalStorageDir, "secrets.json")
          : "";
        const load = (): Record<string, string> => {
          if (!secretsFile || !fs.existsSync(secretsFile)) return {};
          try {
            return JSON.parse(fs.readFileSync(secretsFile, "utf8")) as Record<string, string>;
          } catch {
            return {};
          }
        };
        const save = (data: Record<string, string>) => {
          if (!secretsFile) return;
          try {
            fs.mkdirSync(path.dirname(secretsFile), { recursive: true });
            fs.writeFileSync(secretsFile, JSON.stringify(data), "utf8");
          } catch {
            /* ignore */
          }
        };
        const emitter = new EventEmitter<{ key: string }>();
        const extId = description.id;
        return {
          get: async (key: string) => {
            try {
              const res = await this.services.commands.executeCommand<{ ok?: boolean; value?: string | null }>(
                "_agentz.secrets.get",
                extId,
                key,
              );
              if (res && res.ok) return res.value ?? undefined;
            } catch {
              // Fall back to local storage file when headless / outside Tauri
            }
            return load()[key];
          },
          store: async (key: string, value: string) => {
            let storedInKeychain = false;
            try {
              const res = await this.services.commands.executeCommand<{ ok?: boolean }>(
                "_agentz.secrets.store",
                extId,
                key,
                value,
              );
              storedInKeychain = Boolean(res?.ok);
            } catch {
              storedInKeychain = false;
            }
            if (!storedInKeychain) {
              const data = load();
              data[key] = value;
              save(data);
            }
            emitter.fire({ key });
          },
          delete: async (key: string) => {
            let deletedInKeychain = false;
            try {
              const res = await this.services.commands.executeCommand<{ ok?: boolean }>(
                "_agentz.secrets.delete",
                extId,
                key,
              );
              deletedInKeychain = Boolean(res?.ok);
            } catch {
              deletedInKeychain = false;
            }
            if (!deletedInKeychain) {
              const data = load();
              delete data[key];
              save(data);
            }
            emitter.fire({ key });
          },
          onDidChange: emitter.event,
        };
      })(),
    };
  }

  activate(id: string): Promise<ActivatedExtension> {
    const existing = this.activated.get(id);
    if (existing) return existing;

    const description = this.registry.get(id);
    if (!description) return Promise.reject(new Error(`extension not registered: ${id}`));

    const compat = this.compat.get(id);
    if (compat && !compat.compatible) {
      this.logger(`[ext] skipping incompatible ${id}: ${compat.reason}`);
      return Promise.reject(new Error(`incompatible: ${compat.reason}`));
    }
    if (compat?.softWarning) {
      this.logger(`[ext] soft-compat ${id}: ${compat.softWarning}`);
    }
    if (compat?.unsupportedProposals) {
      this.logger(`[ext] ${id} uses unsupported proposed API: ${compat.unsupportedProposals.join(", ")}`);
    }

    const promise = (async (): Promise<ActivatedExtension> => {
      const context = this.makeContext(description);
      const activated: ActivatedExtension = { description, context };
      if (!description.main) {
        this.logger(`[ext] ${id} has no main; declarative-only`);
        const c = this.compat.get(id);
        if (c) {
          c.activated = true;
          this.notifyCompatUpdated();
        }
        return activated;
      }
      const mainPath = path.isAbsolute(description.main) ? description.main : path.join(description.extensionPath, description.main);
      try {
        // eslint-disable-next-line @typescript-eslint/no-var-requires
        const mod = require(mainPath);
        activated.module = mod;
        if (typeof mod.activate === "function") {
          this.logger(`[ext] activating ${id}`);
          activated.exports = await mod.activate(context);
        }
        const c = this.compat.get(id);
        if (c) {
          c.activated = true;
          this.notifyCompatUpdated();
        }
      } catch (err) {
        const errMsg = err instanceof Error ? err.message : String(err);
        this.logger(`[ext] activation failed for ${id}: ${err instanceof Error ? err.stack : String(err)}`);
        const c = this.compat.get(id);
        if (c) {
          c.compatible = false;
          c.activated = false;
          c.reason = `Activation error: ${errMsg}`;
          this.notifyCompatUpdated();
        }
        throw err;
      }
      return activated;
    })();

    this.activated.set(id, promise);
    return promise;
  }

  async $initialize(data: InitDataDto): Promise<CompatReportDto> {
    this.services.workspace.initialize(data.workspaceFolders, data.configuration);
    const all = [...data.extensions];
    if (data.extensionsDir) {
      for (const desc of scanExtensions(data.extensionsDir)) {
        if (!all.some((d) => d.id === desc.id)) all.push(desc);
      }
    }
    this.register(all);
    for (const d of all) this.compat.set(d.id, this.checkCompat(d));
    const incompatible = [...this.compat.values()].filter((c) => !c.compatible);
    this.logger(
      `[ext] initialized with ${all.length} extension(s); ${incompatible.length} incompatible`,
    );
    // Activate in the background — awaiting startup extensions (e.g. Python)
    // here used to block $initialize indefinitely and freeze the UI op chain.
    void this.activateStartup().catch((err) =>
      this.logger(`[ext] startup activation error: ${err instanceof Error ? err.stack : String(err)}`),
    );
    return { hostVersion: HOST_VSCODE_VERSION, extensions: [...this.compat.values()] };
  }

  async $activateExtension(id: string): Promise<void> {
    await this.activate(id);
  }

  async $activateByEvent(event: string): Promise<void> {
    const toActivate: string[] = [];
    for (const [id, d] of this.registry) {
      if (this.activated.has(id)) continue;
      if (d.activationEvents.includes("*") || d.activationEvents.includes(event) || matchesEvent(d.activationEvents, event)) {
        toActivate.push(id);
      }
    }
    await Promise.all(
      toActivate.map((id) =>
        this.activate(id).catch((err) => this.logger(`[ext] ${id} failed: ${String(err)}`)),
      ),
    );
  }

  // Synchronously activate everything that requests "*", onStartupFinished, or matching workspaceContains.
  async activateStartup(): Promise<void> {
    await this.$activateByEvent("*");
    await this.$activateByEvent("onStartupFinished");
    const roots = this.services.workspace.workspaceFolders
      .map((f) => f.uri.fsPath)
      .filter((p): p is string => !!p);
    if (roots.length > 0) {
      const matchedEvents = new Set<string>();
      for (const d of this.registry.values()) {
        if (this.activated.has(d.id)) continue;
        for (const ev of d.activationEvents) {
          if (!ev.startsWith("workspaceContains:")) continue;
          const rawPattern = ev.slice("workspaceContains:".length).trim();
          for (const root of roots) {
            if (workspaceContainsMatch(root, rawPattern)) {
              matchedEvents.add(ev);
              break;
            }
          }
        }
      }
      for (const ev of matchedEvents) {
        await this.$activateByEvent(ev);
      }
    }
  }
}

function matchesEvent(activationEvents: string[], event: string): boolean {
  // Support prefix matching like onLanguage:python matching onLanguage:python.
  for (const e of activationEvents) {
    if (e === event) return true;
    // onCommand:foo, onLanguage:bar — exact already handled; allow onLanguage
    // wildcard via "onLanguage" matching any onLanguage:* event.
    if (e.endsWith(":*") && event.startsWith(e.slice(0, -1))) return true;
  }
  return false;
}

/** Read an extension folder's package.json into a description DTO. */
export function readExtensionDescription(dir: string): ExtensionDescriptionDto | undefined {
  const pkgPath = path.join(dir, "package.json");
  if (!fs.existsSync(pkgPath)) return undefined;
  try {
    const pkg = JSON.parse(fs.readFileSync(pkgPath, "utf8"));
    const publisher = pkg.publisher ?? "unknown";
    const name = pkg.name ?? path.basename(dir);
    return {
      id: `${publisher}.${name}`,
      name,
      publisher,
      version: pkg.version ?? "0.0.0",
      displayName: pkg.displayName,
      main: pkg.main,
      extensionPath: dir,
      activationEvents: pkg.activationEvents ?? (pkg.main ? ["*"] : []),
      contributes: pkg.contributes,
      engines: pkg.engines,
      enabledApiProposals: pkg.enabledApiProposals,
    };
  } catch {
    return undefined;
  }
}

/** Scan a directory of unpacked extensions (each in its own subfolder). */
export function scanExtensions(extensionsDir: string): ExtensionDescriptionDto[] {
  if (!fs.existsSync(extensionsDir)) return [];
  const out: ExtensionDescriptionDto[] = [];
  for (const entry of fs.readdirSync(extensionsDir, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    const dir = path.join(extensionsDir, entry.name);
    if (fs.existsSync(path.join(dir, ".disabled"))) continue;
    // VS Code .vsix unpack to an `extension/` subdir; support both layouts.
    const inner = path.join(dir, "extension");
    const target = fs.existsSync(path.join(inner, "package.json")) ? inner : dir;
    const desc = readExtensionDescription(target);
    if (desc) out.push(desc);
  }
  return out;
}
