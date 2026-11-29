import fs from "node:fs";
import os from "node:os";
import path from "node:path";

// Everything flock v3 writes lives under one folder: `~/.flock-v3`, or
// `FLOCK_HOME` when set (tests and a second instance beside the installed one).
// v2's `~/.flock` is left alone, so both can run on the same machine.

export interface Paths {
  root: string;
  /** The ledger's collections, one append-only file each. */
  ledger: string;
  /** Per-agent launch files: hooks, MCP config, role prompt. */
  agents: string;
  /** Where each team's lead runs: a neutral folder, since a team is not a repo. */
  teams: string;
  /** Where the front desk runs. */
  desk: string;
  worktrees: string;
  attachments: string;
  log: string;
}

export function resolvePaths(): Paths {
  const root = process.env.FLOCK_HOME?.trim() || path.join(os.homedir(), ".flock-v3");
  const p: Paths = {
    root,
    ledger: path.join(root, "ledger"),
    agents: path.join(root, "agents"),
    teams: path.join(root, "teams"),
    desk: path.join(root, "desk"),
    worktrees: path.join(root, "worktrees"),
    attachments: path.join(root, "attachments"),
    log: path.join(root, "flock.log"),
  };
  for (const dir of [p.root, p.ledger, p.agents, p.teams, p.desk, p.worktrees, p.attachments]) {
    fs.mkdirSync(dir, { recursive: true });
  }
  return p;
}

/** A name that is safe as one path segment. */
export function slug(s: string, max = 40): string {
  const out = s
    .toLowerCase()
    .normalize("NFKD")
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, max)
    .replace(/-+$/g, "");
  return out || "x";
}

let logPath: string | null = null;

export function setLogPath(p: string): void {
  logPath = p;
  // Start each run with a file that cannot grow without bound across runs.
  try {
    if (fs.existsSync(p) && fs.statSync(p).size > 2 * 1024 * 1024) fs.truncateSync(p, 0);
  } catch {
    /* logging is best-effort */
  }
}

export function log(...parts: unknown[]): void {
  const line = `${new Date().toISOString()} ${parts
    .map((x) => (typeof x === "string" ? x : x instanceof Error ? (x.stack ?? x.message) : JSON.stringify(x)))
    .join(" ")}\n`;
  if (process.env.FLOCK_DEBUG) process.stderr.write(line);
  if (!logPath) return;
  try {
    fs.appendFileSync(logPath, line);
  } catch {
    /* logging is best-effort */
  }
}
