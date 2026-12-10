/**
 * AgentZ Native Plugin Framework (v1) — shared frontend & SDK contract types.
 *
 * Strictly decoupled from `src/extensions/` (VS Code VSIX compatibility).
 */

export const HOST_PLUGIN_API_VERSION = "1.0.0";

export type PluginPermission =
  | "workspace.listFiles"
  | "workspace.readSelected"
  | "documents.proposeEdit"
  | "jobs.run"
  | "artifacts.propose"
  | "connections.describeSchema"
  | "remote.call";

export type WorkerRuntimeKind = "none" | "wasm" | "native-sidecar" | "remote-backend";

export interface PluginEngines {
  agentzPluginApi?: string;
}

export interface PluginWorkerSpec {
  runtime: WorkerRuntimeKind;
  entry?: string;
  endpoint?: string;
  timeoutMs?: number;
}

export interface DocumentContribution {
  id: string;
  displayName: string;
  filenamePatterns: string[];
  schema?: string;
  defaultView?: string;
}

export interface ViewContribution {
  id: string;
  title: string;
  slot: "editor" | "sidebar" | "panel";
  document?: string;
  mode: "webview" | "declarative";
  entry?: string;
  enableScripts?: boolean;
}

export interface CommandContribution {
  id: string;
  title: string;
  description?: string;
}

export interface JobContribution {
  id: string;
  title: string;
  description?: string;
  requiredPermissions?: PluginPermission[];
}

export interface PluginContributes {
  documents?: DocumentContribution[];
  views?: ViewContribution[];
  commands?: CommandContribution[];
  jobs?: JobContribution[];
  artifacts?: string[];
}

export interface PluginEntitlement {
  tier: "free" | "commercial";
  publisherKeyId?: string;
  licenseRequired?: boolean;
}

export interface NativePluginManifest {
  id: string;
  name: string;
  displayName?: string;
  description?: string;
  version: string;
  publisher?: string;
  manifestVersion: number;
  engines?: PluginEngines;
  activation?: string[];
  worker?: PluginWorkerSpec;
  contributes?: PluginContributes;
  permissions?: PluginPermission[];
  entitlement?: PluginEntitlement;
}

export interface InstalledNativePlugin {
  id: string;
  version: string;
  enabled: boolean;
  installPath: string;
  source: "azpkg" | "dev-dir" | string;
  sha256: string;
  signatureStatus: "unsigned" | "verified" | string;
  installedAt: string;
  grantedPermissions: PluginPermission[];
  manifest: NativePluginManifest;
}

export interface PluginUiEntryResponse {
  html: string;
  resourceToken: string;
  rootDir: string;
  enableScripts: boolean;
}

export interface WorkspaceFileEntry {
  path: string;
  size: number;
}

export interface SourceLocation {
  path: string;
  line?: number;
  column?: number;
}

export interface ProposedFileChange {
  path: string;
  content: string;
  description?: string;
}

export interface ProposedArtifact {
  id: string;
  kind: "agentz.changeset" | "agentz.skillDraft" | "agentz.connectorDraft" | "fde.evidence" | string;
  title: string;
  summary?: string;
  files?: ProposedFileChange[];
  skillSlug?: string;
  skillMarkdown?: string;
  connectorId?: string;
  connectorJson?: Record<string, unknown>;
  evidence?: unknown;
}

export interface ApplyArtifactResult {
  kind: string;
  appliedPaths: string[];
  message: string;
}

export interface PluginJobResult {
  runId: string;
  pluginId: string;
  jobId: string;
  status: "completed" | "failed" | "cancelled" | string;
  durationMs: number;
  result: unknown;
  artifacts: ProposedArtifact[];
  logs: string[];
  error?: string | null;
}

// ── Declarative ViewSpec (v1) ────────────────────────────────────────────────

export interface ViewSpecStatItem {
  label: string;
  value: string | number;
  tone?: "neutral" | "accent" | "success" | "warning";
}

export interface ViewSpecGraphNode {
  id: string;
  label: string;
  group?: string;
  subtitle?: string;
  status?: "confirmed" | "candidate" | "stale" | string;
  x?: number;
  y?: number;
  sourceLocation?: SourceLocation;
  metadata?: Record<string, string | number | boolean>;
}

export interface ViewSpecGraphEdge {
  id: string;
  from: string;
  to: string;
  label?: string;
  kind?: string;
}

export interface ViewSpecTableRow {
  id: string;
  cells: string[];
  sourceLocation?: SourceLocation;
}

export interface ViewSpecTreeItem {
  id: string;
  label: string;
  detail?: string;
  sourceLocation?: SourceLocation;
  children?: ViewSpecTreeItem[];
}

export interface ViewSpecAction {
  id: string;
  label: string;
  jobId?: string;
  commandId?: string;
  params?: Record<string, unknown>;
  variant?: "primary" | "secondary";
}

export type ViewSpecBlock =
  | { kind: "stats"; items: ViewSpecStatItem[] }
  | {
      kind: "graph";
      id: string;
      title?: string;
      nodes: ViewSpecGraphNode[];
      edges: ViewSpecGraphEdge[];
    }
  | {
      kind: "table";
      id: string;
      title?: string;
      columns: string[];
      rows: ViewSpecTableRow[];
    }
  | {
      kind: "tree";
      id: string;
      title?: string;
      items: ViewSpecTreeItem[];
    }
  | {
      kind: "inspector";
      title?: string;
      fields: Array<{
        label: string;
        value: string;
        code?: boolean;
        sourceLocation?: SourceLocation;
      }>;
    }
  | {
      kind: "actions";
      items: ViewSpecAction[];
    };

export interface DeclarativeViewSpec {
  version: 1;
  title: string;
  subtitle?: string;
  blocks: ViewSpecBlock[];
}

// ── Document Match ───────────────────────────────────────────────────────────

export interface NativeDocumentMatch {
  plugin: InstalledNativePlugin;
  document: DocumentContribution;
  view: ViewContribution | null;
}
