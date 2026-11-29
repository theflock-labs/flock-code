import { execFile } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import type { Checkout, Repo } from "../shared/types";
import { slug } from "./paths";

// Where a task's work happens.
//
// With worktree isolation each task gets its own checkout and branch per
// repository, so three engineers can change one repository at once and each
// change is one reviewable branch. Nothing here pushes, merges or deletes:
// branches and worktrees are left for the lead (and you) to decide about.

let gitEnv: Record<string, string> | undefined;

export function setGitEnv(env: Record<string, string>): void {
  // A git that needs credentials must fail, not wait for a prompt nobody sees.
  gitEnv = { ...env, GIT_TERMINAL_PROMPT: "0" };
}

function git(cwd: string, args: string[], timeout = 20000): Promise<{ ok: boolean; out: string; err: string }> {
  return new Promise((resolve) => {
    execFile("git", ["-C", cwd, ...args], { timeout, env: gitEnv, maxBuffer: 8 * 1024 * 1024 }, (error, stdout, stderr) => {
      resolve({ ok: !error, out: String(stdout).trim(), err: String(stderr).trim() || (error?.message ?? "") });
    });
  });
}

export async function isRepo(dir: string): Promise<boolean> {
  if (!fs.existsSync(dir)) return false;
  const r = await git(dir, ["rev-parse", "--is-inside-work-tree"]);
  return r.ok && r.out === "true";
}

export async function currentBranch(dir: string): Promise<string> {
  const r = await git(dir, ["rev-parse", "--abbrev-ref", "HEAD"]);
  return r.ok ? r.out : "";
}

/** What new work is cut from: the remote's default branch as last fetched,
 *  else the local branch of that name, else whatever is checked out. */
export async function baseRef(dir: string): Promise<string> {
  const head = await git(dir, ["symbolic-ref", "--quiet", "--short", "refs/remotes/origin/HEAD"]);
  if (head.ok && head.out) return head.out;
  for (const name of ["main", "master", "develop"]) {
    const remote = await git(dir, ["rev-parse", "--verify", "--quiet", `refs/remotes/origin/${name}`]);
    if (remote.ok) return `origin/${name}`;
  }
  for (const name of ["main", "master"]) {
    const local = await git(dir, ["rev-parse", "--verify", "--quiet", `refs/heads/${name}`]);
    if (local.ok) return name;
  }
  return (await currentBranch(dir)) || "HEAD";
}

async function branchExists(dir: string, branch: string): Promise<boolean> {
  return (await git(dir, ["rev-parse", "--verify", "--quiet", `refs/heads/${branch}`])).ok;
}

export interface CheckoutRequest {
  repo: Repo;
  taskKey: string;
  taskTitle: string;
  teamKey: string;
  worktreesDir: string;
  isolate: boolean;
}

/** The checkout a task uses in a repository, created if it has none yet. */
export async function ensureCheckout(req: CheckoutRequest): Promise<Checkout> {
  const { repo } = req;
  if (!fs.existsSync(repo.path)) throw new Error(`Repository folder is missing: ${repo.path}`);
  const repoIsGit = await isRepo(repo.path);

  if (!req.isolate || !repoIsGit) {
    const branch = repoIsGit ? await currentBranch(repo.path) : "";
    return { repoId: repo.id, path: repo.path, branch, base: branch, worktree: false };
  }

  const base = await baseRef(repo.path);
  const branch = `flock/${req.taskKey.toLowerCase()}-${slug(req.taskTitle, 32)}`;
  const dir = path.join(req.worktreesDir, slug(req.teamKey), req.taskKey.toLowerCase(), slug(repo.name));

  if (fs.existsSync(path.join(dir, ".git"))) {
    return { repoId: repo.id, path: dir, branch: (await currentBranch(dir)) || branch, base, worktree: true };
  }
  fs.mkdirSync(path.dirname(dir), { recursive: true });
  // A worktree whose folder was deleted by hand still holds its branch.
  await git(repo.path, ["worktree", "prune"]);

  const exists = await branchExists(repo.path, branch);
  const args = exists
    ? ["worktree", "add", dir, branch]
    : // --no-track: a branch cut from origin/main must not push to main by default.
      ["worktree", "add", "--no-track", "-b", branch, dir, base];
  const r = await git(repo.path, args, 60000);
  if (!r.ok) throw new Error(`Could not create a worktree for ${repo.name}: ${r.err.split("\n").pop()}`);
  return { repoId: repo.id, path: dir, branch, base, worktree: true };
}

/** A short description of what a checkout holds beyond its base, for the
 *  ledger: "3 commits, 5 files changed (+120 −14)". Empty when nothing. */
export async function describeChanges(c: Checkout): Promise<string> {
  if (!c.branch || !fs.existsSync(c.path)) return "";
  const range = c.base && c.base !== c.branch ? `${c.base}...HEAD` : "";
  if (!range) {
    const dirty = await git(c.path, ["status", "--porcelain"]);
    const n = dirty.ok && dirty.out ? dirty.out.split("\n").length : 0;
    return n ? `${n} uncommitted ${n === 1 ? "change" : "changes"}` : "";
  }
  const count = await git(c.path, ["rev-list", "--count", range]);
  const stat = await git(c.path, ["diff", "--shortstat", range]);
  const commits = count.ok ? Number(count.out) : 0;
  const parts: string[] = [];
  if (commits) parts.push(`${commits} ${commits === 1 ? "commit" : "commits"}`);
  if (stat.ok && stat.out) {
    const files = stat.out.match(/(\d+) files? changed/)?.[1];
    const add = stat.out.match(/(\d+) insertions?/)?.[1] ?? "0";
    const del = stat.out.match(/(\d+) deletions?/)?.[1] ?? "0";
    if (files) parts.push(`${files} ${files === "1" ? "file" : "files"} changed (+${add} −${del})`);
  }
  const dirty = await git(c.path, ["status", "--porcelain"]);
  if (dirty.ok && dirty.out) parts.push("uncommitted changes");
  return parts.join(", ");
}

/** Whether a checkout holds changes that are not committed. */
export async function isDirty(dir: string): Promise<boolean> {
  if (!fs.existsSync(dir)) return false;
  const r = await git(dir, ["status", "--porcelain"]);
  return r.ok && r.out.length > 0;
}
