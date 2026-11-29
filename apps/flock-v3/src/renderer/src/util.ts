import type { Agent, AgentStatus, Id, TaskStatus } from "../../shared/types";

// ─── Where you are in the app ────────────────────────────────────────────────

export type TeamTab = "talk" | "tasks" | "org";

export type View =
  | { page: "home" }
  | { page: "org" }
  | { page: "team"; teamId: Id; tab: TeamTab }
  | { page: "team-settings"; teamId: Id }
  | { page: "new-team" }
  | { page: "settings" };

/** What is open beside the page. */
export type Side = { kind: "agent"; agentId: Id } | { kind: "task"; taskId: Id } | null;

export function viewToHash(v: View): string {
  switch (v.page) {
    case "team":
      return `team/${v.teamId}/${v.tab}`;
    case "team-settings":
      return `team/${v.teamId}/settings`;
    default:
      return v.page;
  }
}

export function hashToView(hash: string): View | null {
  const h = hash.replace(/^#/, "");
  if (!h) return null;
  const [a, b, c] = h.split("/");
  if (a === "team" && b) {
    if (c === "settings") return { page: "team-settings", teamId: b };
    return { page: "team", teamId: b, tab: c === "tasks" || c === "org" ? c : "talk" };
  }
  if (a === "org" || a === "settings" || a === "new-team") return { page: a };
  // Older addresses: the front desk and the "needs you" list now live on Home.
  if (a === "home" || a === "desk" || a === "needs") return { page: "home" };
  return null;
}

// ─── Words ───────────────────────────────────────────────────────────────────

const TIME = new Intl.DateTimeFormat(undefined, { hour: "2-digit", minute: "2-digit" });
const DAY = new Intl.DateTimeFormat(undefined, { weekday: "long", day: "numeric", month: "long" });
const SHORT_DAY = new Intl.DateTimeFormat(undefined, { day: "numeric", month: "short" });

export function clock(at: number): string {
  return TIME.format(at);
}

export function dayLabel(at: number): string {
  const d = new Date(at);
  const now = new Date();
  const days = Math.round((new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime() - new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime()) / 86_400_000);
  if (days === 0) return "Today";
  if (days === 1) return "Yesterday";
  return DAY.format(at);
}

export function sameDay(a: number, b: number): boolean {
  return new Date(a).toDateString() === new Date(b).toDateString();
}

/** "now", "4 min", "2 h", "3 d", then a date. */
export function ago(at: number, now = Date.now()): string {
  const s = Math.max(0, Math.round((now - at) / 1000));
  if (s < 45) return "now";
  const m = Math.round(s / 60);
  if (m < 60) return `${m} min`;
  const h = Math.round(m / 60);
  if (h < 24) return `${h} h`;
  const d = Math.round(h / 24);
  if (d < 7) return `${d} d`;
  return SHORT_DAY.format(at);
}

export function statusWord(s: AgentStatus): string {
  switch (s) {
    case "starting":
      return "Starting";
    case "working":
      return "Working";
    case "idle":
      return "Idle";
    case "blocked":
      return "Needs you";
    case "asleep":
      return "Asleep";
    case "ended":
      return "Finished";
    case "failed":
      return "Stopped";
  }
}

/** What an agent is doing, in one line. */
export function agentLine(a: Agent): string {
  if (a.status === "working") return a.activity || "Thinking";
  if (a.status === "blocked" || a.status === "failed") return a.reason || statusWord(a.status);
  return statusWord(a.status);
}

export const TASK_STATUS_LABEL: Record<TaskStatus, string> = {
  backlog: "Later",
  todo: "To do",
  doing: "In progress",
  review: "In review",
  done: "Done",
  dropped: "Dropped",
};

export function plural(n: number, one: string, many = `${one}s`): string {
  return `${n} ${n === 1 ? one : many}`;
}

export function cx(...parts: (string | false | null | undefined)[]): string {
  return parts.filter(Boolean).join(" ");
}

/** The last two segments of a path: enough to recognise it. */
export function shortPath(p: string): string {
  const home = p.replace(/^\/Users\/[^/]+/, "~");
  const parts = home.split("/").filter(Boolean);
  return parts.length > 3 ? `…/${parts.slice(-2).join("/")}` : home;
}
