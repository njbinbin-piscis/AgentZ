import { useCallback, useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { botzAnswerQuestion, botzTodoAttempts, type TodoAttempt, type TodoAttemptsView } from "../../services/tauri/botz";

const FAILED = new Set(["crashed", "timed_out"]);

function clock(iso: string): string {
  const d = new Date(iso);
  return Number.isNaN(d.getTime()) ? iso : d.toLocaleString();
}

export function attemptLabel(a: Pick<TodoAttempt, "outcome">): string {
  return a.outcome ?? "running";
}

export function attemptIsFailure(a: Pick<TodoAttempt, "outcome">): boolean {
  return a.outcome !== null && FAILED.has(a.outcome);
}

/** Attempt history of one todo, plus the member's open question with answer buttons. */
export default function TodoAttempts({
  projectDir,
  todoId,
  status,
  onChanged,
}: {
  projectDir: string;
  todoId: string;
  /** Re-load when the todo changes state (running, blocked, done). */
  status: string;
  onChanged?: () => void;
}) {
  const { t } = useTranslation();
  const [view, setView] = useState<TodoAttemptsView | null>(null);
  const [answer, setAnswer] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let alive = true;
    botzTodoAttempts(projectDir, todoId).then(
      (v) => alive && setView(v),
      () => alive && setView(null),
    );
    return () => {
      alive = false;
    };
  }, [projectDir, todoId, status]);

  const send = useCallback(
    async (text: string) => {
      const value = text.trim();
      if (!value) return;
      setBusy(true);
      setError(null);
      try {
        await botzAnswerQuestion(projectDir, todoId, value);
        setAnswer("");
        onChanged?.();
      } catch (e) {
        setError(String(e));
      } finally {
        setBusy(false);
      }
    },
    [onChanged, projectDir, todoId],
  );

  if (!view || (view.attempts.length === 0 && !view.question)) return null;
  return (
    <div className="botz-attempts">
      {view.question && (
        <div className="botz-question">
          <strong>{t("botz.memberAsks", { defaultValue: "The member asks" })}</strong>
          <p>{view.question.text}</p>
          <div className="botz-question-options">
            {view.question.options.map((o) => (
              <button key={o} type="button" disabled={busy} onClick={() => void send(o)}>
                {o}
              </button>
            ))}
          </div>
          <div className="botz-question-free">
            <input
              value={answer}
              onChange={(e) => setAnswer(e.target.value)}
              placeholder={t("botz.answerPlaceholder", { defaultValue: "Type an answer" })}
              onKeyDown={(e) => {
                if (e.key === "Enter") void send(answer);
              }}
            />
            <button type="button" disabled={busy || !answer.trim()} onClick={() => void send(answer)}>
              {t("botz.answer", { defaultValue: "Answer" })}
            </button>
          </div>
          {error && <div className="botz-error">{error}</div>}
        </div>
      )}
      {view.attempts.length > 0 && (
        <details>
          <summary>{t("botz.attempts", { defaultValue: "Attempts ({{n}})", n: view.attempts.length })}</summary>
          <ol className="botz-attempt-list">
            {view.attempts.map((a, i) => (
              <li key={a.id} className={`${attemptLabel(a)} ${attemptIsFailure(a) ? "failed" : ""}`}>
                <span className="botz-attempt-head">
                  #{i + 1} · {attemptLabel(a)} · {clock(a.started_at)}
                </span>
                {a.summary && <span className="botz-attempt-summary">{a.summary.slice(0, 280)}</span>}
                {a.files_modified.length > 0 && <span className="botz-attempt-files">{a.files_modified.join(", ")}</span>}
              </li>
            ))}
          </ol>
        </details>
      )}
    </div>
  );
}