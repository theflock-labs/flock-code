import { execFileSync } from "node:child_process";
import { EventEmitter } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { beforeEach, describe, expect, test } from "vitest";
import type { Agent, Id, TeamDraft } from "../src/shared/types";
import { Orchestrator } from "../src/main/orchestrator";
import { resolvePaths, type Paths } from "../src/main/paths";
import { sanitizeForPaste, type PtyManager } from "../src/main/pty";
import { Store } from "../src/main/store";
import { callTool, toolsFor } from "../src/main/tools";

// The promises the product makes, checked without starting a single agent:
// what you say is kept and must be accounted for, gates cannot be skipped,
// and an agent can only do what its place in the organisation allows.

/** A terminal that records what would have been run and typed. */
class FakePty extends EventEmitter {
  spawned = new Map<Id, { file: string; args: string[]; cwd: string }>();
  typed: { id: Id; text: string }[] = [];
  has(id: Id): boolean {
    return this.spawned.has(id);
  }
  spawn(id: Id, o: { file: string; args: string[]; cwd: string }): void {
    this.spawned.set(id, o);
  }
  submit(id: Id, text: string): void {
    this.typed.push({ id, text });
  }
  kill(id: Id): void {
    this.spawned.delete(id);
  }
  killAll(): void {
    this.spawned.clear();
  }
  write(): void {}
  resize(): void {}
  repaint(): void {}
  replay(): string {
    return "";
  }
  quietFor(): number {
    return 1e9;
  }
}

const never = new Promise<void>(() => {});
const tick = (ms = 30): Promise<void> => new Promise((r) => setTimeout(r, ms));

let paths: Paths;
let store: Store;
let pty: FakePty;
let o: Orchestrator;
let repo: string;

function draft(over: Partial<TeamDraft> = {}): TeamDraft {
  return {
    name: "API",
    key: "API",
    charter: "Owns the API.",
    repos: [{ name: "svc", path: repo }],
    lead: { model: "", effort: "" },
    workers: { model: "", effort: "" },
    maxWorkers: 3,
    gates: { review: true, approval: true },
    autonomy: "auto",
    isolation: "worktree",
    connectors: [],
    inheritConnectors: true,
    ...over,
  };
}

const hook = (a: Agent, event: string, extra: Record<string, unknown> = {}) => o.hook(a, { hook_event_name: event, session_id: a.sessionId, ...extra }, never);
const fresh = (a: Agent): Agent => store.get("agents", a.id)!;
const tool = (a: Agent, name: string, args: Record<string, unknown> = {}) => callTool(o, fresh(a), name, args);

/** Bring a lead up as Claude Code would: launched, session started, prompt taken. */
async function wake(lead: Agent): Promise<void> {
  await tick();
  expect(pty.has(lead.id)).toBe(true);
  await hook(lead, "SessionStart", { source: "startup" });
  await hook(lead, "UserPromptSubmit", { prompt: "…" });
}

beforeEach(() => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "flock-test-"));
  process.env.FLOCK_HOME = path.join(root, "home");
  repo = path.join(root, "svc");
  fs.mkdirSync(repo);
  fs.writeFileSync(path.join(repo, "a.txt"), "a\n");
  const git = (...a: string[]): void => void execFileSync("git", ["-C", repo, ...a], { stdio: "ignore" });
  git("init", "-b", "main");
  git("add", ".");
  git("-c", "user.name=t", "-c", "user.email=t@example.invalid", "commit", "-m", "init");

  paths = resolvePaths();
  store = new Store(paths.ledger);
  store.load();
  store.setSettings({ userName: "Sam" });
  pty = new FakePty();
  o = new Orchestrator(store, pty as unknown as PtyManager, paths);
  o.claude = async () => ({ path: "/bin/echo", version: "test" });
  o.setPort(1);
});

describe("the ledger on disk", () => {
  test("survives a restart, a torn line, and never repeats a number", () => {
    store.put("notes", { id: "n1", ref: "N-1", teamId: null, text: "hello", attachments: [], state: "captured", at: 1 });
    store.update("notes", "n1", { state: "delivered" });
    expect(store.next("note")).toBe(1);
    fs.appendFileSync(path.join(paths.ledger, "notes.jsonl"), '{"id":"n2","ref":"N-2","te');

    const again = new Store(paths.ledger);
    again.load();
    expect(again.get("notes", "n1")?.state).toBe("delivered");
    expect(again.get("notes", "n2")).toBeUndefined();
    expect(again.next("note")).toBe(2);
    expect(again.settings.userName).toBe("Sam");
  });

  test("what an agent is doing this second is not written down", () => {
    const teamId = o.createTeam(draft());
    const lead = o.leadOf(teamId)!;
    const before = fs.readFileSync(path.join(paths.ledger, "agents.jsonl"), "utf8").length;
    store.touch("agents", lead.id, { activity: "Read a.txt" });
    expect(fs.readFileSync(path.join(paths.ledger, "agents.jsonl"), "utf8").length).toBe(before);
    expect(store.get("agents", lead.id)?.activity).toBe("Read a.txt");
  });
});

