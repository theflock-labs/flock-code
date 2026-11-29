import { useSyncExternalStore } from "react";
import type { Id } from "../../shared/types";

// What you have already looked at: for each team, the moment you last had its
// chat open. Home uses it to show only what is new. It is a convenience kept
// with the window, not part of the ledger: losing it loses nothing but the
// "new" marks.

type Seen = Readonly<Record<Id, number>>;

const KEY = "flock:seen";

function load(): Seen {
  try {
    const v = JSON.parse(localStorage.getItem(KEY) ?? "{}") as unknown;
    return v && typeof v === "object" ? (v as Seen) : {};
  } catch {
    return {};
  }
}

let seen: Seen = load();
const listeners = new Set<() => void>();

function set(next: Seen): void {
  seen = next;
  try {
    localStorage.setItem(KEY, JSON.stringify(next));
  } catch {
    /* a preference */
  }
  for (const l of listeners) l();
}

export function useSeen(): Seen {
  return useSyncExternalStore(
    (cb) => {
      listeners.add(cb);
      return () => listeners.delete(cb);
    },
    () => seen,
  );
}

/** Replace every marker at once (the demo page sets a known starting point). */
export function setSeen(next: Record<Id, number>): void {
  set(next);
}

/** You are looking at this team's chat now. */
export function markSeen(teamId: Id, at = Date.now()): void {
  if ((seen[teamId] ?? 0) >= at) return;
  set({ ...seen, [teamId]: at });
}

export function markAllSeen(teamIds: Id[]): void {
  const now = Date.now();
  const next: Record<Id, number> = { ...seen };
  for (const id of teamIds) next[id] = now;
  set(next);
}

/** A team met for the first time starts as "read up to now", so its history
 *  is not announced as news. */
export function firstSight(teamIds: Id[]): void {
  const missing = teamIds.filter((id) => seen[id] === undefined);
  if (!missing.length) return;
  const now = Date.now();
  const next: Record<Id, number> = { ...seen };
  for (const id of missing) next[id] = now;
  set(next);
}
