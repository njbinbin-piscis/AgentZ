/**
 * Reactive registry for installed AgentZ Native Plugins.
 *
 * Matches open workspace document paths against enabled plugins'
 * `contributes.documents` filename patterns (e.g. `*.depgraph.json`,
 * `*.ontology.json`) without touching VS Code's `customEditorRegistry`.
 */
import { nativePluginList } from "./nativePluginApi";
import type { InstalledNativePlugin, NativeDocumentMatch } from "./types";

type Listener = () => void;

export function matchFilenamePattern(filePath: string, pattern: string): boolean {
  const fileName = filePath.replace(/\\/g, "/").split("/").pop() ?? filePath;
  const p = pattern.trim();
  if (!p) return false;
  if (p.startsWith("*.") && !p.slice(2).includes("*") && !p.slice(2).includes("?")) {
    return fileName.toLowerCase().endsWith(p.slice(1).toLowerCase());
  }
  if (!/[?*[\]]/.test(p)) {
    return fileName.toLowerCase() === p.toLowerCase();
  }
  const re = new RegExp(
    "^" +
      p
        .replace(/[.+^${}()|[\]\\]/g, "\\$&")
        .replace(/\*/g, ".*")
        .replace(/\?/g, ".") +
      "$",
    "i",
  );
  return re.test(fileName);
}

class NativePluginRegistry {
  private plugins: InstalledNativePlugin[] = [];
  private listeners = new Set<Listener>();
  private version = 0;
  private loaded = false;

  subscribe = (listener: Listener): (() => void) => {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  };

  getSnapshot = (): number => this.version;

  getPlugins(): InstalledNativePlugin[] {
    return this.plugins;
  }

  isLoaded(): boolean {
    return this.loaded;
  }

  private emit(): void {
    this.version++;
    for (const l of this.listeners) l();
  }

  setPlugins(list: InstalledNativePlugin[]): void {
    this.plugins = list;
    this.loaded = true;
    this.emit();
  }

  async refresh(): Promise<InstalledNativePlugin[]> {
    try {
      const list = await nativePluginList();
      this.setPlugins(list);
      return list;
    } catch {
      this.loaded = true;
      return this.plugins;
    }
  }

  /** Find the highest-priority enabled native plugin declaring this document path. */
  matchDocument(filePath: string): NativeDocumentMatch | null {
    for (const plugin of this.plugins) {
      if (!plugin.enabled) continue;
      const docs = plugin.manifest.contributes?.documents ?? [];
      const views = plugin.manifest.contributes?.views ?? [];
      for (const doc of docs) {
        const matched = (doc.filenamePatterns ?? []).some((pat) =>
          matchFilenamePattern(filePath, pat),
        );
        if (!matched) continue;
        const view =
          (doc.defaultView ? views.find((v) => v.id === doc.defaultView) : undefined) ??
          views.find((v) => v.slot === "editor" && v.document === doc.id) ??
          views.find((v) => v.slot === "editor") ??
          null;
        return { plugin, document: doc, view };
      }
    }
    return null;
  }
}

export const nativePluginRegistry = new NativePluginRegistry();