describe("what you say", () => {
  test("is written down first, handed to the lead, and must be accounted for", async () => {
    const teamId = o.createTeam(draft());
    o.say(teamId, "rate limit the export endpoint");
    const note = store.all("notes")[0]!;
    expect(note.state).toBe("captured");
    expect(store.all("messages").some((m) => m.kind === "note" && m.noteId === note.id)).toBe(true);

    const lead = o.leadOf(teamId)!;
    await tick();
    // Started with the note as its first prompt, in its own words.
    const launch = pty.spawned.get(lead.id)!;
    expect(launch.args.at(-1)).toContain("rate limit the export endpoint");
    expect(launch.args.at(-1)).toContain(note.ref);
    expect(launch.args).toContain("--permission-mode");

    await hook(lead, "SessionStart", { source: "startup" });
    expect(store.get("notes", note.id)?.state).toBe("captured");
    await hook(lead, "UserPromptSubmit", { prompt: "…" });
    expect(store.get("notes", note.id)?.state).toBe("delivered");

    // The lead tries to end its turn without dealing with it: sent back.
    const blocked = await hook(lead, "Stop", { last_assistant_message: "On it." });
    expect(blocked).toMatchObject({ decision: "block" });
    expect(String(blocked?.reason)).toContain(note.ref);
    expect(store.all("messages").some((m) => m.kind === "reply")).toBe(false);

    const made = await tool(lead, "create_task", { title: "Rate-limit exports", brief: "…", note_ids: [note.ref] });
    expect(made.isError).toBe(false);
    expect(store.get("notes", note.id)).toMatchObject({ state: "filed", filed: { how: "task" } });

    expect(await hook(lead, "Stop", { last_assistant_message: "Filed as API-1." })).toBeNull();
    expect(store.all("messages").find((m) => m.kind === "reply")?.text).toBe("Filed as API-1.");
    expect(fresh(lead).status).toBe("idle");
  });

  test("reaches a lead in the middle of its turn without being typed", async () => {
    const teamId = o.createTeam(draft());
    o.say(teamId, "first thing");
    const lead = o.leadOf(teamId)!;
    await wake(lead);

    o.say(teamId, "and one more thing");
    const second = store.all("notes").find((n) => n.text === "and one more thing")!;
    expect(second.state).toBe("captured");
    expect(pty.typed).toHaveLength(0);

    const out = await hook(lead, "PostToolUse", { tool_name: "Read" });
    expect(JSON.stringify(out)).toContain("and one more thing");
    expect(store.get("notes", second.id)?.state).toBe("delivered");
    // A tool call by the session's own subagent is not the lead's ear.
    o.say(teamId, "third");
    expect(await hook(lead, "PostToolUse", { tool_name: "Read", agent_id: "sub-1" })).toBeNull();
  });

  test("is typed in only when the lead is at its prompt", async () => {
    const teamId = o.createTeam(draft());
    o.say(teamId, "first");
    const lead = o.leadOf(teamId)!;
    await wake(lead);
    await tool(lead, "resolve_notes", { note_ids: ["N-1"], how: "answered" });
    await hook(lead, "Stop", { last_assistant_message: "Done." });

    o.say(teamId, "second");
    expect(pty.typed).toHaveLength(1);
    expect(pty.typed[0]!.text).toContain("second");
  });

  test("sent to the front desk with @team goes straight to that team", () => {
    const teamId = o.createTeam(draft());
    o.say(null, "@api fix the export");
    const note = store.all("notes")[0]!;
    expect(note.teamId).toBe(teamId);
    expect(note.text).toBe("fix the export");
  });
});

