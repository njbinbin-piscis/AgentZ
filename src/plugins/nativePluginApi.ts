/** Tauri IPC bindings for the AgentZ Native Plugin Framework (v1). */
import { invoke } from "@tauri-apps/api/core";
import { open } from "@tauri-apps/plugin-dialog";
import type {
  ApplyArtifactResult,
  InstalledNativePlugin,
  PluginJobResult,
  PluginPermission,
  PluginUiEntryResponse,
  ProposedArtifact,
  WorkspaceFileEntry,
} from "./types";

export function nativePluginList(): Promise<InstalledNativePlugin[]> {
  return invoke<InstalledNativePlugin[]>("native_plugin_list");
}

export function nativePluginInstall(path: string): Promise<InstalledNativePlugin> {
  return invoke<InstalledNativePlugin>("native_plugin_install", { path });
}

export function nativePluginUninstall(id: string): Promise<void> {
  return invoke<void>("native_plugin_uninstall", { id });
}

export function nativePluginSetEnabled(
  id: string,
  enabled: boolean,
): Promise<InstalledNativePlugin> {
  return invoke<InstalledNativePlugin>("native_plugin_set_enabled", { id, enabled });
}

export function nativePluginSetPermissions(
  id: string,
  granted: PluginPermission[],
): Promise<InstalledNativePlugin> {
  return invoke<InstalledNativePlugin>("native_plugin_set_permissions", { id, granted });
}

export function nativePluginReadUiEntry(
  pluginId: string,
  viewId: string,
): Promise<PluginUiEntryResponse> {
  return invoke<PluginUiEntryResponse>("native_plugin_read_ui_entry", {
    pluginId,
    viewId,
  });
}

export function nativePluginWorkspaceList(
  pluginId: string,
  projectDir: string,
  subdir?: string,
  maxFiles?: number,
): Promise<WorkspaceFileEntry[]> {
  return invoke<WorkspaceFileEntry[]>("native_plugin_workspace_list", {
    pluginId,
    projectDir,
    subdir: subdir ?? null,
    maxFiles: maxFiles ?? null,
  });
}

export function nativePluginWorkspaceRead(
  pluginId: string,
  projectDir: string,
  relPath: string,
): Promise<string> {
  return invoke<string>("native_plugin_workspace_read", {
    pluginId,
    projectDir,
    relPath,
  });
}

export function nativePluginRunJob(
  pluginId: string,
  jobId: string,
  projectDir: string | null,
  params: Record<string, unknown> = {},
): Promise<PluginJobResult> {
  return invoke<PluginJobResult>("native_plugin_run_job", {
    pluginId,
    jobId,
    projectDir,
    params,
  });
}

export function nativePluginCancelJob(runId: string): Promise<boolean> {
  return invoke<boolean>("native_plugin_cancel_job", { runId });
}

export function nativePluginApplyArtifact(
  pluginId: string,
  projectDir: string | null,
  artifact: ProposedArtifact,
): Promise<ApplyArtifactResult> {
  return invoke<ApplyArtifactResult>("native_plugin_apply_artifact", {
    pluginId,
    projectDir,
    artifact,
  });
}

/** Open a file picker for `.azpkg` plugin archives. */
export async function openAzpkgDialog(): Promise<string | null> {
  const selected = await open({
    multiple: false,
    directory: false,
    filters: [{ name: "AgentZ Plugin Package", extensions: ["azpkg", "zip"] }],
  });
  return typeof selected === "string" ? selected : null;
}

/** Open a directory picker for sideloading a local native plugin folder (dev mode). */
export async function openPluginDirDialog(): Promise<string | null> {
  const selected = await open({
    multiple: false,
    directory: true,
  });
  return typeof selected === "string" ? selected : null;
}

/** Extract the permission name if an error carries `PERMISSION_DENIED:<perm>`. */
export function parsePermissionDenied(err: unknown): PluginPermission | null {
  const text = String(err ?? "");
  const match = text.match(/PERMISSION_DENIED:([a-zA-Z0-9._-]+)/);
  return match ? (match[1] as PluginPermission) : null;
}
