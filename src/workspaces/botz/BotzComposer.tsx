import { useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { useTranslation } from "react-i18next";
import { useInputHistory } from "../../components/useInputHistory";
import { useSlashCompletion } from "../../hooks/useSlashCompletion";
import { CODEBASE_MENTION, GRAPH_MENTION } from "../../hooks/useAtMention";

export function mentionAt(text: string, caret: number): { start: number; query: string } | null {
  const match = /(^|\s)@([^\s@]*)$/.exec(text.slice(0, caret));
  if (!match) return null;
  return { start: caret - match[2].length - 1, query: match[2] };
}

/** Same ↑/↓ rule as the CodeZ and WorkZ composers: only at the very start or end of the text. */
export function shouldRecallHistory(key: "ArrowUp" | "ArrowDown", start: number, end: number, length: number): boolean {
  if (key === "ArrowUp") return start === 0 && end === 0;
  return start === length && end === length;
}

/**
 * The BotZ chat input. Like CodeZ and WorkZ it completes `@` (members, plus `@codebase` and
 * `@graph`) and `/` commands with ↑/↓ and Enter/Tab, and recalls earlier messages with ↑/↓.
 */
export function BotzComposer({
  value,
  onChange,
  onSubmit,
  busy,
  onStop,
  placeholder,
  canSend,
  sendLabel,
  stopLabel,
  hint,
  names,
  toolbar,
  historyKey,
  slashCommands = false,
}: {
  value: string;
  onChange: (value: string) => void;
  onSubmit: () => void;
  busy?: boolean;
  onStop?: () => void;
  placeholder: string;
  canSend: boolean;
  sendLabel: string;
  stopLabel: string;
  hint: string;
  names: string[];
  /** Pickers shown in the footer, left of the hint. */
  toolbar?: ReactNode;
  /** Storage key for ↑/↓ message recall. */
  historyKey: string;
  /** Offer `/` commands. Only where the text reaches the model as typed. */
  slashCommands?: boolean;
}) {
  const { t } = useTranslation();
  const taRef = useRef<HTMLTextAreaElement>(null);
  const [caret, setCaret] = useState(value.length);
  const [mentionActive, setMentionActive] = useState(0);
  const history = useInputHistory(historyKey);
  const { slash, slashMatches, pickSlash, slashLabel, detectSlash, handleSlashKeyDown } = useSlashCompletion(
    (fn) => onChange(fn(value)),
    taRef,
  );
  const at = mentionAt(value, caret);
  const matches = useMemo(() => {
    if (!at) return [];
    const q = at.query.toLowerCase();
    const pool = [...names, ...(slashCommands ? [CODEBASE_MENTION, GRAPH_MENTION] : [])];
    return pool.filter((name) => name.toLowerCase().includes(q)).slice(0, 8);
  }, [at, names, slashCommands]);

  useEffect(() => setMentionActive(0), [at?.query]);

  useEffect(() => {
    const ta = taRef.current;
    if (!ta) return;
    ta.style.height = "auto";
    ta.style.height = `${Math.min(ta.scrollHeight, 140)}px`;
  }, [value]);

  const pick = (name: string) => {
    if (!at) return;
    const next = `${value.slice(0, at.start)}@${name} ${value.slice(caret)}`;
    const nextCaret = at.start + name.length + 2;
    onChange(next);
    setCaret(nextCaret);
    requestAnimationFrame(() => {
      const ta = taRef.current;
      ta?.focus();
      ta?.setSelectionRange(nextCaret, nextCaret);
    });
  };

  const submit = () => {
    if (!canSend) return;
    history.push(value);
    onSubmit();
  };

  const track = (el: HTMLTextAreaElement, text: string) => {
    const pos = el.selectionStart ?? text.length;
    setCaret(pos);
    if (slashCommands) detectSlash(text, pos);
  };

  return (
    <div className="agentz-composer-wrap">
      <div className={`agentz-composer${busy ? " is-busy" : ""}`}>
        <textarea
          ref={taRef}
          className="agentz-composer-input"
          value={value}
          placeholder={placeholder}
          rows={1}
          onChange={(e) => {
            history.resetNavigation();
            onChange(e.target.value);
            track(e.currentTarget, e.target.value);
          }}
          onKeyUp={(e) => track(e.currentTarget, value)}
          onClick={(e) => track(e.currentTarget, value)}
          onKeyDown={(e) => {
            if (e.nativeEvent.isComposing) return;
            if (slashCommands && handleSlashKeyDown(e)) return;
            if (matches.length > 0) {
              if (e.key === "ArrowDown" || e.key === "ArrowUp") {
                e.preventDefault();
                const step = e.key === "ArrowDown" ? 1 : -1;
                setMentionActive((i) => (i + step + matches.length) % matches.length);
                return;
              }
              if ((e.key === "Enter" && !e.shiftKey) || e.key === "Tab") {
                e.preventDefault();
                pick(matches[Math.min(mentionActive, matches.length - 1)]);
                return;
              }
            }
            if (e.key === "ArrowUp" || e.key === "ArrowDown") {
              const ta = e.currentTarget;
              if (!shouldRecallHistory(e.key, ta.selectionStart, ta.selectionEnd, value.length)) return;
              const next = history.navigate(e.key === "ArrowUp" ? "up" : "down", value);
              if (next !== null) {
                e.preventDefault();
                onChange(next);
                requestAnimationFrame(() => taRef.current?.setSelectionRange(next.length, next.length));
              }
              return;
            }
            if (e.key === "Enter" && !e.shiftKey) {
              e.preventDefault();
              submit();
            }
          }}
        />
        {slashCommands && slash && slashMatches.length > 0 && matches.length === 0 && (
          <div className="botz-mention-pop" role="listbox">
            {slashMatches.map((cmd, i) => (
              <button
                key={cmd.id}
                type="button"
                className={i === slash.active ? "active" : ""}
                onMouseDown={(e) => {
                  e.preventDefault();
                  pickSlash(cmd);
                }}
              >
                {slashLabel(cmd)}
              </button>
            ))}
          </div>
        )}
        {matches.length > 0 && (
          <div className="botz-mention-pop" role="listbox">
            {matches.map((name, i) => (
              <button
                key={name}
                type="button"
                className={i === mentionActive ? "active" : ""}
                onMouseDown={(e) => {
                  e.preventDefault();
                  pick(name);
                }}
              >
                @{name}
                {name === CODEBASE_MENTION ? ` · ${t("chat.mentionCodebase")}` : name === GRAPH_MENTION ? ` · ${t("chat.mentionGraph")}` : ""}
              </button>
            ))}
          </div>
        )}
        <div className="agentz-composer-footer">
          <div className="agentz-composer-footer-left">
            {toolbar}
            <span className="botz-composer-hint">{hint}</span>
          </div>
          <div className="agentz-composer-footer-right">
            {busy && onStop ? (
              <span className="agentz-composer-stop-wrap">
                <span className="agentz-composer-stop-ring" aria-hidden />
                <button type="button" className="agentz-composer-stop-icon" onClick={onStop} title={stopLabel}>
                  <svg width="10" height="10" viewBox="0 0 24 24" fill="currentColor">
                    <rect x="6" y="6" width="12" height="12" rx="1" />
                  </svg>
                </button>
              </span>
            ) : (
              <button
                type="button"
                className={`agentz-composer-send-icon${canSend ? " ready" : ""}`}
                onClick={submit}
                disabled={!canSend}
                title={sendLabel}
              >
                <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5">
                  <path d="M12 19V5M5 12l7-7 7 7" />
                </svg>
              </button>
            )}
          </div>
        </div>
      </div>
    </div>
  );
}