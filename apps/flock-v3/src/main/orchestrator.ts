import { randomBytes, randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import type {
  Agent,
  Connector,
  Filing,
  Id,
  Message,
  Note,
  Question,
  QuestionKind,
  Repo,
  Role,
  Task,
  TaskStatus,
  Team,
  TeamDraft,
} from "../shared/types";
import { isLive, roleLabel } from "../shared/types";
import { agentEnv, findClaude, type ClaudeInfo } from "./env";
import { ensureCheckout } from "./git";
import { log, slug, type Paths } from "./paths";
import { chiefPrompt, composeMail, deskBrief, human, leadPrompt, taskDetail, teamBrief, workerPrompt } from "./prompts";
import { plainTail, type PtyManager } from "./pty";
import type { Mail, Store } from "./store";

// The organisation, running.
//
// What happens between "you typed something" and "a reviewed change exists":
// a note is written to the ledger, handed to the team's lead when the lead is
// at its prompt, turned into tasks, delegated to workers in their own
// checkouts, reported back, reviewed, signed off. This file is that loop.
// It never reads an agent's screen to decide anything: Claude Code's hooks say
// what each session is doing, and the agents act on the ledger through tools.

/** How long a session may take to come up before you are told to look at it. */
const BOOT_GRACE_MS = 30_000;
/** How long after a turn ends before the next message is typed in. */
const SETTLE_MS = 700;
/** Times a turn may be sent back for an unfinished obligation. */
const MAX_BLOCKS = 2;
/** How long a permission request waits for you before the terminal asks. */
const PERMISSION_WAIT_MS = 30 * 60_000;

/** Why an agent is asleep when flock itself cut its turn short. */
const INTERRUPTED = "Stopped when flock was closed.";

const WORKER_NAMES = [
  "Nova", "Juno", "Ezra", "Mika", "Odin", "Iris", "Kai", "Lena", "Remy", "Suki", "Theo", "Vera",
  "Arlo", "Bea", "Cleo", "Dara", "Elio", "Faye", "Gus", "Hana", "Ivo", "Jade", "Koa", "Lux",
  "Milo", "Nell", "Otto", "Pia", "Quin", "Rhea", "Sol", "Tess", "Uma", "Wren", "Yara", "Zed",
];

interface Turn {
  /** Started by something you wrote (and not by a worker's report). */
  human: boolean;
  /** A worker has reported in this turn. */
  reported: boolean;
  /** Times this turn was sent back at its end. */
  blocks: number;
}

export type HookResponse = Record<string, unknown> | null;

export class ToolError extends Error {}

export class Orchestrator {
  private port = 0;
  private tokens = new Map<string, Id>();
  private tokenOf = new Map<Id, string>();
  private turns = new Map<Id, Turn>();
  private bootTimers = new Map<Id, NodeJS.Timeout>();
  private pumpTimers = new Map<Id, NodeJS.Timeout>();
  private launching = new Set<Id>();
  private permissionWaits = new Map<Id, (answer: string | null) => void>();
  private reaper: NodeJS.Timeout | null = null;
  private claudeInfo: ClaudeInfo | null = null;
  private shellPath = process.env.PATH ?? "";

  constructor(
    readonly store: Store,
    private pty: PtyManager,
    readonly paths: Paths,
  ) {
    this.pty.on("exit", (id, info) => this.onExit(id, info));
    this.pty.on("data", (id, chunk) => this.watchBoot(id, chunk));
  }

  /** Output of sessions that are still coming up, kept only until they are. */
  private bootScreens = new Map<Id, string>();

  /** Before a session starts, Claude Code may stop on a question of its own
   *  (whether to trust a folder it has not worked in). No hook fires for it,
   *  so this is the one place flock looks at a screen: to tell you sooner than
   *  the boot timer would that an agent is waiting in its terminal. It never
   *  answers for you. */
  private watchBoot(id: Id, chunk: string): void {
    if (!this.bootTimers.has(id)) {
      if (this.bootScreens.size) this.bootScreens.delete(id);
      return;
    }
    const screen = ((this.bootScreens.get(id) ?? "") + chunk).slice(-6000);
    this.bootScreens.set(id, screen);
    if (!/Enter\s*to\s*confirm/i.test(plainTail(screen, 3000))) return;
    const agent = this.store.get("agents", id);
    if (agent?.status !== "starting") return;
    const text = plainTail(screen, 3000);
    const folder = /trust/i.test(text);
    this.attention(
      agent,
      folder
        ? `Claude Code is asking if it can trust a folder. Open ${agent.name}'s terminal and answer.`
        : `${agent.name} is waiting for an answer before it can start. Open its terminal.`,
    );
  }

  // ─── Start and stop ────────────────────────────────────────────────────────

  setPort(port: number): void {
    this.port = port;
  }

  setShellPath(p: string): void {
    this.shellPath = p;
  }

  /** Whether the window is dark: sessions started from now on match it. */
  private dark = true;

  setAppearance(dark: boolean): void {
    this.dark = dark;
  }

  async claude(refresh = false): Promise<ClaudeInfo> {
    if (!this.claudeInfo || refresh || "error" in this.claudeInfo) {
      this.claudeInfo = await findClaude(this.store.settings.claudePath, this.shellPath);
    }
    return this.claudeInfo;
  }

  /** Bring the ledger in line with a world where no agent process is running:
   *  they all ended with the app that started them. */
  boot(): void {
    for (const a of this.store.all("agents")) {
      if (isLive(a)) {
        this.store.update("agents", a.id, {
          status: "asleep",
          activity: undefined,
          subagents: 0,
          reason: a.status === "working" ? INTERRUPTED : undefined,
          interrupted: a.status === "working" ? true : undefined,
        });
      }
    }
    for (const q of this.store.all("questions")) {
      // The request these belonged to died with its session.
      if (q.state === "open" && (q.kind === "permission" || q.kind === "attention" || q.kind === "resume")) {
        this.store.update("questions", q.id, { state: "expired" });
      }
    }
    // Ledgers written before `interrupted` existed marked it only in words.
    for (const a of this.store.all("agents")) {
      if (a.status === "asleep" && a.interrupted === undefined && /when flock (was )?closed/i.test(a.reason ?? "")) {
        this.store.update("agents", a.id, { interrupted: true, reason: INTERRUPTED });
      }
    }
    // Work that was cut off is not restarted behind your back (it costs
    // tokens), and it is not forgotten either: one question per team.
    const cut = this.store.find("agents", (a) => a.status === "asleep" && a.interrupted === true);
    const byTeam = new Map<Id | null, Agent[]>();
    for (const a of cut) byTeam.set(a.teamId, [...(byTeam.get(a.teamId) ?? []), a]);
    for (const [teamId, agents] of byTeam) {
      const lead = this.leadOf(teamId);
      if (!lead) continue;
      const names = agents.map((a) => a.name);
      this.store.put("questions", {
        id: randomUUID(),
        kind: "resume",
        teamId,
        agentId: lead.id,
        text: `flock was closed while ${names.length === 1 ? `${names[0]} was` : `${names.slice(0, -1).join(", ")} and ${names.at(-1)} were`} still working. Continue?`,
        detail: agents
          .map((a) => {
            const task = this.store.get("tasks", a.taskId);
            return `${a.name}${task ? `: ${task.key} ${task.title}` : ""}`;
          })
          .join("\n"),
        options: ["Continue", "Leave stopped"],
        state: "open",
        at: Date.now(),
      });
    }
    // What was waiting to be told still is.
    setTimeout(() => {
      const waiting = new Set(this.store.find("mail", (m) => !m.deliveredAt).map((m) => m.to));
      for (const id of waiting) this.pump(id);
    }, 1500);
    this.reaper = setInterval(() => this.reap(), 30_000);
  }

  shutdown(): void {
    if (this.reaper) clearInterval(this.reaper);
    for (const t of this.bootTimers.values()) clearTimeout(t);
    for (const t of this.pumpTimers.values()) clearTimeout(t);
    for (const resolve of this.permissionWaits.values()) resolve(null);
    for (const a of this.store.all("agents")) {
      if (isLive(a)) {
        this.store.update("agents", a.id, {
          status: "asleep",
          activity: undefined,
          subagents: 0,
          reason: a.status === "working" ? INTERRUPTED : undefined,
          interrupted: a.status === "working" ? true : undefined,
        });
      }
    }
    this.pty.killAll();
    this.store.flush();
  }

  agentForToken(token: string): Agent | undefined {
    return this.store.get("agents", this.tokens.get(token));
  }

  // ─── Small ledger helpers ──────────────────────────────────────────────────

  user(): string {
    return human(this.store);
  }

  post(m: Omit<Message, "id" | "at"> & { at?: number }): Message {
    return this.store.put("messages", { id: randomUUID(), at: Date.now(), ...m });
  }

  taskEvent(task: Task, by: string, text: string, change: Partial<Task> = {}): Task {
    const history = [...task.history, { at: Date.now(), by, text }].slice(-200);
    return this.store.update("tasks", task.id, { ...change, history, updatedAt: Date.now() })!;
  }

  leadOf(teamId: Id | null): Agent | undefined {
    return this.store.find("agents", (a) => a.teamId === teamId && (teamId === null ? a.role === "chief" : a.role === "lead"))[0];
  }

  /** The agent you talk to for a team (or the front desk), created on first use. */
  ensureLead(teamId: Id | null): Agent {
    const existing = this.leadOf(teamId);
    if (existing) return existing;
    const s = this.store.settings;
    if (teamId === null) {
      return this.store.put("agents", {
        id: randomUUID(),
        teamId: null,
        role: "chief",
        name: "Front desk",
        parentId: null,
        cwd: this.paths.desk,
        sessionId: randomUUID(),
        hasSession: false,
        status: "asleep",
        model: s.chief.model,
        effort: s.chief.effort,
        subagents: 0,
        toolCalls: 0,
        createdAt: Date.now(),
        activeAt: Date.now(),
      });
    }
    const team = this.store.get("teams", teamId);
    if (!team) throw new Error("No such team.");
    const home = path.join(this.paths.teams, `${slug(team.name)}-${team.id.slice(0, 8)}`);
    fs.mkdirSync(home, { recursive: true });
    return this.store.put("agents", {
      id: randomUUID(),
      teamId,
      role: "lead",
      name: `${team.name} lead`,
      parentId: this.store.settings.frontDesk ? (this.leadOf(null)?.id ?? null) : null,
      cwd: home,
      sessionId: randomUUID(),
      hasSession: false,
      status: "asleep",
      model: team.lead.model || s.defaults.lead.model,
      effort: team.lead.effort || s.defaults.lead.effort,
      subagents: 0,
      toolCalls: 0,
      createdAt: Date.now(),
      activeAt: Date.now(),
    });
  }

  // ─── Mail: what agents are told ────────────────────────────────────────────

  /** Queue something for an agent and hand it over as soon as it can take it. */
  mail(to: Id, from: string, kind: Mail["kind"], text: string, noteId?: Id): void {
    this.store.put("mail", { id: randomUUID(), to, from, kind, text, noteId, at: Date.now() });
    this.pump(to);
  }

  private pumpSoon(agentId: Id, delay = SETTLE_MS): void {
    const prev = this.pumpTimers.get(agentId);
    if (prev) clearTimeout(prev);
    this.pumpTimers.set(
      agentId,
      setTimeout(() => {
        this.pumpTimers.delete(agentId);
        this.pump(agentId);
      }, delay),
    );
  }

  /** Hand an agent everything waiting for it, if it is in a state to be handed
   *  anything: at its prompt, or not running (then it is started with it).
   *
   *  Never while it is mid-turn or showing a dialog. Typing into a session
   *  that is asking a yes/no question would answer the question. */
  pump(agentId: Id): void {
    const agent = this.store.get("agents", agentId);
    if (!agent) return;
    if (this.launching.has(agentId)) return;
    if (agent.status === "starting" || agent.status === "working" || agent.status === "blocked") return;

    const waiting = this.store.find("mail", (m) => m.to === agentId && !m.deliveredAt).sort((a, b) => a.at - b.at);
    if (!waiting.length) return;
    const text = composeMail(this.store, waiting);
    const fromHuman = waiting.some((m) => m.kind === "note" || m.kind === "answer");

    // "Handed over" here means typed in or passed at launch. A note counts as
    // delivered only once Claude Code confirms it took the prompt (`accepted`).
    const delivered = (): void => {
      const now = Date.now();
      const noteIds = this.handed.get(agentId) ?? [];
      for (const m of waiting) {
        this.store.update("mail", m.id, { deliveredAt: now });
        if (m.noteId) noteIds.push(m.noteId);
      }
      this.handed.set(agentId, noteIds);
      this.turns.set(agentId, { human: fromHuman, reported: false, blocks: 0 });
    };

    if (agent.status === "idle" && this.pty.has(agentId)) {
      delivered();
      this.store.update("agents", agentId, { status: "working", activeAt: Date.now(), reason: undefined });
      this.pty.submit(agentId, text);
      return;
    }
    // Asleep, ended or failed: start it with the mail as its first prompt.
    void this.launch(agent, text).then((ok) => {
      if (ok) delivered();
    });
  }

  /** Notes typed into a session that it has not yet confirmed receiving. */
  private handed = new Map<Id, Id[]>();

  /** Claude Code took a prompt: the notes in it are now in the lead's context. */
  private accepted(agentId: Id): void {
    const ids = this.handed.get(agentId);
    if (!ids?.length) return;
    this.handed.delete(agentId);
    const now = Date.now();
    for (const id of ids) {
      const note = this.store.get("notes", id);
      if (note?.state === "captured") this.store.update("notes", id, { state: "delivered", deliveredAt: now });
    }
  }

  // ─── Starting a session ────────────────────────────────────────────────────

  private agentDir(agent: Agent): string {
    const dir = path.join(this.paths.agents, agent.id);
    fs.mkdirSync(dir, { recursive: true });
    return dir;
  }

  private rolePrompt(agent: Agent): string {
    const user = this.user();
    if (agent.role === "chief") return chiefPrompt(user);
    const team = this.store.get("teams", agent.teamId);
    if (!team) throw new Error("The agent's team no longer exists.");
    if (agent.role === "lead") return leadPrompt(team, user);
    const task = this.store.get("tasks", agent.taskId);
    if (!task) throw new Error("The agent's task no longer exists.");
    const lead = this.store.get("agents", agent.parentId);
    return workerPrompt(agent, team, task, lead?.name ?? "the lead", user);
  }

  /** Start (or resume) an agent's Claude Code session. Resolves true once the
   *  process is running. */
  async launch(agent: Agent, firstPrompt?: string): Promise<boolean> {
    if (this.pty.has(agent.id) || this.launching.has(agent.id)) return false;
    this.launching.add(agent.id);
    try {
      const claude = await this.claude();
      if ("error" in claude) {
        this.fail(agent.id, claude.error);
        return false;
      }
      const team = this.store.get("teams", agent.teamId);
      if (!fs.existsSync(agent.cwd)) {
        this.fail(agent.id, `Folder not found: ${agent.cwd}`);
        return false;
      }

      // One secret per launch: it is how flock knows which agent is calling.
      const old = this.tokenOf.get(agent.id);
      if (old) this.tokens.delete(old);
      const token = randomBytes(24).toString("hex");
      this.tokens.set(token, agent.id);
      this.tokenOf.set(agent.id, token);

      const dir = this.agentDir(agent);
      const base = `http://127.0.0.1:${this.port}`;
      const auth = { Authorization: `Bearer ${token}` };
      const autonomy = team?.autonomy ?? "auto";

      // Two ways for Claude Code to reach flock. Over HTTP, with no process
      // started, for the events that fire on every tool call and every turn.
      // Claude Code does not deliver every event that way (SessionStart, for
      // one, only ever runs a command), so the rest post the same payload with
      // curl and hand flock's answer back on stdout. If flock is not there the
      // command fails and Claude Code carries on: a hook never stops an agent.
      const hook = (timeout: number): unknown[] => [{ hooks: [{ type: "http", url: `${base}/hook`, headers: auth, timeout }] }];
      const post = (timeout: number): unknown[] => [
        {
          hooks: [
            {
              type: "command",
              command: `curl -sS -m ${timeout} -X POST -H "Authorization: Bearer $FLOCK_HOOK_TOKEN" -H "Content-Type: application/json" --data-binary @- "$FLOCK_HOOK_URL"`,
              timeout: timeout + 2,
            },
          ],
        },
      ];
      const hooks: Record<string, unknown> = {
        SessionStart: post(10),
        UserPromptSubmit: hook(10),
        PreToolUse: hook(5),
        PostToolUse: hook(5),
        Stop: hook(15),
        StopFailure: post(8),
        Notification: post(8),
        SubagentStart: post(5),
        SubagentStop: post(5),
        PreCompact: post(5),
        SessionEnd: post(5),
      };
      if (autonomy !== "full") hooks.PermissionRequest = post(Math.round(PERMISSION_WAIT_MS / 1000) + 60);
      if (autonomy === "auto") hooks.PermissionDenied = post(5);

      const files = {
        system: path.join(dir, "role.md"),
        mcp: path.join(dir, "mcp.json"),
        settings: path.join(dir, "settings.json"),
      };
      fs.writeFileSync(files.system, this.rolePrompt(agent));
      // The team's connectors: MCP servers these agents get and others do not.
      const connectors = connectorsFor(team, agent);
      const servers: Record<string, unknown> = {};
      for (const c of connectors) servers[c.name] = c.config;
      servers.flock = { type: "http", url: `${base}/mcp`, headers: auth };
      fs.writeFileSync(files.mcp, JSON.stringify({ mcpServers: servers }, null, 2), { mode: 0o600 });

      const allow = ["mcp__flock", "mcp__flock__*"];
      for (const c of connectors) if (c.trusted) allow.push(`mcp__${c.name}`, `mcp__${c.name}__*`);
      // A worker in its task's own worktree commits there as part of the job;
      // that must not depend on how a permission classifier reads the request.
      // Local commits only: nothing here pushes.
      if (agent.branch && agent.cwd.startsWith(this.paths.worktrees) && (agent.role === "engineer" || agent.role === "qa")) {
        allow.push("Bash(git add:*)", "Bash(git commit:*)", "Bash(git status:*)", "Bash(git diff:*)", "Bash(git log:*)");
      }
      fs.writeFileSync(
        files.settings,
        JSON.stringify(
          {
            hooks,
            permissions: { allow },
            // Agents talk through the ledger, where it is seen and kept. Claude
            // Code's own session-to-session messaging reaches every Claude Code
            // session of yours on this machine, flock's or not, has no notion
            // of a team, and leaves no record here: flock's sessions refuse it.
            // (The tool itself stays, so an agent can still talk to its own
            // subagents; sends to another flock agent are turned back with a
            // pointer to the flock tools, see the PreToolUse hook.)
            crossSessionInbound: "refuse",
            // The session is drawn inside flock's window, on flock's ground.
            theme: this.dark ? "dark" : "light",
          },
          null,
          2,
        ),
        { mode: 0o600 },
      );

      const args: string[] = [];
      if (agent.hasSession) args.push("--resume", agent.sessionId);
      else args.push("--session-id", agent.sessionId);
      args.push("--name", this.sessionName(agent, team));
      if (agent.model) args.push("--model", agent.model);
      if (agent.effort) args.push("--effort", agent.effort);
      args.push("--append-system-prompt-file", files.system);
      args.push("--settings", files.settings);
      if (autonomy === "full") args.push("--dangerously-skip-permissions");
      else args.push("--permission-mode", autonomy === "auto" ? "auto" : "acceptEdits");
      // A lead reaches every repository in its team's scope; a worker stays in
      // its checkout.
      if (agent.role === "lead" && team) {
        const dirs = team.repos.map((r) => r.path).filter((p) => fs.existsSync(p));
        if (dirs.length) args.push("--add-dir", ...dirs);
      }
      if (team && !team.inheritConnectors) args.push("--strict-mcp-config");
      // Last of the options: it takes every value that follows it.
      args.push("--mcp-config", files.mcp);
      // `--` so the prompt can never be read as an option or a subcommand.
      if (firstPrompt) args.push("--", firstPrompt);

      const env = agentEnv(this.shellPath, {
        FLOCK_HOOK_URL: `${base}/hook`,
        FLOCK_HOOK_TOKEN: token,
        FLOCK_AGENT_ID: agent.id,
        FLOCK_AGENT_NAME: agent.name,
        FLOCK_ROLE: agent.role,
        ...(team ? { FLOCK_TEAM: team.name } : {}),
      });

      this.store.update("agents", agent.id, {
        status: "starting",
        startedAt: Date.now(),
        activeAt: Date.now(),
        endedAt: undefined,
        activity: undefined,
        reason: undefined,
        subagents: 0,
      });
      this.turns.set(agent.id, { human: false, reported: false, blocks: 0 });
      if (firstPrompt) this.expectTurn.add(agent.id);
      else this.expectTurn.delete(agent.id);
      this.lastPrompt.set(agent.id, firstPrompt);

      this.pty.spawn(agent.id, { file: claude.path, args, cwd: agent.cwd, env });
      log("launched", agent.name, agent.role, agent.hasSession ? "resume" : "new", agent.cwd);

      const prev = this.bootTimers.get(agent.id);
      if (prev) clearTimeout(prev);
      this.bootTimers.set(
        agent.id,
        setTimeout(() => {
          const now = this.store.get("agents", agent.id);
          if (now?.status === "starting" && this.pty.has(agent.id)) {
            this.attention(now, `${now.name} has not started. Open its terminal to see why.`);
          }
        }, BOOT_GRACE_MS),
      );
      return true;
    } catch (e) {
      this.fail(agent.id, e instanceof Error ? e.message : String(e));
      return false;
    } finally {
      this.launching.delete(agent.id);
    }
  }

  /** Sessions started with a prompt on the command line: their first turn is
   *  about to begin, so "the session is up" must not be read as "it is idle". */
  private expectTurn = new Set<Id>();
  /** What each session was last started with, to start it once more with the
   *  same thing when Claude Code refuses the way it was asked to start. */
  private lastPrompt = new Map<Id, string | undefined>();
  private retried = new Set<Id>();

  /** Any word from a session proves there is one: it can be resumed, and it
   *  is no longer "still starting". */
  private alive(id: Id): void {
    const timer = this.bootTimers.get(id);
    if (timer) {
      clearTimeout(timer);
      this.bootTimers.delete(id);
      this.bootScreens.delete(id);
    }
    this.retried.delete(id);
    const cur = this.store.get("agents", id);
    if (cur && (!cur.hasSession || cur.interrupted)) this.store.update("agents", id, { hasSession: true, interrupted: undefined });
  }

  private sessionName(agent: Agent, team: Team | undefined): string {
    if (agent.role === "chief") return "flock · Front desk";
    const task = this.store.get("tasks", agent.taskId);
    if (agent.role === "lead") return `flock · ${team?.name ?? "team"} lead`;
    return `flock · ${team?.name ?? "team"} · ${agent.name} (${agent.role}${task ? ` ${task.key}` : ""})`;
  }

  private fail(agentId: Id, reason: string): void {
    const agent = this.store.update("agents", agentId, { status: "failed", reason, activity: undefined, endedAt: Date.now() });
    if (!agent) return;
    log("failed", agent.name, reason);
    this.post({
      teamId: agent.teamId,
      kind: "event",
      tone: "bad",
      agentId,
      text: `${agent.name} could not start: ${reason}`,
    });
  }

  /** Raise "look at this agent's terminal" in Needs you, once per agent. */
  private attention(agent: Agent, text: string): void {
    const open = this.store.find("questions", (q) => q.agentId === agent.id && q.state === "open" && q.kind === "attention");
    if (open.length) return;
    this.store.update("agents", agent.id, { status: agent.status === "starting" ? "starting" : "blocked", reason: text });
    this.store.put("questions", {
      id: randomUUID(),
      kind: "attention",
      teamId: agent.teamId,
      agentId: agent.id,
      taskId: agent.taskId,
      text,
      options: [],
      state: "open",
      at: Date.now(),
    });
  }

  private clearAttention(agentId: Id): void {
    for (const q of this.store.find("questions", (x) => x.agentId === agentId && x.state === "open" && x.kind === "attention")) {
      this.store.update("questions", q.id, { state: "answered", answeredAt: Date.now() });
    }
  }

  // ─── The process ended ─────────────────────────────────────────────────────

  private onExit(id: Id, info: { code: number; signal?: number; expected: boolean; tail: string }): void {
    const timer = this.bootTimers.get(id);
    if (timer) clearTimeout(timer);
    this.bootTimers.delete(id);
    this.bootScreens.delete(id);

    // Claude Code refused the way it was started: the session exists and was
    // given as new, or was to be resumed and is gone. Start it the other way,
    // once, with what it was started with.
    const starting = this.store.get("agents", id);
    if (!info.expected && starting?.status === "starting" && !this.retried.has(id)) {
      const inUse = /already in use/i.test(info.tail);
      const gone = /no conversation found|no session found|session .{0,40}not found/i.test(info.tail);
      if (inUse || gone) {
        this.retried.add(id);
        const next = this.store.update("agents", id, inUse ? { hasSession: true } : { hasSession: false, sessionId: randomUUID() })!;
        log("restarting", next.name, inUse ? "as a resume" : "as a new session");
        void this.launch(next, this.lastPrompt.get(id));
        return;
      }
    }

    this.expectTurn.delete(id);
    // What was typed into it and never confirmed goes back in the queue.
    this.requeueHanded(id);
    const token = this.tokenOf.get(id);
    if (token) this.tokens.delete(token);
    this.tokenOf.delete(id);
    const wait = [...this.permissionWaits.keys()];
    for (const qid of wait) {
      if (this.store.get("questions", qid)?.agentId === id) this.permissionWaits.get(qid)?.(null);
    }

    const agent = this.store.get("agents", id);
    if (!agent) return;
    this.clearAttention(id);
    // flock ended it: whoever did has already written the status it should have.
    if (info.expected) {
      if (isLive(agent)) this.store.update("agents", id, { status: "asleep", activity: undefined, subagents: 0 });
      return;
    }

    const neverStarted = agent.status === "starting" && !agent.hasSession;
    if (neverStarted || info.code !== 0) {
      const why = info.tail.split("\n").filter(Boolean).slice(-3).join(" ").slice(0, 300);
      this.fail(id, why || `Claude Code exited with code ${info.code}.`);
    } else {
      // Someone quit it in its terminal. The session is kept.
      this.store.update("agents", id, { status: "asleep", activity: undefined, subagents: 0, endedAt: Date.now() });
    }
    if (agent.parentId && agent.role !== "lead") {
      const task = this.store.get("tasks", agent.taskId);
      if (task && task.status !== "done" && task.status !== "dropped" && agent.status === "working") {
        this.mail(
          agent.parentId,
          "flock",
          "system",
          `${agent.name} (${agent.role}, ${task.key}) stopped in the middle of its turn. A message to it starts it again where it was.`,
        );
      }
    }
  }

  /** Notes handed to a session that ended before confirming them: queue them
   *  again, so the next session gets them. */
  private requeueHanded(agentId: Id): void {
    const ids = this.handed.get(agentId);
    this.handed.delete(agentId);
    if (!ids?.length) return;
    for (const id of ids) {
      const note = this.store.get("notes", id);
      if (!note || note.state !== "captured") continue;
      this.store.put("mail", { id: randomUUID(), to: agentId, from: this.user(), kind: "note", text: note.text, noteId: id, at: note.at });
    }
  }

  // ─── Hooks: what Claude Code tells flock ───────────────────────────────────

  async hook(agent: Agent, p: Record<string, unknown>, aborted: Promise<void>): Promise<HookResponse> {
    const event = String(p.hook_event_name ?? "");
    const id = agent.id;
    this.alive(id);

    // /clear starts a new session under the same process; follow it.
    const sid = typeof p.session_id === "string" ? p.session_id : "";
    if (sid && sid !== agent.sessionId && (event === "SessionStart" || event === "UserPromptSubmit")) {
      this.store.update("agents", id, { sessionId: sid });
    }

    switch (event) {
      case "SessionStart": {
        this.clearAttention(id);
        const firstTurn = this.expectTurn.delete(id);
        const cur = this.store.get("agents", id)!;
        if (cur.status === "starting" || cur.status === "blocked") {
          this.store.update("agents", id, { status: firstTurn ? "working" : "idle", reason: undefined, activeAt: Date.now() });
        }
        if (!firstTurn) this.pumpSoon(id, 1500);
        // At every start, resume and compaction the agent is handed the ledger
        // again: this is what lets a lead lose its whole context and carry on.
        const context = this.briefFor(agent);
        log("session start", agent.name, String(p.source ?? ""), `${context.length} chars of ledger`);
        return context ? { hookSpecificOutput: { hookEventName: "SessionStart", additionalContext: context } } : null;
      }

      case "UserPromptSubmit": {
        this.clearAttention(id);
        this.expectTurn.delete(id);
        this.accepted(id);
        // A prompt flock did not send was typed in the terminal by a person.
        if (!this.turns.has(id) || this.store.get("agents", id)?.status === "idle") {
          this.turns.set(id, { human: true, reported: false, blocks: 0 });
        }
        this.store.update("agents", id, { status: "working", activity: undefined, reason: undefined, activeAt: Date.now() });
        return null;
      }

      case "PreToolUse": {
        const cur = this.store.get("agents", id)!;
        if (p.tool_name === "SendMessage" && !p.agent_id) {
          const to = String((p.tool_input as Record<string, unknown> | undefined)?.to ?? "").toLowerCase();
          const isFlockAgent =
            to.startsWith("flock") || this.store.all("agents").some((a) => a.id !== id && a.status !== "ended" && a.name.toLowerCase() === to);
          if (isFlockAgent) {
            const how =
              agent.role === "lead"
                ? "mcp__flock__message_agent for your workers, mcp__flock__ask_team for another team"
                : agent.role === "chief"
                  ? "mcp__flock__route"
                  : "mcp__flock__report";
            return {
              hookSpecificOutput: {
                hookEventName: "PreToolUse",
                permissionDecision: "deny",
                permissionDecisionReason: `In flock, agents reach each other through the ledger so nothing is lost: use ${how}. Session-to-session messages are refused by every flock agent and would be dropped unread.`,
              },
            };
          }
        }
        const activity = describeTool(String(p.tool_name ?? ""), p.tool_input);
        const change: Partial<Agent> = { activity, toolCalls: cur.toolCalls + 1, activeAt: Date.now() };
        if (cur.status === "blocked") {
          // It got past whatever it was stuck on.
          this.clearAttention(id);
          this.store.update("agents", id, { ...change, status: "working", reason: undefined });
        } else if (cur.status !== "working") {
          this.store.update("agents", id, { ...change, status: "working" });
        } else {
          this.store.touch("agents", id, change);
        }
        return null;
      }

      case "PostToolUse":
        return this.midTurn(agent, p);

      case "PermissionDenied": {
        // Auto mode refused something. Nothing asks you, so say that it happened.
        const what = describeTool(String(p.tool_name ?? "a tool"), p.tool_input, true);
        const why = typeof p.reason === "string" && p.reason ? `: ${p.reason.slice(0, 200)}` : "";
        const task = this.store.get("tasks", agent.taskId);
        if (task) this.taskEvent(task, "flock", `${agent.name} was not allowed to ${what}${why}`);
        this.post({ teamId: agent.teamId, kind: "event", agentId: id, taskId: task?.id, text: `${agent.name} was blocked by auto mode: ${describeTool(String(p.tool_name ?? "a tool"), p.tool_input)}` });
        log("denied", agent.name, what);
        return null;
      }

      case "SubagentStart":
        this.store.touch("agents", id, { subagents: (this.store.get("agents", id)?.subagents ?? 0) + 1 });
        return null;

      case "SubagentStop":
        this.store.touch("agents", id, { subagents: Math.max(0, (this.store.get("agents", id)?.subagents ?? 0) - 1) });
        return null;

      case "Stop":
        return this.onStop(agent, p);

      case "StopFailure": {
        const error = [p.error, p.error_details].filter((x) => typeof x === "string" && x).join(": ").slice(0, 300);
        this.store.update("agents", id, { status: "idle", activity: undefined, reason: `Error: ${error || "unknown"}` });
        this.post({ teamId: agent.teamId, kind: "event", tone: "bad", agentId: id, text: `${agent.name} hit an error: ${error || "unknown"}` });
        if (agent.parentId && agent.role !== "lead") {
          this.mail(agent.parentId, "flock", "system", `${agent.name} (${agent.role})'s turn failed: ${error || "unknown error"}. Message it to try again.`);
        }
        return null;
      }

      case "Notification": {
        const type = String(p.notification_type ?? "");
        const message = String(p.message ?? "").slice(0, 300);
        if (type === "idle_prompt") {
          // The turn ended without a Stop (it was interrupted): it is idle.
          const cur = this.store.get("agents", id)!;
          if (cur.status === "working" || cur.status === "blocked") {
            this.store.update("agents", id, { status: "idle", activity: undefined });
            this.pumpSoon(id);
          }
        } else if (type === "permission_prompt" || type === "elicitation_dialog" || type === "agent_needs_input") {
          const asked = this.store.find("questions", (q) => q.agentId === id && q.state === "open" && q.kind === "permission");
          if (!asked.length) {
            const cur = this.store.get("agents", id)!;
            this.attention({ ...cur, status: "blocked" }, `${agent.name} needs an answer in its terminal${message ? `: ${message}` : "."}`);
            this.store.update("agents", id, { status: "blocked" });
          }
        }
        return null;
      }

      case "PermissionRequest":
        return this.onPermission(agent, p, aborted);

      case "PreCompact":
        if (agent.role === "lead" || agent.role === "chief") {
          this.post({
            teamId: agent.teamId,
            kind: "event",
            agentId: id,
            text: `${agent.name} is tidying up its memory. Nothing is lost.`,
          });
        }
        return null;

      default:
        return null;
    }
  }

  /** Hand an agent what arrived for it while it is in the middle of a turn, as
   *  context attached to the tool call it just made. Nothing is typed: the
   *  agent reads it with the tool's result and carries on with it in mind.
   *  This is how a lead hears "one more thing" without waiting for its turn
   *  to end. */
  private midTurn(agent: Agent, p: Record<string, unknown>): HookResponse {
    // A tool call made by one of the session's own subagents: context given
    // here would go to the subagent, not to the agent the mail is for.
    if (p.agent_id) return null;
    const waiting = this.store.find("mail", (m) => m.to === agent.id && !m.deliveredAt).sort((a, b) => a.at - b.at);
    if (!waiting.length) return null;
    const cur = this.store.get("agents", agent.id);
    if (!cur || cur.status !== "working") return null;
    const text = composeMail(this.store, waiting);
    // Hook context is capped; something long waits to be handed over whole.
    if (text.length > 8000) return null;

    const now = Date.now();
    for (const m of waiting) {
      this.store.update("mail", m.id, { deliveredAt: now });
      const note = this.store.get("notes", m.noteId);
      if (note?.state === "captured") this.store.update("notes", note.id, { state: "delivered", deliveredAt: now });
    }
    const turn = this.turns.get(agent.id) ?? { human: false, reported: false, blocks: 0 };
    if (waiting.some((m) => m.kind === "note" || m.kind === "answer")) turn.human = true;
    // What arrived may need an answer: a worker that had reported owes another.
    if (agent.role !== "lead" && agent.role !== "chief") turn.reported = false;
    this.turns.set(agent.id, turn);
    log("mid-turn delivery", agent.name, waiting.length);
    return {
      hookSpecificOutput: {
        hookEventName: "PostToolUse",
        additionalContext: `flock: this arrived for you while you were working. Take it into account now, in this turn.\n\n${text}`,
      },
    };
  }

  private briefFor(agent: Agent): string {
    if (agent.role === "chief") return deskBrief(this.store);
    const team = this.store.get("teams", agent.teamId);
    if (!team) return "";
    if (agent.role === "lead") return teamBrief(this.store, team);
    const task = this.store.get("tasks", agent.taskId);
    return task ? `# flock ledger: your task\n${taskDetail(this.store, task)}` : "";
  }

  private onStop(agent: Agent, p: Record<string, unknown>): HookResponse {
    const id = agent.id;
    const turn = this.turns.get(id) ?? { human: false, reported: false, blocks: 0 };
    const said = typeof p.last_assistant_message === "string" ? p.last_assistant_message.trim() : "";

    if (agent.role === "lead" || agent.role === "chief") {
      // The promise the product makes: nothing you said goes unaccounted for.
      const open = this.store
        .find("notes", (n) => n.teamId === agent.teamId && n.state === "delivered")
        .sort((a, b) => a.at - b.at);
      if (open.length && turn.blocks < MAX_BLOCKS) {
        turn.blocks += 1;
        this.turns.set(id, turn);
        const how =
          agent.role === "chief"
            ? "Route each with route, or resolve_notes it as answered or dismissed."
            : "Make each a task (create_task), attach it to one (link_notes), or resolve_notes it as answered or dismissed.";
        return {
          decision: "block",
          reason: `flock: ${open.length === 1 ? "a note is" : `${open.length} notes are`} not accounted for yet: ${open.map((n) => n.ref).join(", ")}. ${how} Then give ${this.user()} your short reply.`,
        };
      }
      if (said) {
        this.post({ teamId: agent.teamId, kind: "reply", text: said, from: agent.name, agentId: id, quiet: !turn.human });
      }
      // What another team's lead asked and this lead answered goes back to them.
      const answered = this.answeredRequests.get(id);
      this.answeredRequests.delete(id);
      if (answered?.length && said) {
        const byAsker = new Map<Id, Note[]>();
        for (const n of answered) byAsker.set(n.requestedBy!, [...(byAsker.get(n.requestedBy!) ?? []), n]);
        for (const [asker, notes] of byAsker) {
          this.mail(asker, agent.name, "message", `In answer to what you asked (${notes.map((n) => `"${n.text.slice(0, 120)}"`).join("; ")}):\n${said}`);
        }
      }
    } else {
      const task = this.store.get("tasks", agent.taskId);
      const openTask = task && task.status !== "done" && task.status !== "dropped";
      if (openTask && !turn.reported && turn.blocks < 1) {
        turn.blocks += 1;
        this.turns.set(id, turn);
        const tool = agent.role === "reviewer" ? "submit_review" : "report";
        return {
          decision: "block",
          reason: `flock: nobody reads your terminal. Call mcp__flock__${tool} so the lead hears the outcome of this turn, then stop.`,
        };
      }
    }

    this.turns.delete(id);
    const after = this.store.get("agents", id);
    // A reviewer that has delivered its verdict has nothing more to do.
    if (after?.role === "reviewer" && turn.reported) {
      this.store.update("agents", id, { status: "ended", activity: undefined, endedAt: Date.now() });
      setTimeout(() => this.pty.kill(id), 500);
      return null;
    }
    this.store.update("agents", id, { status: "idle", activity: undefined, activeAt: Date.now() });
    this.pumpSoon(id);
    return null;
  }

  private async onPermission(agent: Agent, p: Record<string, unknown>, aborted: Promise<void>): Promise<HookResponse> {
    const tool = String(p.tool_name ?? "a tool");
    if (tool.startsWith("mcp__flock__")) {
      return { hookSpecificOutput: { hookEventName: "PermissionRequest", decision: { behavior: "allow" } } };
    }
    const q = this.store.put("questions", {
      id: randomUUID(),
      kind: "permission",
      teamId: agent.teamId,
      agentId: agent.id,
      taskId: agent.taskId,
      text: `${agent.name} wants to ${describeTool(tool, p.tool_input, true)}`,
      detail: prettyInput(p.tool_input),
      options: ["Allow", "Deny"],
      state: "open",
      at: Date.now(),
    });
    this.store.update("agents", agent.id, { status: "blocked", reason: "Waiting for your permission." });

    const answer = await new Promise<string | null>((resolve) => {
      const done = (a: string | null): void => {
        clearTimeout(timer);
        this.permissionWaits.delete(q.id);
        resolve(a);
      };
      const timer = setTimeout(() => done(null), PERMISSION_WAIT_MS);
      this.permissionWaits.set(q.id, done);
      void aborted.then(() => done(null));
    });

    const cur = this.store.get("questions", q.id);
    if (answer === null) {
      // Nobody answered here; the terminal's own prompt takes over.
      if (cur?.state === "open") this.store.update("questions", q.id, { state: "expired" });
      return null;
    }
    const after = this.store.get("agents", agent.id);
    if (after?.status === "blocked") this.store.update("agents", agent.id, { status: "working", reason: undefined });
    if (answer === "Allow") {
      return { hookSpecificOutput: { hookEventName: "PermissionRequest", decision: { behavior: "allow" } } };
    }
    return {
      hookSpecificOutput: {
        hookEventName: "PermissionRequest",
        decision: { behavior: "deny", message: `${this.user()} denied this${answer !== "Deny" ? `: ${answer}` : "."}` },
      },
    };
  }

  // ─── What you do ───────────────────────────────────────────────────────────

  /** You said something. It is written down before anything else happens. */
  say(teamId: Id | null, text: string, attachments: string[] = []): void {
    text = text.trim();
    if (!text && !attachments.length) return;

    // "@api fix the export" at the front desk goes straight to that team.
    if (teamId === null) {
      const m = text.match(/^@([\w-]+)[\s,:]+([\s\S]+)$/);
      if (m) {
        const want = m[1]!.toLowerCase();
        const team = this.store.find("teams", (t) => !t.archived && (t.key.toLowerCase() === want || slug(t.name) === want))[0];
        if (team) {
          teamId = team.id;
          text = m[2]!.trim();
        }
      }
    }
    if (teamId !== null && !this.store.get("teams", teamId)) throw new Error("No such team.");

    const note = this.store.put("notes", {
      id: randomUUID(),
      ref: `N-${this.store.next("note")}`,
      teamId,
      text,
      attachments,
      state: "captured",
      at: Date.now(),
    });
    this.post({ teamId, kind: "note", text, noteId: note.id, at: note.at });
    const lead = this.ensureLead(teamId);
    this.mail(lead.id, this.user(), "note", text, note.id);
  }

  answer(questionId: Id, answer: string): void {
    const q = this.store.get("questions", questionId);
    if (!q || q.state !== "open") return;
    answer = answer.trim();
    this.store.update("questions", q.id, { state: "answered", answer, answeredAt: Date.now() });
    const agent = this.store.get("agents", q.agentId);

    if (q.kind === "permission") {
      this.permissionWaits.get(q.id)?.(answer || "Deny");
      return;
    }
    if (q.kind === "resume") {
      const again = /^continue/i.test(answer);
      for (const a of this.store.find("agents", (x) => x.teamId === q.teamId && x.status === "asleep" && x.interrupted === true)) {
        this.store.update("agents", a.id, { reason: undefined, interrupted: undefined });
        if (again) this.mail(a.id, "flock", "system", "flock was closed while you were in the middle of a turn. Pick up where you were.");
      }
      return;
    }
    if (q.kind === "attention" || !agent) return;

    if (q.kind === "approval") {
      const task = this.store.get("tasks", q.taskId);
      if (task) {
        const approved = /^approve/i.test(answer);
        this.taskEvent(task, "you", approved ? "Approved." : `Asked for changes: ${answer}`, { approval: approved ? "passed" : "failed" });
        this.mail(
          agent.id,
          this.user(),
          "answer",
          approved
            ? `${this.user()} signed off on ${task.key}. You can complete it.`
            : `${this.user()} did not sign off on ${task.key}: ${answer}`,
        );
        return;
      }
    }
    this.mail(agent.id, this.user(), "answer", `Your question: ${q.text}\nAnswer: ${answer}`);
  }

  createTeam(draft: TeamDraft): Id {
    const team: Team = {
      id: randomUUID(),
      ...this.cleanDraft(draft),
      nextTask: 1,
      createdAt: Date.now(),
    };
    this.store.put("teams", team);
    this.ensureLead(team.id);
    return team.id;
  }

  updateTeam(id: Id, draft: TeamDraft): void {
    const team = this.store.get("teams", id);
    if (!team) return;
    const clean = this.cleanDraft(draft, team);
    this.store.put("teams", { ...team, ...clean });
    const lead = this.leadOf(id);
    if (lead) {
      this.store.update("agents", lead.id, {
        name: `${clean.name} lead`,
        model: clean.lead.model || this.store.settings.defaults.lead.model,
        effort: clean.lead.effort || this.store.settings.defaults.lead.effort,
      });
    }
  }

  private cleanDraft(d: TeamDraft, prev?: Team): Omit<Team, "id" | "nextTask" | "createdAt"> {
    const name = d.name.trim() || "Team";
    const key = (d.key.trim().toUpperCase().replace(/[^A-Z0-9]/g, "") || name.replace(/[^A-Za-z0-9]/g, "").slice(0, 4).toUpperCase() || "T").slice(0, 6);
    const repos: Repo[] = [];
    for (const r of d.repos) {
      const p = r.path.trim();
      if (!p || repos.some((x) => x.path === p)) continue;
      const known = prev?.repos.find((x) => x.path === p);
      let repoName = slug(r.name.trim() || path.basename(p), 48);
      while (repos.some((x) => x.name === repoName)) repoName = `${repoName}-2`;
      repos.push({ id: known?.id ?? randomUUID(), name: repoName, path: p });
    }
    return {
      name,
      key,
      charter: d.charter,
      repos,
      lead: d.lead,
      workers: d.workers,
      maxWorkers: Math.max(1, Math.min(12, Math.round(d.maxWorkers) || 4)),
      gates: { review: !!d.gates.review, approval: !!d.gates.approval },
      autonomy: d.autonomy,
      isolation: d.isolation,
      connectors: cleanConnectors(d.connectors ?? [], prev?.connectors ?? []),
      inheritConnectors: d.inheritConnectors !== false,
    };
  }

  archiveTeam(id: Id): void {
    const team = this.store.get("teams", id);
    if (!team) return;
    for (const a of this.store.find("agents", (x) => x.teamId === id)) this.stopAgent(a.id, true);
    this.store.put("teams", { ...team, archived: true });
  }

  /** You moved a task on the board. Your word overrides the gates. */
  setTaskStatus(taskId: Id, status: TaskStatus): void {
    const task = this.store.get("tasks", taskId);
    if (!task || task.status === status) return;
    const closing = status === "done" || status === "dropped";
    this.taskEvent(task, "you", `Moved to ${status}.`, { status, closedAt: closing ? Date.now() : undefined });
    if (closing) this.releaseTask(task.id);
    const lead = this.leadOf(task.teamId);
    if (lead) this.mail(lead.id, "flock", "system", `${this.user()} moved ${task.key} "${task.title}" to ${status} on the board.`);
  }

  wake(teamId: Id | null): void {
    const lead = this.ensureLead(teamId);
    this.wakeAgent(lead.id);
  }

  wakeAgent(agentId: Id): void {
    const agent = this.store.get("agents", agentId);
    if (!agent || this.pty.has(agentId)) return;
    const waiting = this.store.find("mail", (m) => m.to === agentId && !m.deliveredAt);
    if (waiting.length) this.pump(agentId);
    else void this.launch(agent);
  }

  /** Put an agent's process away. Its session is kept unless `final`. */
  stopAgent(agentId: Id, final = false): void {
    const agent = this.store.get("agents", agentId);
    if (!agent) return;
    this.turns.delete(agentId);
    this.clearAttention(agentId);
    this.store.update("agents", agentId, {
      status: final ? "ended" : "asleep",
      activity: undefined,
      subagents: 0,
      reason: undefined,
      endedAt: Date.now(),
    });
    this.pty.kill(agentId);
  }

  /** A new context for a lead: the old session is left behind, the ledger is
   *  handed to the new one. Nothing is lost, because nothing lived there. */
  rotate(agentId: Id): void {
    const agent = this.store.get("agents", agentId);
    if (!agent || (agent.role !== "lead" && agent.role !== "chief")) return;
    this.pty.kill(agentId);
    this.turns.delete(agentId);
    this.store.update("agents", agentId, {
      status: "asleep",
      sessionId: randomUUID(),
      hasSession: false,
      activity: undefined,
      reason: undefined,
      toolCalls: 0,
      subagents: 0,
    });
    // Notes it had been handed but never filed are handed to the new session.
    for (const n of this.store.find("notes", (x) => x.teamId === agent.teamId && x.state === "delivered")) {
      this.store.update("notes", n.id, { state: "captured", deliveredAt: undefined });
      this.store.put("mail", { id: randomUUID(), to: agentId, from: this.user(), kind: "note", text: n.text, noteId: n.id, at: n.at });
    }
    this.post({ teamId: agent.teamId, kind: "event", agentId, text: `${agent.name} was restarted with a clean memory. Tasks and notes are kept.` });
    setTimeout(() => {
      const waiting = this.store.find("mail", (m) => m.to === agentId && !m.deliveredAt);
      if (waiting.length) this.pump(agentId);
    }, 1200);
  }

  /** "Deal with what you were handed." Also the way out when flock believes an
   *  agent is mid-turn and it is not. */
  nudge(agentId: Id): void {
    const agent = this.store.get("agents", agentId);
    if (!agent) return;
    if (this.pty.has(agentId) && agent.status === "working" && this.pty.quietFor(agentId) > 4000) {
      this.store.update("agents", agentId, { status: "idle", activity: undefined });
    }
    if (agent.role === "lead" || agent.role === "chief") {
      const open = this.store.find("notes", (n) => n.teamId === agent.teamId && n.state === "delivered");
      if (open.length) {
        this.store.put("mail", {
          id: randomUUID(),
          to: agentId,
          from: "flock",
          kind: "system",
          text: `These notes from ${this.user()} are still not accounted for: ${open.map((n) => n.ref).join(", ")}. Read them with inbox and deal with each.`,
          at: Date.now(),
        });
      }
    }
    this.pump(agentId);
  }

  // ─── What agents do (through their tools) ──────────────────────────────────

  fileNotes(notes: Note[], filing: Filing): void {
    for (const n of notes) {
      const cur = this.store.get("notes", n.id);
      if (!cur) continue;
      let next: Filing = filing;
      if (cur.filed?.how === "task" && filing.how === "task") {
        next = { how: "task", taskIds: [...new Set([...cur.filed.taskIds, ...filing.taskIds])] };
      } else if (cur.filed?.how === "routed" && filing.how === "routed") {
        next = { how: "routed", teamIds: [...new Set([...cur.filed.teamIds, ...filing.teamIds])] };
      } else if (cur.filed?.how === "task" && filing.how !== "task") {
        // Work outranks an answer: a note that became a task stays one.
        continue;
      }
      this.store.update("notes", n.id, { state: "filed", filed: next, filedAt: Date.now() });

      // A request from another team's lead: they hear what became of it.
      if (cur.requestedBy) {
        const team = this.store.get("teams", cur.teamId);
        const lead = this.leadOf(cur.teamId);
        if (next.how === "task") {
          const keys = next.taskIds.map((id) => this.store.get("tasks", id)?.key).filter(Boolean).join(", ");
          this.mail(cur.requestedBy, lead?.name ?? "flock", "message", `The ${team?.name ?? "other"} team took on your request as ${keys}. You will hear when it is done.`);
        } else if (next.how === "answered" && lead) {
          this.answeredRequests.set(lead.id, [...(this.answeredRequests.get(lead.id) ?? []), cur]);
        } else if (next.how === "dismissed") {
          this.mail(cur.requestedBy, lead?.name ?? "flock", "message", `The ${team?.name ?? "other"} team will not act on your request: ${next.why}`);
        }
      }
    }
  }

  /** Requests from other leads that a lead marked answered in its current turn. */
  private answeredRequests = new Map<Id, Note[]>();

  /** A task closed: whoever in another team asked for it is told. */
  taskClosed(task: Task): void {
    const team = this.store.get("teams", task.teamId);
    const askers = new Set<Id>();
    for (const id of task.noteIds) {
      const n = this.store.get("notes", id);
      if (n?.requestedBy) askers.add(n.requestedBy);
    }
    for (const asker of askers) {
      this.mail(
        asker,
        `${team?.name ?? "Another"} lead`,
        "message",
        task.status === "done"
          ? `${task.key} "${task.title}", which you asked for, is done.\n${task.result ?? ""}${task.pr ? `\nPull request: ${task.pr}` : ""}`
          : `${task.key} "${task.title}", which you asked for, was dropped.`,
      );
    }
  }

  ask(agent: Agent, kind: QuestionKind, text: string, options: string[], detail?: string, taskId?: Id): Question {
    const q = this.store.put("questions", {
      id: randomUUID(),
      kind,
      teamId: agent.teamId,
      agentId: agent.id,
      taskId,
      text,
      detail,
      options,
      state: "open",
      at: Date.now(),
    });
    this.post({ teamId: agent.teamId, kind: "question", text, questionId: q.id, taskId, agentId: agent.id, from: agent.name });
    return q;
  }

  /** Start a worker on a task. */
  async spawnWorker(
    lead: Agent,
    o: { task: Task; role: Role; repo?: Repo; brief: string; name?: string },
  ): Promise<Agent> {
    const team = this.store.get("teams", lead.teamId);
    if (!team) throw new ToolError("Your team no longer exists.");
    const live = this.store.find("agents", (a) => a.teamId === team.id && a.role !== "lead" && isLive(a));
    if (live.length >= team.maxWorkers) {
      throw new ToolError(
        `The team already has ${live.length} workers running (limit ${team.maxWorkers}): ${live.map((a) => a.name).join(", ")}. Wait for one to finish or stop one.`,
      );
    }

    let cwd: string;
    let branch: string | undefined;
    let task = o.task;
    if (o.repo) {
      // Researchers read the repository as it is; everyone else gets the task's checkout.
      const existing = task.checkouts.find((c) => c.repoId === o.repo!.id);
      if (existing) {
        cwd = existing.path;
        branch = existing.branch || undefined;
      } else if (o.role === "researcher") {
        cwd = o.repo.path;
      } else {
        const checkout = await ensureCheckout({
          repo: o.repo,
          taskKey: task.key,
          taskTitle: task.title,
          teamKey: team.key,
          worktreesDir: this.paths.worktrees,
          isolate: team.isolation === "worktree",
        });
        task = this.store.update("tasks", task.id, { checkouts: [...task.checkouts, checkout] })!;
        cwd = checkout.path;
        branch = checkout.branch || undefined;
      }
    } else {
      cwd = lead.cwd;
    }
    if (!fs.existsSync(cwd)) throw new ToolError(`That folder does not exist: ${cwd}`);

    const taken = new Set(this.store.find("agents", (a) => a.teamId === team.id && a.status !== "ended").map((a) => a.name.toLowerCase()));
    let name = o.name?.trim().replace(/[^\p{L}\p{N} _-]/gu, "").slice(0, 24) ?? "";
    if (!name || taken.has(name.toLowerCase())) {
      name = WORKER_NAMES.find((n) => !taken.has(n.toLowerCase())) ?? `Agent ${this.store.next("agent")}`;
    }

    const s = this.store.settings;
    const agent = this.store.put("agents", {
      id: randomUUID(),
      teamId: team.id,
      role: o.role,
      name,
      parentId: lead.id,
      taskId: task.id,
      repoId: o.repo?.id,
      cwd,
      sessionId: randomUUID(),
      hasSession: false,
      status: "asleep",
      model: team.workers.model || s.defaults.workers.model,
      effort: team.workers.effort || s.defaults.workers.effort,
      branch,
      subagents: 0,
      toolCalls: 0,
      createdAt: Date.now(),
      activeAt: Date.now(),
    });

    const notes = task.noteIds.map((id) => this.store.get("notes", id)).filter((n): n is Note => !!n);
    const prompt = [
      `# ${task.key}: ${task.title}`,
      `## Your assignment, from ${lead.name}\n${o.brief.trim()}`,
      task.brief.trim() ? `## The task\n${task.brief.trim()}` : "",
      branch && (o.role === "engineer" || o.role === "qa")
        ? `## Ground rules\nWork in ${cwd}. Commit your work on branch ${branch} with clear messages when it is done; ${this.user()} asks for these commits. Do not push, merge or open a pull request unless the assignment above says so.`
        : "",
      notes.length
        ? `## ${this.user()}'s own words this came from\n${notes
            .map((n) => `${n.ref}: ${n.text.trim()}${n.attachments.length ? `\n[attached images, read them: ${n.attachments.join(" , ")}]` : ""}`)
            .join("\n\n")}`
        : "",
    ]
      .filter(Boolean)
      .join("\n\n");

    const ok = await this.launch(agent, prompt);
    if (!ok) {
      const why = this.store.get("agents", agent.id)?.reason ?? "unknown reason";
      throw new ToolError(`${name} could not be started: ${why}`);
    }
    const moved = task.status === "backlog" || task.status === "todo";
    this.taskEvent(task, lead.name, `Started ${name} (${o.role})${o.repo ? ` in ${o.repo.name}` : ""}.`, moved && o.role !== "reviewer" ? { status: "doing" } : {});
    this.post({
      teamId: team.id,
      kind: "event",
      agentId: agent.id,
      taskId: task.id,
      text: `${name} (${roleLabel(o.role).toLowerCase()}) started on ${task.key}.`,
    });
    return this.store.get("agents", agent.id)!;
  }

  /** A task was closed: the agents that worked on it are no longer needed. */
  releaseTask(taskId: Id): void {
    const closed = this.store.get("tasks", taskId);
    if (closed) this.taskClosed(closed);
    for (const a of this.store.find("agents", (x) => x.taskId === taskId && x.status !== "ended")) {
      this.stopAgent(a.id, true);
    }
    for (const q of this.store.find("questions", (x) => x.taskId === taskId && x.state === "open")) {
      if (q.kind === "permission") this.permissionWaits.get(q.id)?.(null);
      this.store.update("questions", q.id, { state: "expired" });
    }
  }

  markReported(agentId: Id): void {
    const turn = this.turns.get(agentId) ?? { human: false, reported: false, blocks: 0 };
    turn.reported = true;
    this.turns.set(agentId, turn);
  }

  // ─── Housekeeping ──────────────────────────────────────────────────────────

  /** Put idle sessions to sleep. A Claude Code process is a few hundred MB;
   *  twenty of them idling is the difference between a light app and a hot one. */
  private reap(): void {
    const after = Math.max(2, this.store.settings.sleepAfterMin) * 60_000;
    const now = Date.now();
    for (const a of this.store.all("agents")) {
      if (a.status !== "idle" || !this.pty.has(a.id)) continue;
      if (this.store.find("mail", (m) => m.to === a.id && !m.deliveredAt).length) continue;
      const limit = a.role === "lead" || a.role === "chief" ? after * 3 : after;
      if (now - a.activeAt > limit && this.pty.quietFor(a.id) > 60_000 && !this.watched.has(a.id)) {
        log("sleeping idle agent", a.name);
        this.stopAgent(a.id, false);
      }
    }
  }

  /** Agents whose terminal is open in the window: never put to sleep under you. */
  private watched = new Set<Id>();

  setWatched(agentId: Id, on: boolean): void {
    if (on) this.watched.add(agentId);
    else this.watched.delete(agentId);
  }
}

// ─── Describing tool calls ───────────────────────────────────────────────────

function short(p: string): string {
  const parts = p.split("/").filter(Boolean);
  return parts.length > 2 ? `…/${parts.slice(-2).join("/")}` : p;
}

/** A tool call in a few words: "Edit …/auth/session.ts". With `verb` it reads
 *  as the end of "Nova wants to …". */
export function describeTool(name: string, input: unknown, verb = false): string {
  const i = (input && typeof input === "object" ? input : {}) as Record<string, unknown>;
  const str = (k: string): string => (typeof i[k] === "string" ? (i[k] as string) : "");
  const clip = (s: string, n: number): string => (s.length > n ? `${s.slice(0, n - 1)}…` : s);
  const file = str("file_path") || str("path") || str("notebook_path");

  if (name.startsWith("mcp__flock__")) {
    const tool = name.slice("mcp__flock__".length).replace(/_/g, " ");
    return verb ? `use flock: ${tool}` : `flock: ${tool}`;
  }
  if (name.startsWith("mcp__")) {
    const [, server, tool] = name.split("__");
    return verb ? `use ${server}: ${tool}` : `${server}: ${tool}`;
  }
  switch (name) {
    case "Bash": {
      const cmd = clip(str("command").split("\n")[0] ?? "", 90);
      const desc = str("description");
      if (verb) return `run: ${cmd}`;
      return desc ? clip(desc, 80) : `Run ${cmd}`;
    }
    case "Read":
      return `${verb ? "read" : "Read"} ${short(file)}`;
    case "Edit":
    case "MultiEdit":
    case "NotebookEdit":
      return `${verb ? "edit" : "Edit"} ${short(file)}`;
    case "Write":
      return `${verb ? "write" : "Write"} ${short(file)}`;
    case "Grep":
      return `${verb ? "search for" : "Search"} ${clip(str("pattern"), 50)}`;
    case "Glob":
      return `${verb ? "find files" : "Find"} ${clip(str("pattern"), 50)}`;
    case "WebFetch":
      return `${verb ? "fetch" : "Fetch"} ${clip(str("url"), 70)}`;
    case "WebSearch":
      return `${verb ? "search the web for" : "Web search"} ${clip(str("query"), 60)}`;
    case "Agent":
    case "Task":
      return `${verb ? "start a subagent" : "Subagent"}: ${clip(str("description") || str("prompt"), 60)}`;
    case "TodoWrite":
      return verb ? "update its to-do list" : "Update to-dos";
    default:
      return verb ? `use ${name}` : name;
  }
}

function prettyInput(input: unknown): string {
  if (!input || typeof input !== "object") return "";
  const i = input as Record<string, unknown>;
  if (typeof i.command === "string") return i.command.slice(0, 2000);
  try {
    return JSON.stringify(input, null, 2).slice(0, 2000);
  } catch {
    return "";
  }
}

// ─── Connectors ──────────────────────────────────────────────────────────────

/** The team's connectors an agent is given. */
function connectorsFor(team: Team | undefined, agent: Agent): Connector[] {
  if (!team) return [];
  return (team.connectors ?? []).filter((c) => c.scope === "team" || agent.role === "lead");
}

/** Connectors as they may be saved: a usable name, a config Claude Code will
 *  accept, and nothing that could shadow flock's own server. */
function cleanConnectors(list: Omit<Connector, "id">[], prev: Connector[]): Connector[] {
  const out: Connector[] = [];
  for (const c of list) {
    const name = String(c.name ?? "")
      .trim()
      .replace(/[^A-Za-z0-9_-]+/g, "-")
      .replace(/^-+|-+$/g, "")
      .slice(0, 40);
    if (!name || name.toLowerCase() === "flock" || out.some((x) => x.name === name)) continue;
    if (!c.config || typeof c.config !== "object" || Array.isArray(c.config)) continue;
    const config = { ...(c.config as Record<string, unknown>) };
    const hasCommand = typeof config.command === "string" && config.command.trim();
    const hasUrl = typeof config.url === "string" && /^https?:\/\//i.test(config.url);
    if (!hasCommand && !hasUrl) continue;
    // Claude Code reads an entry with a url and no type as a command to run.
    if (hasUrl && !hasCommand && typeof config.type !== "string") config.type = "http";
    out.push({
      id: prev.find((p) => p.name === name)?.id ?? randomUUID(),
      name,
      config,
      scope: c.scope === "lead" ? "lead" : "team",
      trusted: c.trusted !== false,
    });
  }
  return out;
}
