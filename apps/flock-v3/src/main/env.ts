import { execFile } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { log } from "./paths";

// The environment agents run in.
//
// Two things go wrong when a desktop app starts command-line tools. Launched
// from the Dock it has the system's bare PATH, so `claude`, `git` and `gh` are
// not found. Launched from a terminal that is itself an agent's (a dev build
// run from Claude Code), it inherits that session's identity, and every agent
// it starts believes it is a child of that session: v2 lost transcripts to
// exactly this. So the PATH is taken from the user's login shell, and whatever
// describes the launching session is dropped.

let shellPath: string | null = null;

/** Ask the login shell for its PATH, once. Falls back to the current PATH plus
 *  the usual install locations. */
export async function resolveShellPath(): Promise<string> {
  if (shellPath) return shellPath;
  const fallback = [
    process.env.PATH ?? "",
    path.join(os.homedir(), ".local/bin"),
    path.join(os.homedir(), ".claude/local"),
    "/opt/homebrew/bin",
    "/usr/local/bin",
    "/usr/bin",
    "/bin",
  ]
    .filter(Boolean)
    .join(":");
  if (process.platform === "win32") return (shellPath = process.env.PATH ?? "");

  const shell = process.env.SHELL || "/bin/zsh";
  const mark = "__FLOCK_PATH__";
  const found = await new Promise<string | null>((resolve) => {
    execFile(
      shell,
      ["-ilc", `printf '%s' "${mark}$PATH${mark}"`],
      { timeout: 6000, env: { ...process.env, TERM: "dumb" } },
      (err, stdout) => {
        if (err) log("shell PATH lookup failed:", err.message);
        const m = String(stdout ?? "").match(new RegExp(`${mark}(.*?)${mark}`, "s"));
        resolve(m?.[1]?.trim() || null);
      },
    );
  });
  shellPath = found ? dedupePath(`${found}:${fallback}`) : dedupePath(fallback);
  return shellPath;
}

function dedupePath(p: string): string {
  const seen = new Set<string>();
  return p
    .split(":")
    .filter((d) => d && !seen.has(d) && (seen.add(d), true))
    .join(":");
}

/** The environment for an agent: this process's, minus what belongs to whoever
 *  started flock, plus `extra`. */
export function agentEnv(pathValue: string, extra: Record<string, string>): Record<string, string> {
  const src = process.env;
  const insideClaude = "CLAUDECODE" in src;
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(src)) {
    if (v === undefined) continue;
    if (k.startsWith("FLOCK_") || k.startsWith("CLARENCE_")) continue;
    if (k.startsWith("ELECTRON_") || k.startsWith("VITE_") || k === "NODE_ENV" || k === "NODE_OPTIONS") continue;
    if (insideClaude && (k === "CLAUDECODE" || k === "CLAUDE_PID" || k === "CLAUDE_EFFORT" || k.startsWith("CLAUDE_CODE_"))) {
      continue;
    }
    out[k] = v;
  }
  out.PATH = pathValue;
  out.TERM = "xterm-256color";
  out.COLORTERM = "truecolor";
  if (!out.LANG) out.LANG = "en_US.UTF-8";
  // Repositories an agent reaches with --add-dir bring their CLAUDE.md along.
  out.CLAUDE_CODE_ADDITIONAL_DIRECTORIES_CLAUDE_MD = "1";
  return { ...out, ...extra };
}

export type ClaudeInfo = { path: string; version: string } | { error: string };

/** Find the `claude` to run: the one named in settings, or the first on PATH. */
export async function findClaude(configured: string, pathValue: string): Promise<ClaudeInfo> {
  const candidates: string[] = [];
  if (configured.trim()) candidates.push(configured.trim().replace(/^~(?=\/)/, os.homedir()));
  else {
    const exe = process.platform === "win32" ? ["claude.exe", "claude.cmd"] : ["claude"];
    for (const dir of pathValue.split(path.delimiter)) for (const e of exe) candidates.push(path.join(dir, e));
  }
  for (const c of candidates) {
    try {
      fs.accessSync(c, fs.constants.X_OK);
    } catch {
      continue;
    }
    const version = await new Promise<string | null>((resolve) => {
      execFile(c, ["--version"], { timeout: 8000, env: agentEnv(pathValue, {}) }, (err, stdout) => {
        resolve(err ? null : String(stdout).trim().split("\n")[0] || null);
      });
    });
    if (version) return { path: c, version };
  }
  return {
    error: configured.trim()
      ? `No working Claude Code at ${configured.trim()}.`
      : "Claude Code was not found. Install it (claude.com/claude-code) or set its path in Settings.",
  };
}
