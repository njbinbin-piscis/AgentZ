import { useCallback, useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import {
  botzApproveWorktreeScripts,
  botzDiscardPendingBranch,
  botzMergePendingBranch,
  botzPendingBranches,
  botzWorktreeSetup,
  type PendingBranch,
  type WorktreeSetupView,
} from "../../services/tauri/botz";

export function formatBytes(n: number | null): string {
  if (n === null) return "";
  if (n < 1024) return `${n} B`;
  const units = ["KB", "MB", "GB", "TB"];
  let v = n / 1024;
  let i = 0;
  while (v >= 1024 && i < units.length - 1) {
    v /= 1024;
    i += 1;
  }
  return `${v.toFixed(v < 10 ? 1 : 0)} ${units[i]}`;
}

/** Project worktree setup (from .agentz.yaml) and the list of branches that still hold work. */
export default function WorktreePanel({
  projectDir,
  refreshKey,
  onChanged,
}: {
  projectDir: string;
  /** Changes whenever the board changes, so the list stays current. */
  refreshKey: number;
  onChanged?: () => void;
}) {
  const { t } = useTranslation();
  const [setup, setSetup] = useState<WorktreeSetupView | null>(null);
  const [branches, setBranches] = useState<PendingBranch[]>([]);
  const [busy, setBusy] = useState<string | null>(null);
  const [message, setMessage] = useState<string | null>(null);

  const load = useCallback(() => {
    void botzWorktreeSetup(projectDir).then(setSetup, () => setSetup(null));
    void botzPendingBranches(projectDir).then(setBranches, () => setBranches([]));
  }, [projectDir]);

  useEffect(() => {
    load();
  }, [load, refreshKey]);

  const run = async (key: string, job: () => Promise<string | null>) => {
    setBusy(key);
    setMessage(null);
    try {
      setMessage(await job());
    } catch (e) {
      setMessage(String(e));
    } finally {
      setBusy(null);
      load();
      onChanged?.();
    }
  };

  const scripts = setup?.config;
  return (
    <div className="botz-worktrees">
      <section>
        <h4>{t("botz.setupScripts", { defaultValue: "Setup scripts" })}</h4>
        {setup?.error && <div className="botz-error">{setup.error}</div>}
        {setup && !setup.error && !scripts?.setup && !scripts?.archive && (
          <p className="botz-muted">
            {t("botz.setupNone", { defaultValue: "No scripts. Add a botz: section to .agentz.yaml to share directories or run a setup script in new worktrees." })}
          </p>
        )}
        {scripts && (scripts.shared_dirs.length > 0 || scripts.copy_files.length > 0) && (
          <p className="botz-muted">
            {scripts.shared_dirs.length > 0 && <>{t("botz.sharedDirs", { defaultValue: "Shared" })}: {scripts.shared_dirs.join(", ")}. </>}
            {scripts.copy_files.length > 0 && <>{t("botz.copyFiles", { defaultValue: "Copied" })}: {scripts.copy_files.join(", ")}.</>}
          </p>
        )}
        {scripts?.setup && <pre className="botz-script">setup: {scripts.setup}</pre>}
        {scripts?.archive && <pre className="botz-script">archive: {scripts.archive}</pre>}
        {setup?.digest && (
          <div>
            {setup.approved ? (
              <span className="botz-muted">{t("botz.scriptsApproved", { defaultValue: "Approved. Editing a script asks again." })}</span>
            ) : (
              <button
                type="button"
                disabled={busy !== null}
                onClick={() =>
                  void run("approve", async () => {
                    await botzApproveWorktreeScripts(projectDir, setup.digest as string);
                    return null;
                  })
                }
              >
                {t("botz.approveScripts", { defaultValue: "Approve these scripts" })}
              </button>
            )}
          </div>
        )}
      </section>
      <section>
        <h4>{t("botz.pendingBranches", { defaultValue: "Branches with unmerged work ({{n}})", n: branches.length })}</h4>
        {branches.length === 0 && <p className="botz-muted">{t("botz.noPendingBranches", { defaultValue: "Nothing is waiting." })}</p>}
        <ul className="botz-branch-list">
          {branches.map((b) => (
            <li key={b.branch}>
              <span className="botz-branch-name">{b.branch}</span>
              <span className="botz-muted">
                {t("botz.aheadBy", { defaultValue: "{{n}} commits", n: b.ahead })}
                {b.last_commit_at ? ` · ${new Date(b.last_commit_at).toLocaleString()}` : ""}
                {b.worktree_bytes !== null ? ` · ${formatBytes(b.worktree_bytes)}` : ""}
              </span>
              {b.last_subject && <span className="botz-muted">{b.last_subject}</span>}
              <span className="botz-branch-actions">
                <button
                  type="button"
                  disabled={busy !== null}
                  onClick={() =>
                    void run(`merge:${b.branch}`, async () => (await botzMergePendingBranch(projectDir, b.branch)).message)
                  }
                >
                  {t("botz.mergeBranch", { defaultValue: "Merge" })}
                </button>
                <button
                  type="button"
                  disabled={busy !== null}
                  onClick={() => {
                    if (!window.confirm(t("botz.discardBranchConfirm", { defaultValue: "Delete this branch and its workspace? This cannot be undone." }))) return;
                    void run(`discard:${b.branch}`, async () => {
                      await botzDiscardPendingBranch(projectDir, b.branch);
                      return null;
                    });
                  }}
                >
                  {t("botz.discardWork")}
                </button>
              </span>
            </li>
          ))}
        </ul>
        {message && <div className="botz-muted">{message}</div>}
      </section>
    </div>
  );
}