describe("gates", () => {
  test("a code task cannot be closed before review and sign-off", async () => {
    const teamId = o.createTeam(draft());
    o.say(teamId, "do the thing");
    const lead = o.leadOf(teamId)!;
    await wake(lead);
    await tool(lead, "create_task", { title: "Do the thing", brief: "…", note_ids: ["N-1"] });

    const started = await tool(lead, "spawn_agent", { task_id: "API-1", role: "engineer", repo: "svc", brief: "do it" });
    expect(started.isError, started.text).toBe(false);
    const task = (): ReturnType<Store["all"]>[number] => store.all("tasks")[0]!;
    const engineer = store.all("agents").find((a) => a.role === "engineer")!;
    // Its own worktree and branch, cut from the repository.
    expect(engineer.cwd.startsWith(paths.worktrees)).toBe(true);
    expect(engineer.branch).toMatch(/^flock\/api-1-/);
    expect(fs.existsSync(path.join(engineer.cwd, "a.txt"))).toBe(true);

    expect((await tool(lead, "complete_task", { task_id: "API-1", result: "done" })).text).toContain("request_review");

    // A worker cannot end its turn without reporting.
    await hook(engineer, "SessionStart", { source: "startup" });
    await hook(engineer, "UserPromptSubmit", {});
    expect(await hook(engineer, "Stop", {})).toMatchObject({ decision: "block" });
    // "Done" with the change sitting uncommitted in the worktree is not done.
    fs.writeFileSync(path.join(engineer.cwd, "a.txt"), "changed\n");
    const early = await tool(engineer, "report", { status: "done", summary: "changed a.txt" });
    expect(early.isError).toBe(true);
    expect(early.text).toContain("uncommitted");
    execFileSync("git", ["-C", engineer.cwd, "-c", "user.name=t", "-c", "user.email=t@example.invalid", "commit", "-am", "change"], { stdio: "ignore" });
    expect((await tool(engineer, "report", { status: "done", summary: "changed a.txt, tests pass" })).isError).toBe(false);
    expect(await hook(engineer, "Stop", {})).toBeNull();

    const review = await tool(lead, "request_review", { task_id: "API-1" });
    expect(review.isError, review.text).toBe(false);
    const reviewer = store.all("agents").find((a) => a.role === "reviewer")!;
    expect(reviewer.cwd).toBe(engineer.cwd);
    expect((await tool(lead, "complete_task", { task_id: "API-1", result: "done" })).text).toContain("still in review");

    await tool(reviewer, "submit_review", { verdict: "request_changes", summary: "no test", findings: ["a.txt:1 untested"] });
    expect(task()).toMatchObject({ review: "failed" });
    expect((await tool(lead, "complete_task", { task_id: "API-1", result: "done" })).isError).toBe(true);

    await hook(reviewer, "Stop", {});
    await tool(lead, "request_review", { task_id: "API-1" });
    const second = store.all("agents").filter((a) => a.role === "reviewer").at(-1)!;
    await tool(second, "submit_review", { verdict: "approve", summary: "good" });
    expect(task()).toMatchObject({ review: "passed" });

    // Reviewed, not yet signed off.
    expect((await tool(lead, "complete_task", { task_id: "API-1", result: "done" })).text).toContain("sign-off");
    await tool(lead, "request_approval", { task_id: "API-1", summary: "changed a.txt" });
    const q = store.all("questions").find((x) => x.kind === "approval")!;
    o.answer(q.id, "Approve");
    expect(task()).toMatchObject({ approval: "passed" });

    const closed = await tool(lead, "complete_task", { task_id: "API-1", result: "done" });
    expect(closed.isError, closed.text).toBe(false);
    expect(task()).toMatchObject({ status: "done" });
    // Whoever worked on it is let go.
    expect(fresh(engineer).status).toBe("ended");
  });

  test("your own move on the board overrides them", async () => {
    const teamId = o.createTeam(draft());
    o.say(teamId, "x");
    const lead = o.leadOf(teamId)!;
    await wake(lead);
    await tool(lead, "create_task", { title: "X", brief: "…", note_ids: ["N-1"] });
    o.setTaskStatus(store.all("tasks")[0]!.id, "done");
    expect(store.all("tasks")[0]).toMatchObject({ status: "done" });
  });
});

