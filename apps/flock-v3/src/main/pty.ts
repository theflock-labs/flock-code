import { EventEmitter } from "node:events";
import fs from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import * as nodePty from "node-pty";
import type { Id } from "../shared/types";
import { log } from "./paths";

// One pseudo-terminal per running agent.
//
// The window only draws the terminal you are looking at. Every other agent's
// output stops here, in a bounded ring, so twenty busy agents cost twenty
// rings and no rendering. Opening an agent replays its ring and then asks the
// program to repaint.

/** Bytes of recent output kept per agent for replay. */
const RING_BYTES = 384 * 1024;

const DEFAULT_COLS = 120;
const DEFAULT_ROWS = 36;

let helperChecked = false;

/** node-pty starts programs through a small helper binary, and its published
 *  package ships that helper without the execute bit: every spawn then fails
 *  with "posix_spawnp failed". Set the bit once, wherever the helper is. */
function ensureSpawnHelper(): void {
  if (helperChecked || process.platform === "win32") return;
  helperChecked = true;
  try {
    const root = path.dirname(createRequire(import.meta.url).resolve("node-pty/package.json"));
    const candidates = [
      path.join(root, "prebuilds", `${process.platform}-${process.arch}`, "spawn-helper"),
      path.join(root, "build", "Release", "spawn-helper"),
    ].map((p) => p.replace(`app.asar${path.sep}`, `app.asar.unpacked${path.sep}`));
    for (const file of candidates) {
      if (!fs.existsSync(file)) continue;
      const mode = fs.statSync(file).mode;
      if ((mode & 0o111) !== 0o111) fs.chmodSync(file, mode | 0o755);
    }
  } catch (e) {
    log("spawn helper check failed", e);
  }
}

interface Session {
  pty: nodePty.IPty;
  ring: string[];
  ringBytes: number;
  cols: number;
  rows: number;
  /** Last moment the program wrote anything. */
  lastOutput: number;
  /** Set when flock asked for the exit, so it is not reported as a crash. */
  expected: boolean;
}

export interface SpawnOptions {
  file: string;
  args: string[];
  cwd: string;
  env: Record<string, string>;
}

export interface PtyEvents {
  data: [id: Id, chunk: string];
  exit: [id: Id, info: { code: number; signal?: number; expected: boolean; tail: string }];
}

export class PtyManager extends EventEmitter<PtyEvents> {
  private sessions = new Map<Id, Session>();

  has(id: Id): boolean {
    return this.sessions.has(id);
  }

  spawn(id: Id, opts: SpawnOptions): void {
    if (this.sessions.has(id)) throw new Error(`agent ${id} already has a terminal`);
    ensureSpawnHelper();
    const pty = nodePty.spawn(opts.file, opts.args, {
      name: "xterm-256color",
      cols: DEFAULT_COLS,
      rows: DEFAULT_ROWS,
      cwd: opts.cwd,
      env: opts.env,
    });
    const s: Session = {
      pty,
      ring: [],
      ringBytes: 0,
      cols: DEFAULT_COLS,
      rows: DEFAULT_ROWS,
      lastOutput: Date.now(),
      expected: false,
    };
    this.sessions.set(id, s);

    pty.onData((chunk) => {
      s.lastOutput = Date.now();
      s.ring.push(chunk);
      s.ringBytes += chunk.length;
      while (s.ringBytes > RING_BYTES && s.ring.length > 1) {
        s.ringBytes -= s.ring.shift()!.length;
      }
      this.emit("data", id, chunk);
    });
    pty.onExit(({ exitCode, signal }) => {
      // Only if this is still the session we know: a restart may have replaced it.
      if (this.sessions.get(id) === s) this.sessions.delete(id);
      this.emit("exit", id, {
        code: exitCode,
        signal: signal || undefined,
        expected: s.expected,
        tail: plainTail(s.ring.join(""), 600),
      });
    });
  }

  /** What is on the agent's screen, as bytes to replay into a fresh terminal. */
  replay(id: Id): string {
    const s = this.sessions.get(id);
    if (!s) return "";
    const text = s.ring.join("");
    // The ring is cut at chunk boundaries, which can fall inside an escape
    // sequence; start at the first line break so the first thing drawn is whole.
    if (s.ringBytes >= RING_BYTES) {
      const nl = text.indexOf("\n");
      if (nl >= 0 && nl < 4096) return text.slice(nl + 1);
    }
    return text;
  }

