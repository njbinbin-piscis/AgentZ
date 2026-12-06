import { sendWhenGateFree } from "../workz/taskGate";
import { chatSend, onChatEvent, SESSION_SOURCE_WORKZ, type AgentEvent } from "../../services/tauri/chat";
import { botzGetBot, botzHomeDir, botzSaveBot, type BotProfile, type BotRoutine } from "../../services/tauri/botz";

export const localDate = (d: Date) =>
  `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;

/** Whether a routine should fire at `now`. Daily routines fire once per day after their time. */
export function isRoutineDue(r: BotRoutine, now: Date): boolean {
  if (!r.enabled || !r.prompt.trim()) return false;
  const last = r.last_run_at ? new Date(r.last_run_at) : null;
  if (r.kind === "interval") {
    const minutes = Math.max(1, r.minutes ?? 60);
    return !last || now.getTime() - last.getTime() >= minutes * 60_000;
  }
  const m = /^(\d{1,2}):(\d{2})$/.exec((r.time ?? "").trim());
  if (!m) return false;
  const slot = new Date(now);
  slot.setHours(Number(m[1]), Number(m[2]), 0, 0);
  return now >= slot && (!last || last < slot);
}

/** Tokens used today, resetting the counter when the day changes. */
export function usageToday(p: BotProfile, today: string): number {
  return p.usage_date === today ? p.usage_tokens : 0;
}

export const monthKey = (today: string) => today.slice(0, 7);

export function usageMonth(p: BotProfile, today: string): number {
  return p.month_key === monthKey(today) ? (p.month_tokens ?? 0) : 0;
}

export function overBudget(p: BotProfile, today: string): boolean {
  if (p.daily_token_budget > 0 && usageToday(p, today) >= p.daily_token_budget) return true;
  const monthly = p.monthly_token_budget ?? 0;
  return monthly > 0 && usageMonth(p, today) >= monthly;
}

/** Highest used share (0..1+) across the daily and monthly caps; 0 when unlimited. */
export function budgetRatio(p: BotProfile, today: string): number {
  const d = p.daily_token_budget > 0 ? usageToday(p, today) / p.daily_token_budget : 0;
  const m = (p.monthly_token_budget ?? 0) > 0 ? usageMonth(p, today) / (p.monthly_token_budget ?? 1) : 0;
  return Math.max(d, m);
}

export type BudgetLevel = "ok" | "warn" | "paused";
export function budgetLevel(p: BotProfile, today: string): BudgetLevel {
  const r = budgetRatio(p, today);
  return r >= 1 ? "paused" : r >= 0.8 ? "warn" : "ok";
}

export function addUsage(p: BotProfile, today: string, tokens: number): BotProfile {
  const add = Math.max(0, tokens);
  return {
    ...p,
    usage_date: today,
    usage_tokens: usageToday(p, today) + add,
    month_key: monthKey(today),
    month_tokens: usageMonth(p, today) + add,
  };
}

const MEMORY_RE = /<memory>([\s\S]*?)<\/memory>/i;

/** Pull a `<memory>…</memory>` rewrite out of a reply. */
export function extractMemoryUpdate(reply: string): string | null {
  const m = MEMORY_RE.exec(reply);
  return m ? m[1].trim() : null;
}

export function buildBotPrompt(memory: string, text: string, routine?: string): string {
  const mem = memory.trim();
  return [
    "## Your long-term memory",
    mem || "(empty)",
    "",
    "To change your memory, end your reply with <memory>the full new memory</memory>. Keep it short: facts about the user, ongoing goals and decisions worth remembering across sessions.",
    routine ? `\n## Scheduled routine: ${routine}` : "",
    "",
    "## Message",
    text,
  ].join("\n");
}

const busyBots = new Set<string>();
export const isBotBusy = (id: string) => busyBots.has(id);

export interface BotSendResult {
  ok: boolean;
  reply: string;
  profile: BotProfile;
  error?: string;
}

/**
 * Run one turn in the bot's home thread: memory injected, token usage counted
 * against the daily budget, `<memory>` rewrites persisted.
 */