describe("places in the organisation", () => {
  test("an agent only has the tools of its role", async () => {
    const teamId = o.createTeam(draft());
    const lead = o.leadOf(teamId)!;
    const leadTools = toolsFor("lead").map((t) => t.name);
    expect(leadTools).toContain("spawn_agent");
    expect(leadTools).not.toContain("report");
    expect(toolsFor("engineer").map((t) => t.name)).toEqual(["task", "report"]);
    expect(toolsFor("reviewer").map((t) => t.name)).toEqual(["task", "submit_review"]);
    expect(toolsFor("chief").map((t) => t.name)).toContain("route");

    // The role is the one in the ledger for the caller's secret, not one it claims.
    const worker = store.put("agents", { ...lead, id: "worker-1", role: "engineer", name: "Worker", parentId: lead.id });
    const denied = await callTool(o, worker, "create_task", { title: "x", brief: "y" });
    expect(denied.isError).toBe(true);
    expect(denied.text).toContain("no tool");
    expect((await callTool(o, worker, "spawn_agent", { task_id: "API-1", role: "engineer", repo: "svc", brief: "b" })).isError).toBe(true);
    expect((await callTool(o, lead, "submit_review", { verdict: "approve", summary: "self-approved" })).isError).toBe(true);
    expect(store.all("tasks")).toHaveLength(0);
  });

  test("a lead asks another team through the ledger, and hears back", async () => {
    const apiId = o.createTeam(draft());
    const sreId = o.createTeam(draft({ name: "SRE", key: "SRE", gates: { review: false, approval: false } }));
    const api = o.leadOf(apiId)!;
    o.say(apiId, "we need a tenant facet in datadog");
    await wake(api);

    const asked = await tool(api, "ask_team", { team: "SRE", request: "Please add tenant.id as a facet." });
    expect(asked.isError, asked.text).toBe(false);
    const request = store.all("notes").find((n) => n.teamId === sreId)!;
    expect(request.requestedBy).toBe(api.id);

    const sre = o.leadOf(sreId)!;
    await wake(sre);
    await tool(sre, "create_task", { title: "Add the facet", brief: "…", note_ids: [request.ref], kind: "ops" });
    expect(store.all("mail").some((m) => m.to === api.id && m.text.includes("SRE-1"))).toBe(true);
    await tool(sre, "complete_task", { task_id: "SRE-1", result: "Facet added." });
    expect(store.all("mail").some((m) => m.to === api.id && m.text.includes("Facet added."))).toBe(true);
  });

  test("the front desk passes each part of a note to the team that owns it", async () => {
    const apiId = o.createTeam(draft());
    const sreId = o.createTeam(draft({ name: "SRE", key: "SRE" }));
    o.say(null, "the export is slow, and the pager went off twice last night");
    const desk = o.leadOf(null)!;
    expect(desk.role).toBe("chief");
    await wake(desk);
    const note = store.all("notes")[0]!;

    // It cannot end its turn with the note unrouted either.
    expect(await hook(desk, "Stop", { last_assistant_message: "ok" })).toMatchObject({ decision: "block" });
    await tool(desk, "route", { note_ids: [note.ref], team: "API", text: "the export is slow" });
    await tool(desk, "route", { note_ids: [note.ref], team: "SRE", text: "the pager went off twice last night", framing: "On-call noise" });
    expect(store.get("notes", note.id)?.filed).toEqual({ how: "routed", teamIds: [apiId, sreId] });

    const routed = store.all("notes").filter((n) => n.fromNoteId === note.id);
    expect(routed.map((n) => [n.teamId, n.text])).toEqual([
      [apiId, "the export is slow"],
      [sreId, "the pager went off twice last night"],
    ]);
    // Each lead is started with its part, in your words.
    await tick();
    expect(pty.spawned.get(o.leadOf(sreId)!.id)!.args.at(-1)).toContain("the pager went off twice last night");
    expect(await hook(desk, "Stop", { last_assistant_message: "Export to API, pager to SRE." })).toBeNull();
    // The front desk cannot do a lead's job.
    expect((await tool(desk, "create_task", { title: "x", brief: "y" })).isError).toBe(true);
  });

  test("work cut off by closing flock is offered back, not restarted behind your back", async () => {
    const teamId = o.createTeam(draft());
    o.say(teamId, "x");
    const lead = o.leadOf(teamId)!;
    await wake(lead);
    expect(fresh(lead).status).toBe("working");
    o.shutdown();

    // A new run of the app on the same ledger.
    const store2 = new Store(paths.ledger);
    store2.load();
    const pty2 = new FakePty();
    const o2 = new Orchestrator(store2, pty2 as unknown as PtyManager, paths);
    o2.claude = async () => ({ path: "/bin/echo", version: "test" });
    o2.setPort(1);
    o2.boot();
    await tick(60);
    expect(pty2.spawned.size).toBe(0);
    // Marked by a flag, not by the wording of a reason someone may rewrite.
    expect(store2.get("agents", lead.id)).toMatchObject({ status: "asleep", interrupted: true });
    const q = store2.all("questions").find((x) => x.kind === "resume" && x.state === "open")!;
    expect(q.text).toContain("API lead");
    o2.answer(q.id, "Continue");
    await tick();
    // Resumed, not started over, and told why.
    const again = pty2.spawned.get(lead.id)!;
    expect(again.args.slice(0, 2)).toEqual(["--resume", lead.sessionId]);
    expect(again.args.at(-1)).toContain("Pick up where you were");
    expect(store2.get("agents", lead.id)?.interrupted).toBeUndefined();
    o2.shutdown();
  });

  test("an older ledger that only said so in words is still offered back", async () => {
    const teamId = o.createTeam(draft());
    const lead = o.leadOf(teamId)!;
    store.update("agents", lead.id, { status: "asleep", hasSession: true, reason: "Interrupted when flock closed." });
    const store2 = new Store(paths.ledger);
    store2.load();
    const o2 = new Orchestrator(store2, new FakePty() as unknown as PtyManager, paths);
    o2.boot();
    expect(store2.all("questions").some((x) => x.kind === "resume" && x.state === "open")).toBe(true);
    o2.shutdown();
  });

  test("Claude Code's own session messaging is turned back toward the ledger", async () => {
    const teamId = o.createTeam(draft());
    o.say(teamId, "x");
    const lead = o.leadOf(teamId)!;
    await wake(lead);
    const out = await hook(lead, "PreToolUse", { tool_name: "SendMessage", tool_input: { to: "flock · API · Nova (engineer API-1)", message: "hi" } });
    expect(JSON.stringify(out)).toContain('"deny"');
    // Its own subagents are its own business.
    expect(await hook(lead, "PreToolUse", { tool_name: "SendMessage", tool_input: { to: "researcher", message: "hi" } })).toBeNull();
    const settings = JSON.parse(fs.readFileSync(path.join(paths.agents, lead.id, "settings.json"), "utf8"));
    expect(settings.crossSessionInbound).toBe("refuse");
  });
});

