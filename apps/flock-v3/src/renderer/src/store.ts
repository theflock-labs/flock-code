import { useSyncExternalStore } from "react";
import { DEFAULT_SETTINGS, isLive } from "../../shared/types";
import type { Agent, Collection, Id, Message, Note, Patch, Question, Settings, Snapshot, Task, Team } from "../../shared/types";
import { api } from "./bridge";

// The ledger as the window holds it: a copy of the main process's, kept current
// by the patches it sends. Nothing here is the truth; closing the window loses
// nothing.

export interface Data {
  ready: boolean;
  settings: Settings;
  teams: Map<Id, Team>;
  agents: Map<Id, Agent>;
  notes: Map<Id, Note>;
  tasks: Map<Id, Task>;
  messages: Map<Id, Message>;
  questions: Map<Id, Question>;
}

let data: Data = {
  ready: false,
  settings: DEFAULT_SETTINGS,
  teams: new Map(),
  agents: new Map(),
  notes: new Map(),
  tasks: new Map(),
  messages: new Map(),
  questions: new Map(),
};

const listeners = new Set<() => void>();

function emit(): void {
  for (const l of listeners) l();
}

function fromSnapshot(s: Snapshot): Data {
  const index = <T extends { id: Id }>(list: T[]): Map<Id, T> => new Map(list.map((x) => [x.id, x]));
  return {
    ready: true,
    settings: s.settings,
    teams: index(s.teams),
    agents: index(s.agents),
    notes: index(s.notes),
    tasks: index(s.tasks),
    messages: index(s.messages),
    questions: index(s.questions),
  };
}

function apply(patches: Patch[]): void {
  // Copy only the collections this batch touches, so everything else keeps its
  // identity and components that read it do not re-render.
  const next: Data = { ...data };
  const copied = new Set<Collection>();
  const own = (c: Collection): Map<Id, { id: Id }> => {
    if (!copied.has(c)) {
      (next[c] as Map<Id, { id: Id }>) = new Map(next[c] as Map<Id, { id: Id }>);
      copied.add(c);
    }
    return next[c] as Map<Id, { id: Id }>;
  };
  for (const p of patches) {
    if ("settings" in p) next.settings = p.settings;
    else if ("removed" in p) own(p.collection).delete(p.removed);
    else own(p.collection).set(p.doc.id, p.doc);
  }
  data = next;
  emit();
}

let started = false;

export function startStore(): void {
  if (started) return;
  started = true;
  api.onPatch(apply);
  void api.snapshot().then((s) => {
    data = fromSnapshot(s);
    emit();
  });
}

export function useData(): Data {
  return useSyncExternalStore(
    (cb) => {
      listeners.add(cb);
      return () => listeners.delete(cb);
    },
    () => data,
  );
}

// ─── Reading the ledger ──────────────────────────────────────────────────────

export function teamsOf(d: Data): Team[] {
  return [...d.teams.values()].filter((t) => !t.archived).sort((a, b) => a.createdAt - b.createdAt);
}

export function leadOf(d: Data, teamId: Id | null): Agent | undefined {
  for (const a of d.agents.values()) {
    if (a.teamId === teamId && (teamId === null ? a.role === "chief" : a.role === "lead")) return a;
  }
  return undefined;
}

export function agentsOf(d: Data, teamId: Id | null): Agent[] {
  return [...d.agents.values()].filter((a) => a.teamId === teamId).sort((a, b) => a.createdAt - b.createdAt);
}

export function tasksOf(d: Data, teamId: Id): Task[] {
  return [...d.tasks.values()].filter((t) => t.teamId === teamId).sort((a, b) => a.createdAt - b.createdAt);
}

export function channelOf(d: Data, teamId: Id | null): Message[] {
  return [...d.messages.values()].filter((m) => m.teamId === teamId).sort((a, b) => a.at - b.at);
}

/** What is waiting on you, oldest first. */
export function openQuestions(d: Data, teamId?: Id | null): Question[] {
  return [...d.questions.values()]
    .filter((q) => q.state === "open" && (teamId === undefined || q.teamId === teamId))
    .sort((a, b) => a.at - b.at);
}

/** What happened in a team after `since` that is worth telling you: what its
 *  lead said, and anything that finished, failed or got stuck. Newest first.
 *  Your own messages and open questions are not news; they have their own place. */
export function newsOf(d: Data, teamId: Id, since: number): Message[] {
  const out: Message[] = [];
  for (const m of d.messages.values()) {
    if (m.teamId !== teamId || m.at <= since) continue;
    if (m.kind === "reply" || (m.kind === "event" && m.tone)) out.push(m);
  }
  return out.sort((a, b) => b.at - a.at);
}

export interface TeamPulse {
  working: number;
  live: number;
  waiting: number;
  open: number;
  review: number;
  failed: number;
  /** Notes handed over and not yet accounted for. */
  unfiled: number;
}

export function pulseOf(d: Data, teamId: Id | null): TeamPulse {
  const p: TeamPulse = { working: 0, live: 0, waiting: 0, open: 0, review: 0, failed: 0, unfiled: 0 };
  for (const a of d.agents.values()) {
    if (a.teamId !== teamId) continue;
    if (a.status === "working" || a.status === "starting") p.working += 1;
    if (isLive(a)) p.live += 1;
    if (a.status === "failed") p.failed += 1;
  }
  for (const q of d.questions.values()) if (q.teamId === teamId && q.state === "open") p.waiting += 1;
  for (const t of d.tasks.values()) {
    if (t.teamId !== teamId) continue;
    if (t.status === "todo" || t.status === "doing" || t.status === "review") p.open += 1;
    if (t.status === "review") p.review += 1;
  }
  for (const n of d.notes.values()) if (n.teamId === teamId && n.state !== "filed") p.unfiled += 1;
  return p;
}

/** A team's state in a few words, for its row in the sidebar. */
export function pulseLine(p: TeamPulse, unread = 0): string {
  if (p.waiting) return p.waiting === 1 ? "Needs you" : `${p.waiting} need you`;
  if (p.failed) return "An agent stopped";
  const parts: string[] = [];
  if (unread) parts.push(`${unread} new`);
  if (p.working) parts.push(`${p.working} working`);
  if (p.review) parts.push(`${p.review} in review`);
  else if (p.open && !p.working) parts.push(`${p.open} open`);
  return parts.join(" · ") || "Idle";
}
