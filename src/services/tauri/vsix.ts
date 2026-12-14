/** `.vsix` ingestion IPC + file picker. */
import { invoke } from "@tauri-apps/api/core";
import { open } from "@tauri-apps/plugin-dialog";

export interface VsixTheme {
  label: string;
  ui_theme: string;
  content: string;
}

export interface VsixSnippetSet {
  language: string;
  content: string;
}

export interface VsixManifest {
  name: string;
  display_name: string;
  publisher: string;
  version: string;
  themes: VsixTheme[];
  snippets: VsixSnippetSet[];
  languages: string[];
}

export function importVsix(path: string): Promise<VsixManifest> {
  return invoke<VsixManifest>("import_vsix", { path });
}

// ── Full extension install + management (runs extension JS via the host) ──────

export interface InstalledExtension {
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

export function vsixInstall(path: string): Promise<InstalledExtension> {
  return invoke<InstalledExtension>("vsix_install", { path });
}

export function vsixInstallFromUrl(url: string): Promise<InstalledExtension> {
  return invoke<InstalledExtension>("vsix_install_from_url", { url });
}

export function vsixList(): Promise<InstalledExtension[]> {
  return invoke<InstalledExtension[]>("vsix_list");
}

export function vsixUninstall(id: string): Promise<void> {
  return invoke<void>("vsix_uninstall", { id });
}

export function vsixSetEnabled(id: string, enabled: boolean): Promise<void> {
  return invoke<void>("vsix_set_enabled", { id, enabled });
}

let cachedTargetPlatform: Promise<string | undefined> | null = null;

/**
 * Return the host's VS Code / Open VSX `targetPlatform` slug
 * (e.g. `linux-x64`, `linux-arm64`, `darwin-arm64`, `win32-x64`).
 * Resolves to `undefined` outside a Tauri runtime (e.g. unit tests).
 */
export function vsixTargetPlatform(): Promise<string | undefined> {
  if (!cachedTargetPlatform) {
    cachedTargetPlatform = invoke<string>("vsix_target_platform")
      .then((v) => (typeof v === "string" && v.trim() ? v.trim() : undefined))
      .catch(() => undefined);
  }
  return cachedTargetPlatform;
}

// ── Open VSX marketplace (https://open-vsx.org) ──────────────────────────────

export interface OpenVsxResult {
  namespace: string;
  name: string;
  version: string;
  displayName?: string;
  description?: string;
  downloadCount?: number;
  files?: { download?: string };
}

/** Search the Open VSX registry. */
export async function openVsxSearch(query: string, size = 15): Promise<OpenVsxResult[]> {
  const url = `https://open-vsx.org/api/-/search?query=${encodeURIComponent(query)}&size=${size}&sortBy=relevance`;
  const res = await fetch(url);
  if (!res.ok) throw new Error(`Open VSX search failed: ${res.status}`);
  const data = (await res.json()) as { extensions?: OpenVsxResult[] };
  return data.extensions ?? [];
}

/** Resolve the `.vsix` download URL for an Open VSX extension version. */
export async function openVsxDownloadUrl(
  namespace: string,
  name: string,
  version?: string,
  targetPlatform?: string,
): Promise<string> {
  const dl = (await openVsxMeta(namespace, name, version, targetPlatform)).download;
  if (!dl) throw new Error("no download URL in Open VSX metadata");
  return dl;
}

export interface OpenVsxMeta {
  download?: string;
  /** `engines.vscode` range declared by the extension (e.g. "^1.75.0"). */
  enginesVscode?: string;
  /** Resolved VS Code / Open VSX target platform (e.g. "linux-x64", "universal"). */
  targetPlatform?: string;
}

interface OpenVsxRawMeta {
  targetPlatform?: string;
  files?: { download?: string };
  downloads?: Record<string, string>;
  engines?: Record<string, string>;
}

/**
 * Pick the best `.vsix` download URL from an Open VSX metadata payload for `targetPlatform`,
 * preferring the exact platform package over `universal` / default `files.download`.
 */
export function selectOpenVsxDownload(
  data: OpenVsxRawMeta,
  targetPlatform?: string,
): { download?: string; matchedTarget: boolean; targetPlatform?: string } {
  const target = targetPlatform && targetPlatform !== "universal" ? targetPlatform : undefined;
  if (target) {
    const exact = data.downloads?.[target];
    if (exact) {
      return { download: exact, matchedTarget: true, targetPlatform: target };
    }
    if (data.targetPlatform === target && data.files?.download) {
      return { download: data.files.download, matchedTarget: true, targetPlatform: target };
    }
  }
  const fallback = data.downloads?.universal ?? data.files?.download;
  return {
    download: fallback,
    matchedTarget: !target,
    targetPlatform: data.downloads?.universal ? "universal" : data.targetPlatform,
  };
}

/** Fetch an Open VSX extension's full metadata (platform-aware download URL + engines). */
export async function openVsxMeta(
  namespace: string,
  name: string,
  version?: string,
  targetPlatform?: string,
): Promise<OpenVsxMeta> {
  const target = targetPlatform ?? (await vsixTargetPlatform());
  const versionPath = version ? `/${version}` : "";
  const base = `https://open-vsx.org/api/${namespace}/${name}${versionPath}`;
  const res = await fetch(base);
  if (res.ok) {
    const data = (await res.json()) as OpenVsxRawMeta;
    const picked = selectOpenVsxDownload(data, target);
    if (!picked.matchedTarget && target && !data.downloads) {
      // Some endpoints omit `downloads`; probe the explicit targetPlatform URL.
      const targetUrl = `https://open-vsx.org/api/${namespace}/${name}/${encodeURIComponent(target)}${versionPath}`;
      const targetRes = await fetch(targetUrl).catch(() => null);
      if (targetRes?.ok) {
        const targetData = (await targetRes.json()) as OpenVsxRawMeta;
        const targetPicked = selectOpenVsxDownload(targetData, target);
        if (targetPicked.download) {
          return {
            download: targetPicked.download,
            enginesVscode: targetData.engines?.vscode ?? data.engines?.vscode,
            targetPlatform: targetPicked.targetPlatform,
          };
        }
      }
    }
    return {
      download: picked.download,
      enginesVscode: data.engines?.vscode,
      targetPlatform: picked.targetPlatform,
    };
  }
  if (target && target !== "universal") {
    const targetUrl = `https://open-vsx.org/api/${namespace}/${name}/${encodeURIComponent(target)}${versionPath}`;
    const targetRes = await fetch(targetUrl);
    if (targetRes.ok) {
      const targetData = (await targetRes.json()) as OpenVsxRawMeta;
      const picked = selectOpenVsxDownload(targetData, target);
      return {
        download: picked.download,
        enginesVscode: targetData.engines?.vscode,
        targetPlatform: picked.targetPlatform,
      };
    }
  }
  throw new Error(`Open VSX metadata failed: ${res.status}`);
}

/** List published versions newest-first (Open VSX `/versions`). */
export async function openVsxVersions(
  namespace: string,
  name: string,
  targetPlatform?: string,
): Promise<string[]> {
  const res = await fetch(`https://open-vsx.org/api/${namespace}/${name}/versions`);
  if (res.ok) {
    const data = (await res.json()) as { versions?: Record<string, string> };
    const list = Object.keys(data.versions ?? {});
    if (list.length > 0) return list;
  }
  const target = targetPlatform ?? (await vsixTargetPlatform());
  if (target && target !== "universal") {
    const targetRes = await fetch(
      `https://open-vsx.org/api/${namespace}/${name}/${encodeURIComponent(target)}/versions`,
    );
    if (targetRes.ok) {
      const data = (await targetRes.json()) as { versions?: Record<string, string> };
      return Object.keys(data.versions ?? {});
    }
  }
  if (!res.ok) throw new Error(`Open VSX versions failed: ${res.status}`);
  return [];
}

export interface OpenVsxPick {
  version: string;
  download?: string;
  enginesVscode?: string;
  targetPlatform?: string;
  /** True when engines.vscode is satisfied by `hostVersion`. */
  compatible: boolean;
  /** True when we fell back from the marketplace's advertised latest. */
  fellBack: boolean;
}

/**
 * Prefer the newest Open VSX version whose engines.vscode satisfies the host,
 * resolving the current host's platform-specific `.vsix` when published.
 * If none do, return the latest anyway (soft-compat install).
 */
export async function openVsxPickCompatible(
  namespace: string,
  name: string,
  hostVersion: string,
  preferredVersion?: string,
  satisfiesFn: (version: string, range: string) => boolean = () => true,
  maxProbe = 12,
  targetPlatform?: string,
): Promise<OpenVsxPick> {
  const target = targetPlatform ?? (await vsixTargetPlatform());
  const versions = preferredVersion
    ? [
        preferredVersion,
        ...(await openVsxVersions(namespace, name, target).catch(() => [] as string[])).filter(
          (v) => v !== preferredVersion,
        ),
      ]
    : await openVsxVersions(namespace, name, target);
  if (versions.length === 0) {
    const meta = await openVsxMeta(namespace, name, preferredVersion, target);
    const range = meta.enginesVscode;
    const ok = !range || range === "*" || satisfiesFn(hostVersion, range);
    return {
      version: preferredVersion ?? "latest",
      download: meta.download,
      enginesVscode: range,
      targetPlatform: meta.targetPlatform,
      compatible: ok,
      fellBack: false,
    };
  }
  let latestMeta: OpenVsxMeta | undefined;
  for (const version of versions.slice(0, maxProbe)) {
    const meta = await openVsxMeta(namespace, name, version, target);
    if (!latestMeta) latestMeta = meta;
    const range = meta.enginesVscode;
    if (!range || range === "*" || satisfiesFn(hostVersion, range)) {
      return {
        version,
        download: meta.download,
        enginesVscode: range,
        targetPlatform: meta.targetPlatform,
        compatible: true,
        fellBack: preferredVersion ? version !== preferredVersion : version !== versions[0],
      };
    }
  }
  const fallbackVersion = versions[0];
  const meta = latestMeta ?? (await openVsxMeta(namespace, name, fallbackVersion, target));
  return {
    version: fallbackVersion,
    download: meta.download,
    enginesVscode: meta.enginesVscode,
    targetPlatform: meta.targetPlatform,
    compatible: false,
    fellBack: false,
  };
}

/** Prompt for a `.vsix` file. Returns null if cancelled. */
export async function openVsixDialog(): Promise<string | null> {
  const selected = await open({
    multiple: false,
    filters: [{ name: "VS Code extension", extensions: ["vsix"] }],
  });
  if (typeof selected === "string") return selected;
  return null;
}
