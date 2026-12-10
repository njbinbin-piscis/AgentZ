/**
 * @agentz/plugin-sdk (v1.0.0) — Public contract for AgentZ Native Plugins.
 *
 * Licensed under Apache-2.0. Both open-source and commercial plugins target
 * this exact API surface.
 */

export type PluginPermission =
  | "workspace.listFiles"
  | "workspace.readSelected"
  | "documents.proposeEdit"
  | "jobs.run"
  | "artifacts.propose"
  | "connections.describeSchema"
  | "remote.call";

export type WorkerRuntimeKind = "none" | "wasm" | "native-sidecar" | "remote-backend";

export interface SourceLocation {
  path: string;
  line?: number;
  column?: number;
}

export interface PluginDocumentSnapshot {
  path: string;
  name: string;
  content: string;
  revision: number;
  dirty: boolean;
  projectDir: string | null;
  grantedPermissions: PluginPermission[];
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

export interface PluginJobResult {
  runId: string;
  pluginId: string;
  jobId: string;
  status: "completed" | "failed" | "cancelled";
  durationMs: number;
  result: unknown;
  artifacts: ProposedArtifact[];
  logs: string[];
  error?: string | null;
}

export interface DeclarativeViewSpec {
  version: 1;
  title: string;
  subtitle?: string;
  blocks: Array<Record<string, unknown>>;
}

export interface AgentZPluginUiApi {
  readonly apiVersion: string;
  ready(): void;
  getDocument(): PluginDocumentSnapshot | null;
  onDocumentChange(listener: (doc: PluginDocumentSnapshot) => void): () => void;
  onEvent(listener: (event: string, payload: unknown) => void): () => void;
  proposeEdit(
    content: string,
    baseRevision: number,
    summary?: string,
  ): Promise<{ revision: number }>;
  openLocation(path: string, line?: number, column?: number): Promise<{ opened: boolean }>;
  runJob(jobId: string, params?: Record<string, unknown>): Promise<PluginJobResult>;
  proposeArtifact(artifact: ProposedArtifact): Promise<{ queuedForReview: boolean }>;
  requestPermission(permission: PluginPermission): Promise<{ prompted: boolean }>;
  emitViewSpec(spec: DeclarativeViewSpec): Promise<{ accepted: boolean }>;
}

declare global {
  interface Window {
    acquireAgentZPluginApi(): AgentZPluginUiApi;
  }
}
