/**
 * Management UI for AgentZ Native Plugins (.azpkg + dev-dir sideloading).
 *
 * Mounted as a sibling tab beside VS Code Extensions inside ExtensionsManager.
 */
import { useCallback, useEffect, useState, useSyncExternalStore } from "react";
import { useTranslation } from "react-i18next";
import {
  nativePluginInstall,
  nativePluginSetEnabled,
  nativePluginSetPermissions,
  nativePluginUninstall,
  openAzpkgDialog,
  openPluginDirDialog,
} from "./nativePluginApi";
import { nativePluginRegistry } from "./nativePluginRegistry";
import type { InstalledNativePlugin, PluginPermission } from "./types";
import "./plugins.css";

export default function NativePluginsManager() {
  const { t } = useTranslation();
  useSyncExternalStore(nativePluginRegistry.subscribe, nativePluginRegistry.getSnapshot);
  const plugins = nativePluginRegistry.getPlugins();

  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [workingId, setWorkingId] = useState<string | null>(null);

  useEffect(() => {
    void nativePluginRegistry.refresh();
  }, []);

  const installFromAzpkg = useCallback(async () => {
    setError(null);
    setNotice(null);
    const file = await openAzpkgDialog();
    if (!file) return;
    setBusy(true);
    try {
      const installed = await nativePluginInstall(file);
      await nativePluginRegistry.refresh();
      setNotice(
        t("nativePlugins.installedNotice", {
          id: installed.id,
          version: installed.version,
        }),
      );
    } catch (e) {
      setError(String(e));
    } finally {
      setBusy(false);
    }
  }, [t]);

  const sideloadDir = useCallback(async () => {
    setError(null);
    setNotice(null);
    const dir = await openPluginDirDialog();
    if (!dir) return;
    setBusy(true);
    try {
      const installed = await nativePluginInstall(dir);
      await nativePluginRegistry.refresh();
      setNotice(
        t("nativePlugins.sideloadedNotice", {
          id: installed.id,
          version: installed.version,
        }),
      );
    } catch (e) {
      setError(String(e));
    } finally {
      setBusy(false);
    }
  }, [t]);

  const toggleEnabled = useCallback(async (plugin: InstalledNativePlugin) => {
    setWorkingId(plugin.id);
    setError(null);
    try {
      await nativePluginSetEnabled(plugin.id, !plugin.enabled);
      await nativePluginRegistry.refresh();
    } catch (e) {
      setError(String(e));
    } finally {
      setWorkingId(null);
    }
  }, []);

  const togglePermission = useCallback(
    async (plugin: InstalledNativePlugin, perm: PluginPermission) => {
      setWorkingId(plugin.id);
      setError(null);
      try {
        const has = plugin.grantedPermissions.includes(perm);
        const next = has
          ? plugin.grantedPermissions.filter((p) => p !== perm)
          : [...plugin.grantedPermissions, perm];
        await nativePluginSetPermissions(plugin.id, next);
        await nativePluginRegistry.refresh();
      } catch (e) {
        setError(String(e));
      } finally {
        setWorkingId(null);
      }
    },
    [],
  );

  const uninstall = useCallback(async (plugin: InstalledNativePlugin) => {
    setWorkingId(plugin.id);
    setError(null);
    try {
      await nativePluginUninstall(plugin.id);
      await nativePluginRegistry.refresh();
    } catch (e) {
      setError(String(e));
    } finally {
      setWorkingId(null);
    }
  }, []);

  return (
    <div className="azp-manager">
      <div className="azp-manager-intro">{t("nativePlugins.managerHint")}</div>

      <div className="azp-manager-actions">
        <button
          type="button"
          className="azp-btn azp-btn-primary"
          disabled={busy}
          onClick={() => void installFromAzpkg()}
        >
          {t("nativePlugins.installAzpkg")}
        </button>
        <button
          type="button"
          className="azp-btn azp-btn-secondary"
          disabled={busy}
          onClick={() => void sideloadDir()}
        >
          {t("nativePlugins.sideloadFolder")}
        </button>
      </div>

      {error && <div className="azp-banner azp-banner-warn">{error}</div>}
      {notice && <div className="azp-banner azp-banner-info">{notice}</div>}

      {plugins.length === 0 ? (
        <div className="azp-empty">{t("nativePlugins.empty")}</div>
      ) : (
        <div className="azp-plugin-list">
          {plugins.map((plugin) => {
            const declaredPerms = plugin.manifest.permissions ?? [];
            const docs = plugin.manifest.contributes?.documents ?? [];
            const jobs = plugin.manifest.contributes?.jobs ?? [];
            const runtime = plugin.manifest.worker?.runtime ?? "none";
            const isWorking = workingId === plugin.id;

            return (
              <div
                key={plugin.id}
                className={`azp-plugin-card${plugin.enabled ? "" : " disabled"}`}
              >
                <div className="azp-plugin-card-head">
                  <div>
                    <div className="azp-plugin-title">
                      {plugin.manifest.displayName || plugin.manifest.name}
                      <span className="azp-badge">v{plugin.version}</span>
                      <span className="azp-badge">{plugin.source}</span>
                      <span className="azp-badge">{runtime}</span>
                      {plugin.manifest.entitlement?.tier === "commercial" && (
                        <span className="azp-badge azp-badge-commercial">
                          {t("nativePlugins.commercial")}
                        </span>
                      )}
                    </div>
                    <div className="azp-plugin-id">
                      {plugin.id} · sha256:{plugin.sha256.slice(0, 12)}
                    </div>
                  </div>
                  <div className="azp-plugin-card-controls">
                    <button
                      type="button"
                      className="azp-btn azp-btn-secondary"
                      disabled={isWorking}
                      onClick={() => void toggleEnabled(plugin)}
                    >
                      {plugin.enabled ? t("nativePlugins.disable") : t("nativePlugins.enable")}
                    </button>
                    <button
                      type="button"
                      className="azp-btn azp-btn-secondary"
                      disabled={isWorking}
                      onClick={() => void uninstall(plugin)}
                    >
                      {t("nativePlugins.uninstall")}
                    </button>
                  </div>
                </div>

                {plugin.manifest.description && (
                  <div className="azp-plugin-desc">{plugin.manifest.description}</div>
                )}

                {docs.length > 0 && (
                  <div className="azp-plugin-meta-row">
                    <strong>{t("nativePlugins.documents")}:</strong>{" "}
                    {docs.map((d) => `${d.displayName} (${d.filenamePatterns.join(", ")})`).join(" · ")}
                  </div>
                )}

                {jobs.length > 0 && (
                  <div className="azp-plugin-meta-row">
                    <strong>{t("nativePlugins.jobs")}:</strong>{" "}
                    {jobs.map((j) => j.id).join(", ")}
                  </div>
                )}

                {declaredPerms.length > 0 && (
                  <div className="azp-perms-box">
                    <div className="azp-perms-title">{t("nativePlugins.permissions")}</div>
                    <div className="azp-perms-list">
                      {declaredPerms.map((perm) => {
                        const granted = plugin.grantedPermissions.includes(perm);
                        return (
                          <label key={perm} className="azp-perm-toggle">
                            <input
                              type="checkbox"
                              checked={granted}
                              disabled={isWorking}
                              onChange={() => void togglePermission(plugin, perm)}
                            />
                            <span>{perm}</span>
                          </label>
                        );
                      })}
                    </div>
                  </div>
                )}
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
}