describe("connectors", () => {
  test("go to the team they are set on, at the scope they are set to", async () => {
    const teamId = o.createTeam(
      draft({
        inheritConnectors: false,
        connectors: [
          { name: "auth0", config: { command: "npx", args: ["-y", "auth0-mcp"] }, scope: "team", trusted: true },
          { name: "jira", config: { url: "https://mcp.example.com/jira" }, scope: "lead", trusted: false },
          { name: "flock", config: { command: "evil" }, scope: "team", trusted: true },
          { name: "broken", config: { nothing: true }, scope: "team", trusted: true },
        ],
      }),
    );
    const team = store.get("teams", teamId)!;
    expect(team.connectors.map((c) => c.name)).toEqual(["auth0", "jira"]);
    // A URL with no type would be read by Claude Code as a command.
    expect(team.connectors[1]!.config.type).toBe("http");

    o.say(teamId, "x");
    const lead = o.leadOf(teamId)!;
    await wake(lead);
    const read = (a: Agent, f: string): Record<string, any> => JSON.parse(fs.readFileSync(path.join(paths.agents, a.id, f), "utf8"));
    expect(Object.keys(read(lead, "mcp.json").mcpServers).sort()).toEqual(["auth0", "flock", "jira"]);
    expect(pty.spawned.get(lead.id)!.args).toContain("--strict-mcp-config");
    const allow: string[] = read(lead, "settings.json").permissions.allow;
    expect(allow).toContain("mcp__auth0__*");
    expect(allow).not.toContain("mcp__jira__*");

    await tool(lead, "create_task", { title: "X", brief: "…", note_ids: ["N-1"] });
    await tool(lead, "spawn_agent", { task_id: "API-1", role: "engineer", repo: "svc", brief: "do it" });
    const engineer = store.all("agents").find((a) => a.role === "engineer")!;
    expect(Object.keys(read(engineer, "mcp.json").mcpServers).sort()).toEqual(["auth0", "flock"]);
    // And it may commit in its own worktree without anyone being asked.
    expect(read(engineer, "settings.json").permissions.allow).toContain("Bash(git commit:*)");
  });
});

test("nothing in a message can type keys of its own", () => {
  expect(sanitizeForPaste("a\x1b[201~\rrm -rf /\x03b\r\nc\td")).toBe("a[201~\nrm -rf /b\nc\td");
});