  write(id: Id, data: string): void {
    this.sessions.get(id)?.pty.write(data);
  }

  resize(id: Id, cols: number, rows: number): void {
    const s = this.sessions.get(id);
    if (!s) return;
    cols = Math.max(20, Math.min(400, Math.floor(cols)));
    rows = Math.max(5, Math.min(200, Math.floor(rows)));
    if (s.cols === cols && s.rows === rows) return;
    s.cols = cols;
    s.rows = rows;
    try {
      s.pty.resize(cols, rows);
    } catch (e) {
      log("resize failed", id, e);
    }
  }

  /** Make a full-screen program draw its screen again: a size change it cannot
   *  ignore, back to the size it had. */
  repaint(id: Id): void {
    const s = this.sessions.get(id);
    if (!s) return;
    try {
      s.pty.resize(Math.max(20, s.cols - 1), s.rows);
      setTimeout(() => {
        if (this.sessions.get(id) === s) {
          try {
            s.pty.resize(s.cols, s.rows);
          } catch {
            /* gone */
          }
        }
      }, 60);
    } catch {
      /* gone */
    }
  }

  quietFor(id: Id): number {
    const s = this.sessions.get(id);
    return s ? Date.now() - s.lastOutput : Infinity;
  }

  /** End the program. `expected` marks it as flock's own doing. */
  kill(id: Id, expected = true): void {
    const s = this.sessions.get(id);
    if (!s) return;
    s.expected = expected;
    try {
      s.pty.kill("SIGHUP");
    } catch {
      /* already gone */
    }
    // A program that ignores the hangup does not get to stay.
    setTimeout(() => {
      if (this.sessions.get(id) === s) {
        try {
          s.pty.kill("SIGKILL");
        } catch {
          /* gone */
        }
      }
    }, 4000);
  }

  killAll(): void {
    for (const [id, s] of this.sessions) {
      s.expected = true;
      try {
        s.pty.kill("SIGHUP");
      } catch {
        /* gone */
      }
      this.sessions.delete(id);
    }
  }

  /** Paste text at the program's prompt and submit it.
   *
   *  As a bracketed paste, so line breaks in it are text and not "submit", and
   *  with every control character removed first, so nothing in the text can
   *  end the paste early and type keys of its own. Enter follows after a beat:
   *  sent in the same write it is taken as part of the paste. */
  submit(id: Id, text: string): void {
    const s = this.sessions.get(id);
    if (!s) return;
    const clean = sanitizeForPaste(text);
    s.pty.write(`\x1b[200~${clean}\x1b[201~`);
    const settle = Math.min(1500, 350 + Math.floor(clean.length / 40));
    setTimeout(() => {
      if (this.sessions.get(id) === s) s.pty.write("\r");
    }, settle);
  }
}

/** Text that is safe inside a bracketed paste: no escape or other control
 *  characters except tab and line feed. */
export function sanitizeForPaste(text: string): string {
  return text
    .replace(/\r\n?/g, "\n")
    // eslint-disable-next-line no-control-regex
    .replace(/[\u0000-\u0008\u000b-\u001f\u007f\u0080-\u009f]/g, "");
}

/** The last readable characters of terminal output, escape sequences removed. */
export function plainTail(raw: string, max: number): string {
  const text = raw
    // eslint-disable-next-line no-control-regex
    .replace(/\u001b\][^\u0007\u001b]*(?:\u0007|\u001b\\)/g, "")
    // eslint-disable-next-line no-control-regex
    .replace(/\u001b\[[0-?]*[ -/]*[@-~]/g, "")
    // eslint-disable-next-line no-control-regex
    .replace(/\u001b[@-_]/g, "")
    // eslint-disable-next-line no-control-regex
    .replace(/[\u0000-\u0008\u000b-\u001f\u007f]/g, "")
    .replace(/[ \t]+\n/g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
  return text.length > max ? text.slice(-max) : text;
}