export async function sendToBot(opts: {
  agentId: string;
  text: string;
  routine?: BotRoutine;
  preferZh?: boolean;
  taskKey?: string;
  /** Return false to stop waiting behind a held session gate (user pressed Stop). */
  shouldContinue?: () => boolean;
}): Promise<BotSendResult> {
  const { agentId, text, routine } = opts;
  if (busyBots.has(agentId)) {
    return { ok: false, reply: "", profile: await botzGetBot(agentId), error: "busy" };
  }
  let profile = await botzGetBot(agentId);
  const today = localDate(new Date());
  if (overBudget(profile, today)) {
    return { ok: false, reply: "", profile, error: "budget" };
  }
  busyBots.add(agentId);
  let unlisten: (() => void) | undefined;
  try {
    const homeDir = await botzHomeDir();
    if (!profile.home_session_id) {
      profile = await botzSaveBot({ ...profile, home_session_id: crypto.randomUUID() });
    }
    const sessionId = profile.home_session_id!;
    let tokens = 0;
    unlisten = await onChatEvent((env) => {
      if (env.sessionId !== sessionId || env.channel !== "agent_event") return;
      const evt = env.payload as AgentEvent;
      if (evt.type === "done") tokens += evt.total_input_tokens + evt.total_output_tokens;
    });
    // A background continuation or heartbeat may hold this session's gate:
    // wait behind it (as CodeZ does) instead of failing the message.
    const res = await sendWhenGateFree(
      () =>
        chatSend({
          // A slash command only expands when it opens the prompt, so it skips the memory preamble.
          prompt: !routine && text.trimStart().startsWith("/") ? text : buildBotPrompt(profile.memory, text, routine?.name),
          displayPrompt: routine ? `⏰ ${routine.name}\n${text}` : text,
          sessionId,
          projectDir: homeDir,
          chatMode: "agent",
          clearPlan: false,
          taskKey: opts.taskKey ?? null,
          agentId,
          sessionSource: SESSION_SOURCE_WORKZ,
          preferZh: opts.preferZh ?? null,
        }),
      opts.shouldContinue,
    );
    const fresh = await botzGetBot(agentId);
    let next = addUsage(fresh, today, tokens);
    const mem = extractMemoryUpdate(res.response_text);
    if (mem !== null) next = { ...next, memory: mem };
    if (routine) {
      next = {
        ...next,
        routines: next.routines.map((r) => (r.id === routine.id ? { ...r, last_run_at: new Date().toISOString() } : r)),
      };
    }
    next = await botzSaveBot(next);
    return { ok: res.ok, reply: res.response_text, profile: next };
  } catch (e) {
    if (routine) {
      // Record the attempt so a failing routine waits for its next slot instead of retrying every tick.
      const fresh = await botzGetBot(agentId).catch(() => profile);
      profile = await botzSaveBot({
        ...fresh,
        routines: fresh.routines.map((r) => (r.id === routine.id ? { ...r, last_run_at: new Date().toISOString() } : r)),
      }).catch(() => fresh);
    }
    return { ok: false, reply: "", profile, error: String(e) };
  } finally {
    unlisten?.();
    busyBots.delete(agentId);
  }
}

/** Time (ms) of an ISO or SQLite-style timestamp; 0 when unreadable. */
export function timestampMs(value: string | null | undefined): number {
  if (!value) return 0;
  let s = value.trim();
  if (!/[Zz]$/.test(s) && !/[+-]\d{2}:?\d{2}$/.test(s)) s = `${s.replace(" ", "T")}Z`;
  const ms = new Date(s).getTime();
  return Number.isNaN(ms) ? 0 : ms;
}

/**
 * Bots with the most recent conversation first. Bots that never talked keep their
 * original relative order after the others.
 */
export function sortBotsByLastChat<T extends { id: string }>(bots: T[], lastChat: Record<string, number>): T[] {
  return bots
    .map((bot, index) => ({ bot, index, at: lastChat[bot.id] ?? 0 }))
    .sort((a, b) => b.at - a.at || a.index - b.index)
    .map((x) => x.bot);
}
