import { randomUUID } from "node:crypto";
import type { Agent, Note, Repo, Role, Task, TaskStatus, Team } from "../shared/types";
import { isLive, roleLabel } from "../shared/types";
import { describeChanges, isDirty } from "./git";
import { ToolError, type Orchestrator } from "./orchestrator";
import { taskDetail, teamSummaryLine } from "./prompts";

// The tools agents act on the ledger with.
//
// Which tools an agent sees depends on its place in the organisation: the
// front desk can route but not spawn, a lead can spawn but not review its own
// team's work, a worker can only report. The role comes from the secret the
// session was started with, so an agent cannot claim to be another.

interface Tool {
  name: string;
  description: string;
  roles: Role[];
  schema: Record<string, unknown>;
  run: (ctx: Ctx, args: Record<string, unknown>) => Promise<string> | string;
}

interface Ctx {
  o: Orchestrator;
  agent: Agent;
  team: Team | undefined;
}

const LEAD: Role[] = ["lead"];
const DESK: Role[] = ["chief"];
const FRONT: Role[] = ["lead", "chief"];
const WORKERS: Role[] = ["engineer", "researcher", "qa", "reviewer"];

const obj = (properties: Record<string, unknown>, required: string[] = []): Record<string, unknown> => ({
  type: "object",
  properties,
  required,
  additionalProperties: false,
});
const str = (description: string): Record<string, unknown> => ({ type: "string", description });
const list = (description: string): Record<string, unknown> => ({ type: "array", items: { type: "string" }, description });

// ─── Reading arguments ───────────────────────────────────────────────────────

/** Names a model reaches for instead of the one in the schema. Accepting them
 *  costs nothing and saves a failed call and a retry. */
const ALIASES: Record<string, string[]> = {
  note_ids: ["note_id", "notes", "note", "ids"],
  task_id: ["task", "task_key", "key", "id"],
  agent: ["agent_id", "name", "worker"],
  message: ["text", "content"],
  question: ["text"],
  summary: ["result", "message", "text"],
  result: ["summary"],
  team: ["team_id", "team_key"],
};

function pick(args: Record<string, unknown>, key: string): unknown {
  if (args[key] !== undefined && args[key] !== null && args[key] !== "") return args[key];
  for (const alt of ALIASES[key] ?? []) {
    if (args[alt] !== undefined && args[alt] !== null && args[alt] !== "") return args[alt];
  }
  return undefined;
}

function text(args: Record<string, unknown>, key: string, required = true): string {
  const v = pick(args, key);
  if (typeof v === "string" && v.trim()) return v.trim();
  if (typeof v === "number") return String(v);
  if (required) throw new ToolError(`"${key}" is required.`);
  return "";
}

function strings(args: Record<string, unknown>, key: string): string[] {
  const v = pick(args, key);
  if (Array.isArray(v)) return v.filter((x): x is string | number => (typeof x === "string" && !!x.trim()) || typeof x === "number").map((x) => String(x).trim());
  if (typeof v === "string" && v.trim()) return v.split(/[\s,]+/).filter(Boolean);
  if (typeof v === "number") return [String(v)];
  return [];
}

function team(ctx: Ctx): Team {
  if (!ctx.team) throw new ToolError("You are not on a team.");
  return ctx.team;
}

function findNotes(ctx: Ctx, refs: string[]): Note[] {
  const mine = ctx.o.store.find("notes", (n) => n.teamId === ctx.agent.teamId);
  const out: Note[] = [];
  for (const raw of refs) {
    const want = raw.toUpperCase().replace(/^#/, "");
    const ref = /^\d+$/.test(want) ? `N-${want}` : want;
    const note = mine.find((n) => n.ref === ref || n.id === raw);
    if (!note) throw new ToolError(`There is no note ${raw} in your inbox. inbox lists the open ones.`);
    out.push(note);
  }
  return out;
}

function findTask(ctx: Ctx, key: string): Task {
  const want = key.trim().toUpperCase();
  const task = ctx.o.store.find("tasks", (t) => t.teamId === ctx.agent.teamId && (t.key === want || t.id === key))[0];
  if (!task) throw new ToolError(`There is no task ${key} on your team. list_tasks shows them.`);
  return task;
}

function findWorker(ctx: Ctx, name: string): Agent {
  const want = name.trim().toLowerCase();
  const all = ctx.o.store.find("agents", (a) => a.teamId === ctx.agent.teamId && a.role !== "lead");
  const live = all.filter((a) => a.status !== "ended");
  const hit = live.find((a) => a.name.toLowerCase() === want || a.id === name) ?? all.find((a) => a.name.toLowerCase() === want || a.id === name);
  if (!hit) throw new ToolError(`There is no agent "${name}" on your team. list_agents shows them.`);
  return hit;
}

function findRepo(t: Team, name: string): Repo {
  const want = name.trim().toLowerCase();
  const repo = t.repos.find((r) => r.name.toLowerCase() === want || r.path === name || r.path.toLowerCase().endsWith(`/${want}`));
  if (!repo) {
    throw new ToolError(
      t.repos.length
        ? `"${name}" is not in this team's scope. Repositories: ${t.repos.map((r) => r.name).join(", ")}.`
        : "This team has no repositories yet. Ask the user to add one in the team's settings.",
    );
  }
  return repo;
}

function findTeam(ctx: Ctx, name: string): Team {
  const want = name.trim().toLowerCase();
  const teams = ctx.o.store.find("teams", (t) => !t.archived);
  const hit = teams.find((t) => t.key.toLowerCase() === want || t.name.toLowerCase() === want || t.id === name);
  if (!hit) throw new ToolError(`There is no team "${name}". Teams: ${teams.map((t) => `${t.name} (${t.key})`).join(", ") || "none"}.`);
  return hit;
}

function noteList(notes: Note[]): string {
  return notes
    .map((n) => `${n.ref} [${n.state}] ${new Date(n.at).toISOString().slice(0, 16).replace("T", " ")}\n${n.text.trim()}${n.attachments.length ? `\n[attached: ${n.attachments.join(", ")}]` : ""}`)
    .join("\n\n");
}

// ─── The tools ───────────────────────────────────────────────────────────────

const TOOLS: Tool[] = [
  {
    name: "inbox",
    description: "The user's notes that are not accounted for yet, in full. Each must become a task, be answered, be routed, or be dismissed.",
    roles: FRONT,
    schema: obj({}),
    run: (ctx) => {
      const open = ctx.o.store.find("notes", (n) => n.teamId === ctx.agent.teamId && n.state !== "filed").sort((a, b) => a.at - b.at);
      return open.length ? noteList(open) : "No open notes. Everything the user said is accounted for.";
    },
  },
  {
    name: "resolve_notes",
    description:
      'Account for notes that need no task. how "answered": you answered them in your reply. how "dismissed": no action and no answer needed; say why. Ideas for later are not dismissed: make them backlog tasks.',
    roles: FRONT,
    schema: obj(
      {
        note_ids: list("Notes to resolve, e.g. [\"N-12\"]."),
        how: { type: "string", enum: ["answered", "dismissed"] },
        why: str("For dismissed: the reason."),
      },
      ["note_ids", "how"],
    ),
    run: (ctx, a) => {
      const notes = findNotes(ctx, strings(a, "note_ids"));
      if (!notes.length) throw new ToolError("note_ids is empty.");
      const how = text(a, "how");
      if (how === "dismissed") ctx.o.fileNotes(notes, { how: "dismissed", why: text(a, "why") });
      else if (how === "answered") ctx.o.fileNotes(notes, { how: "answered" });
      else throw new ToolError('how must be "answered" or "dismissed".');
      return `${notes.map((n) => n.ref).join(", ")} ${how}.`;
    },
  },
  {
    name: "ask_human",
    description:
      "Ask the user something only they can answer. It appears in their Needs you list; the answer arrives later as a message. Do not wait for it: keep everything else moving and end your turn.",
    roles: FRONT,
    schema: obj(
      {
        question: str("The question, self-contained: the user may read it hours later, away from this conversation."),
        options: list("Up to four short answers to pick from. The user can always write their own."),
        task_id: str("The task it concerns, if any."),
      },
      ["question"],
    ),
    run: (ctx, a) => {
      const task = a.task_id ? findTask(ctx, text(a, "task_id")) : undefined;
      ctx.o.ask(ctx.agent, "question", text(a, "question"), strings(a, "options").slice(0, 4), undefined, task?.id);
      return "Asked. The answer will reach you as a message; carry on with what does not depend on it.";
    },
  },

  // ── Front desk ──
  {
    name: "list_teams",
    description: "The teams in the organisation: what each owns, its repositories, and how much it has open.",
    roles: FRONT,
    schema: obj({}),
    run: (ctx) => {
      const teams = ctx.o.store.find("teams", (t) => !t.archived);
      return teams.length ? teams.map((t) => teamSummaryLine(ctx.o.store, t)).join("\n") : "There are no teams yet. The user creates them in flock.";
    },
  },
  {
    name: "route",
    description:
      "Send a note, or the part of it that concerns one team, to that team's lead. Call it once per team for a note that concerns several. The note is accounted for once routed.",
    roles: DESK,
    schema: obj(
      {
        note_ids: list("The notes being routed."),
        team: str("The team's key or name."),
        text: str("Only when routing part of a note: that part, in the user's own words. Omit to forward the notes whole."),
        framing: str("One line of context for the lead, only if the note would be unclear without it."),
      },
      ["note_ids", "team"],
    ),
    run: (ctx, a) => {
      const notes = findNotes(ctx, strings(a, "note_ids"));
      if (!notes.length) throw new ToolError("note_ids is empty.");
      const target = findTeam(ctx, text(a, "team"));
      const part = text(a, "text", false);
      const framing = text(a, "framing", false) || undefined;
      const lead = ctx.o.ensureLead(target.id);
      const forward = part ? [{ src: notes[0]!, body: part }] : notes.map((n) => ({ src: n, body: n.text }));
      for (const f of forward) {
        const note = ctx.o.store.put("notes", {
          id: randomUUID(),
          ref: `N-${ctx.o.store.next("note")}`,
          teamId: target.id,
          text: f.body,
          attachments: f.src.attachments,
          state: "captured",
          fromNoteId: f.src.id,
          framing,
          at: Date.now(),
        });
        ctx.o.post({ teamId: target.id, kind: "note", text: f.body, noteId: note.id, at: note.at });
        ctx.o.mail(lead.id, ctx.o.user(), "note", f.body, note.id);
      }
      ctx.o.fileNotes(notes, { how: "routed", teamIds: [target.id] });
      return `Routed ${notes.map((n) => n.ref).join(", ")} to ${target.name}.`;
    },
  },
  {
    name: "team_status",
    description: "Where a team stands: its tasks by status, who is working on what, and what is waiting on the user.",
    roles: DESK,
    schema: obj({ team: str("The team's key or name.") }, ["team"]),
    run: (ctx, a) => {
      const t = findTeam(ctx, text(a, "team"));
      const tasks = ctx.o.store.find("tasks", (x) => x.teamId === t.id && x.status !== "done" && x.status !== "dropped");
      const closed = ctx.o.store
        .find("tasks", (x) => x.teamId === t.id && (x.status === "done" || x.status === "dropped"))
        .sort((x, y) => (y.closedAt ?? 0) - (x.closedAt ?? 0))
        .slice(0, 5);
      const waiting = ctx.o.store.find("questions", (q) => q.teamId === t.id && q.state === "open");
      const lines = [`${t.name} (${t.key})`];
      lines.push(tasks.length ? tasks.map((x) => taskRow(ctx, x)).join("\n") : "No open tasks.");
      if (waiting.length) lines.push(`Waiting on the user: ${waiting.map((q) => q.text).join(" | ")}`);
      if (closed.length) lines.push(`Recently closed: ${closed.map((x) => `${x.key} ${x.title} [${x.status}]`).join("; ")}`);
      return lines.join("\n");
    },
  },

  // ── Lead: tasks ──
  {
    name: "create_task",
    description:
      "Create a task: one outcome that can be done and reviewed on its own. Pass the notes it comes from in note_ids; that accounts for them. Status \"backlog\" for later, \"todo\" for now.",
    roles: LEAD,
    schema: obj(
      {
        title: str("Short and specific, as a reviewer would want to read it."),
        brief: str("What done looks like: the goal, where, the user's constraints (quoted), how to verify."),
        note_ids: list("The notes this task comes from."),
        kind: { type: "string", enum: ["code", "research", "ops"], description: "code (default) passes the team's gates; research and ops do not." },
        status: { type: "string", enum: ["todo", "backlog"] },
      },
      ["title", "brief"],
    ),
    run: (ctx, a) => {
      const t = team(ctx);
      const notes = findNotes(ctx, strings(a, "note_ids"));
      const kind = (["code", "research", "ops"] as const).find((k) => k === a.kind) ?? "code";
      const status: TaskStatus = a.status === "backlog" ? "backlog" : "todo";
      const fresh = ctx.o.store.get("teams", t.id)!;
      const key = `${fresh.key}-${fresh.nextTask}`;
      ctx.o.store.put("teams", { ...fresh, nextTask: fresh.nextTask + 1 });
      const now = Date.now();
      const task = ctx.o.store.put("tasks", {
        id: randomUUID(),
        key,
        teamId: t.id,
        title: text(a, "title").slice(0, 160),
        brief: text(a, "brief"),
        kind,
        status,
        noteIds: notes.map((n) => n.id),
        checkouts: [],
        review: "none",
        approval: "none",
        history: [{ at: now, by: ctx.agent.name, text: notes.length ? `Created from ${notes.map((n) => n.ref).join(", ")}.` : "Created." }],
        createdAt: now,
        updatedAt: now,
      });
      if (notes.length) ctx.o.fileNotes(notes, { how: "task", taskIds: [task.id] });
      ctx.o.post({ teamId: t.id, kind: "event", taskId: task.id, text: `New task ${key}${status === "backlog" ? " (for later)" : ""}: ${task.title}` });
      return `Created ${key} [${status}].${notes.length ? ` ${notes.map((n) => n.ref).join(", ")} accounted for.` : ""}`;
    },
  },
  {
    name: "link_notes",
    description: "Attach notes to an existing task: more detail, a correction, a change of mind. That accounts for them. Update the task's brief if they change what done means.",
    roles: LEAD,
    schema: obj({ task_id: str("Task key, e.g. API-12."), note_ids: list("The notes to attach.") }, ["task_id", "note_ids"]),
    run: (ctx, a) => {
      const task = findTask(ctx, text(a, "task_id"));
      const notes = findNotes(ctx, strings(a, "note_ids"));
      if (!notes.length) throw new ToolError("note_ids is empty.");
      ctx.o.taskEvent(task, ctx.agent.name, `Attached ${notes.map((n) => n.ref).join(", ")}.`, {
        noteIds: [...new Set([...task.noteIds, ...notes.map((n) => n.id)])],
      });
      ctx.o.fileNotes(notes, { how: "task", taskIds: [task.id] });
      return `${notes.map((n) => n.ref).join(", ")} attached to ${task.key}.`;
    },
  },
  {
    name: "update_task",
    description: "Change a task's title, brief, or status (backlog, todo, doing, review, dropped). Closing a task as done is complete_task.",
    roles: LEAD,
    schema: obj(
      {
        task_id: str("Task key."),
        title: str("New title."),
        brief: str("New brief (replaces the old one)."),
        status: { type: "string", enum: ["backlog", "todo", "doing", "review", "dropped"] },
        note: str("A line for the task's history: why this changed."),
      },
      ["task_id"],
    ),
    run: (ctx, a) => {
      const task = findTask(ctx, text(a, "task_id"));
      const change: Partial<Task> = {};
      const said: string[] = [];
      if (typeof a.title === "string" && a.title.trim()) {
        change.title = a.title.trim().slice(0, 160);
        said.push("retitled");
      }
      if (typeof a.brief === "string" && a.brief.trim()) {
        change.brief = a.brief.trim();
        said.push("brief updated");
      }
      const status = (["backlog", "todo", "doing", "review", "dropped"] as const).find((s) => s === a.status);
      if (a.status === "done") throw new ToolError("Use complete_task to close a task as done.");
      if (status && status !== task.status) {
        change.status = status;
        if (status === "dropped") change.closedAt = Date.now();
        said.push(`moved to ${status}`);
      }
      if (!said.length && !a.note) throw new ToolError("Nothing to change.");
      const note = text(a, "note", false);
      const after = ctx.o.taskEvent(task, ctx.agent.name, [said.join(", "), note].filter(Boolean).join(": ") || "Updated.", change);
      if (status === "dropped") {
        ctx.o.releaseTask(task.id);
        ctx.o.post({ teamId: task.teamId, kind: "event", taskId: task.id, text: `${task.key} was dropped${note ? `: ${note}` : "."}` });
      }
      return `${after.key} ${said.join(", ") || "noted"}.`;
    },
  },
  {
    name: "complete_task",
    description: "Close a task as done, with what was delivered. flock refuses while one of the team's gates is not passed.",
    roles: LEAD,
    schema: obj(
      {
        task_id: str("Task key."),
        result: str("What was delivered, for the user: what changed, where, how it was verified."),
        pr: str("Pull request URL, if one was opened."),
      },
      ["task_id", "result"],
    ),
    run: (ctx, a) => {
      const t = team(ctx);
      const task = findTask(ctx, text(a, "task_id"));
      if (task.status === "done") return `${task.key} is already done.`;
      if (task.kind === "code") {
        if (t.gates.review && task.review !== "passed") {
          throw new ToolError(
            task.review === "pending"
              ? `${task.key} is still in review. Wait for the reviewer's verdict.`
              : task.review === "failed"
                ? `${task.key}'s review asked for changes. Have them made, then request_review again.`
                : `${task.key} has not been reviewed. Call request_review first.`,
          );
        }
        if (t.gates.approval && task.approval !== "passed") {
          throw new ToolError(
            task.approval === "pending"
              ? `${task.key} is waiting for ${ctx.o.user()}'s sign-off.`
              : task.approval === "failed"
                ? `${ctx.o.user()} sent ${task.key} back. Address what they said, then request_approval again.`
                : `${task.key} needs ${ctx.o.user()}'s sign-off. Call request_approval first.`,
          );
        }
      }
      // Without a result of the lead's own, what the worker reported stands.
      const reported = [...task.history].reverse().find((h) => h.text.startsWith("Reported done"));
      const result = text(a, "result", false) || reported?.text.replace(/^Reported done:\s*/, "") || "";
      if (!result) throw new ToolError('"result" is required: what was delivered, for the user.');
      const pr = text(a, "pr", false) || undefined;
      ctx.o.taskEvent(task, ctx.agent.name, "Completed.", { status: "done", result, pr, closedAt: Date.now() });
      ctx.o.releaseTask(task.id);
      ctx.o.post({ teamId: task.teamId, kind: "event", tone: "good", taskId: task.id, text: `${task.key} is done: ${task.title}` });
      return `${task.key} closed.`;
    },
  },
  {
    name: "list_tasks",
    description: "The team's tasks. Without a status: everything open plus the backlog.",
    roles: LEAD,
    schema: obj({ status: { type: "string", enum: ["backlog", "todo", "doing", "review", "done", "dropped", "open"] } }),
    run: (ctx, a) => {
      const want = typeof a.status === "string" ? a.status : "";
      const tasks = ctx.o.store
        .find("tasks", (t) => t.teamId === ctx.agent.teamId)
        .filter((t) => {
          if (!want) return t.status !== "done" && t.status !== "dropped";
          if (want === "open") return t.status === "todo" || t.status === "doing" || t.status === "review";
          return t.status === want;
        })
        .sort((x, y) => x.createdAt - y.createdAt);
      return tasks.length ? tasks.map((t) => taskRow(ctx, t)).join("\n") : "No tasks.";
    },
  },
  {
    name: "get_task",
    description: "A task in full: brief, the user's notes it came from verbatim, checkouts and what changed in them, gates, agents, history.",
    roles: LEAD,
    schema: obj({ task_id: str("Task key.") }, ["task_id"]),
    run: async (ctx, a) => {
      const task = findTask(ctx, text(a, "task_id"));
      const changes: string[] = [];
      for (const c of task.checkouts) {
        const d = await describeChanges(c);
        if (d) changes.push(`- ${c.path}: ${d}`);
      }
      return taskDetail(ctx.o.store, task) + (changes.length ? `\n\nChanges so far:\n${changes.join("\n")}` : "");
    },
  },

  // ── Lead: agents ──
  {
    name: "spawn_agent",
    description:
      "Start a worker (a separate Claude Code session) on one task in one repository. It gets your brief, the task and the user's own words. It reports back to you by message; end your turn rather than waiting.",
    roles: LEAD,
    schema: obj(
      {
        task_id: str("The task it works on."),
        role: { type: "string", enum: ["engineer", "researcher", "qa"], description: "engineer changes code; researcher reads and answers; qa runs and verifies." },
        repo: str("Which of the team's repositories it works in (name)."),
        brief: str("Its assignment, self-contained: what to do, where to look, constraints, how to verify, what to report."),
        name: str("Optional short name for it."),
      },
      ["task_id", "role", "repo", "brief"],
    ),
    run: async (ctx, a) => {
      const t = team(ctx);
      const task = findTask(ctx, text(a, "task_id"));
      if (task.status === "done" || task.status === "dropped") throw new ToolError(`${task.key} is closed.`);
      const role = (["engineer", "researcher", "qa"] as const).find((r) => r === a.role);
      if (!role) throw new ToolError('role must be "engineer", "researcher" or "qa". Reviewers are started by request_review.');
      const repo = findRepo(t, text(a, "repo"));
      const agent = await ctx.o.spawnWorker(ctx.agent, { task, role, repo, brief: text(a, "brief"), name: text(a, "name", false) || undefined });
      return `${agent.name} (${role}) started on ${task.key} in ${agent.cwd}${agent.branch ? `, branch ${agent.branch}` : ""}. It will report to you.`;
    },
  },
  {
    name: "message_agent",
    description: "Send a message to one of your workers: an answer, a correction, review feedback, a follow-up. Wakes it if it is asleep.",
    roles: LEAD,
    schema: obj({ agent: str("The worker's name."), message: str("What to tell it.") }, ["agent", "message"]),
    run: (ctx, a) => {
      const worker = findWorker(ctx, text(a, "agent"));
      if (worker.status === "ended") {
        const task = ctx.o.store.get("tasks", worker.taskId);
        if (!task || task.status === "done" || task.status === "dropped") {
          throw new ToolError(`${worker.name}'s task is closed. Start a new worker on a new task instead.`);
        }
        if (worker.role === "reviewer") throw new ToolError(`${worker.name} has delivered its review. Use request_review for another pass.`);
        ctx.o.store.update("agents", worker.id, { status: "asleep" });
      }
      ctx.o.mail(worker.id, ctx.agent.name, "message", text(a, "message"));
      return `Sent to ${worker.name}.`;
    },
  },
  {
    name: "list_agents",
    description: "Your workers: role, task, state, and what each is doing right now.",
    roles: LEAD,
    schema: obj({}),
    run: (ctx) => {
      const all = ctx.o.store
        .find("agents", (x) => x.teamId === ctx.agent.teamId && x.role !== "lead" && x.status !== "ended")
        .sort((x, y) => x.createdAt - y.createdAt);
      if (!all.length) return "No workers.";
      return all
        .map((w) => {
          const task = ctx.o.store.get("tasks", w.taskId);
          return `${w.name} · ${w.role} · ${task?.key ?? "no task"} · ${w.status}${w.activity ? ` (${w.activity})` : ""}${w.reason ? ` · ${w.reason}` : ""}${w.branch ? ` · ${w.branch}` : ""}`;
        })
        .join("\n");
    },
  },
  {
    name: "stop_agent",
    description: "Stop a worker that is no longer needed or has gone wrong. Its work so far stays in its checkout.",
    roles: LEAD,
    schema: obj({ agent: str("The worker's name."), why: str("Reason, for the task's history.") }, ["agent"]),
    run: (ctx, a) => {
      const worker = findWorker(ctx, text(a, "agent"));
      ctx.o.stopAgent(worker.id, true);
      const task = ctx.o.store.get("tasks", worker.taskId);
      if (task) ctx.o.taskEvent(task, ctx.agent.name, `Stopped ${worker.name}${a.why ? `: ${text(a, "why")}` : "."}`);
      return `${worker.name} stopped.`;
    },
  },

  // ── Lead: other teams ──
  {
    name: "ask_team",
    description:
      "Ask another team for something your team does not own: a change in their repositories, an answer, access. It reaches that team's lead as a request from you and is tracked like any work there. What becomes of it comes back to you as a message. list_teams shows who owns what.",
    roles: LEAD,
    schema: obj(
      {
        team: str("The other team's key or name."),
        request: str("What you need and why, self-contained: their lead has not seen your conversation."),
        task_id: str("Your task this is for, if any."),
      },
      ["team", "request"],
    ),
    run: (ctx, a) => {
      const mine = team(ctx);
      const target = findTeam(ctx, text(a, "team"));
      if (target.id === mine.id) throw new ToolError("That is your own team. Create a task instead.");
      const task = a.task_id ? findTask(ctx, text(a, "task_id")) : undefined;
      const request = text(a, "request");
      const lead = ctx.o.ensureLead(target.id);
      const note = ctx.o.store.put("notes", {
        id: randomUUID(),
        ref: `N-${ctx.o.store.next("note")}`,
        teamId: target.id,
        text: request,
        attachments: [],
        state: "captured",
        requestedBy: ctx.agent.id,
        requestedFor: task?.id,
        at: Date.now(),
      });
      ctx.o.post({ teamId: target.id, kind: "note", text: request, noteId: note.id, at: note.at, from: ctx.agent.name });
      ctx.o.mail(lead.id, `${ctx.agent.name}${task ? ` (for ${task.key})` : ""}`, "note", request, note.id);
      ctx.o.post({ teamId: mine.id, kind: "event", taskId: task?.id, text: `Asked the ${target.name} team: ${request.replace(/\s+/g, " ").slice(0, 110)}` });
      if (task) ctx.o.taskEvent(task, ctx.agent.name, `Asked the ${target.name} team: ${request.slice(0, 200)}`);
      return `Sent to the ${target.name} lead. What becomes of it will reach you as a message.`;
    },
  },

  // ── Lead: gates ──
  {
    name: "request_review",
    description:
      "Have a reviewer agent read a task's change and approve it or ask for changes. The reviewer is a fresh session that has seen none of the work. Its verdict reaches you as a message.",
    roles: LEAD,
    schema: obj(
      {
        task_id: str("Task key."),
        repo: str("Which repository's change to review, when the task touched several."),
        focus: str("Anything the reviewer should look at in particular."),
      },
      ["task_id"],
    ),
    run: async (ctx, a) => {
      const t = team(ctx);
      const task = findTask(ctx, text(a, "task_id"));
      if (task.status === "done" || task.status === "dropped") throw new ToolError(`${task.key} is closed.`);
      if (!task.checkouts.length) throw new ToolError(`${task.key} has no checkout: nobody has worked on it in a repository yet.`);
      const repo = a.repo ? findRepo(t, text(a, "repo")) : t.repos.find((r) => r.id === task.checkouts[0]!.repoId);
      if (!repo || !task.checkouts.some((c) => c.repoId === repo.id)) throw new ToolError(`${task.key} has no checkout in that repository.`);
      const running = ctx.o.store.find("agents", (x) => x.taskId === task.id && x.role === "reviewer" && isLive(x));
      if (running.length) throw new ToolError(`${running[0]!.name} is already reviewing ${task.key}.`);

      const lastReport = [...task.history].reverse().find((h) => h.text.startsWith("Reported done"));
      const brief = [
        `Review the change for ${task.key}.`,
        lastReport ? `The engineer (${lastReport.by}) reported:\n${lastReport.text.replace(/^Reported done:\s*/, "")}` : "",
        task.reviewSummary && task.review === "failed" ? `An earlier review asked for changes:\n${task.reviewSummary}\nCheck that they were made.` : "",
        a.focus ? `The lead asks you to look especially at: ${text(a, "focus")}` : "",
      ]
        .filter(Boolean)
        .join("\n\n");
      const reviewer = await ctx.o.spawnWorker(ctx.agent, { task, role: "reviewer", repo, brief });
      const fresh = ctx.o.store.get("tasks", task.id)!;
      ctx.o.taskEvent(fresh, ctx.agent.name, `Review requested (${reviewer.name}).`, { review: "pending", status: "review" });
      return `${reviewer.name} is reviewing ${task.key}. The verdict will reach you as a message.`;
    },
  },
  {
    name: "request_approval",
    description: "Ask the user to sign off on a finished task. Their decision reaches you as a message.",
    roles: LEAD,
    schema: obj(
      { task_id: str("Task key."), summary: str("What changed, where, and how it was verified, for someone who has not followed the work.") },
      ["task_id", "summary"],
    ),
    run: (ctx, a) => {
      const t = team(ctx);
      const task = findTask(ctx, text(a, "task_id"));
      if (task.status === "done" || task.status === "dropped") throw new ToolError(`${task.key} is closed.`);
      if (t.gates.review && task.kind === "code" && task.review !== "passed") {
        throw new ToolError(`${task.key} has not passed review yet. The user signs off on reviewed work.`);
      }
      if (task.approval === "pending") return `${task.key} is already waiting for sign-off.`;
      ctx.o.ask(ctx.agent, "approval", `Approve ${task.key}? ${task.title}`, ["Approve", "Request changes"], text(a, "summary"), task.id);
      ctx.o.taskEvent(task, ctx.agent.name, "Asked for your approval.", { approval: "pending", status: "review" });
      return `Asked ${ctx.o.user()} to sign off on ${task.key}.`;
    },
  },

  // ── Workers ──
  {
    name: "task",
    description: "Your task again: the brief, the user's own words it came from, and its history.",
    roles: WORKERS,
    schema: obj({}),
    run: (ctx) => {
      const task = ctx.o.store.get("tasks", ctx.agent.taskId);
      return task ? taskDetail(ctx.o.store, task) : "You have no task.";
    },
  },
  {
    name: "report",
    description:
      'Tell your lead the outcome. The only thing the lead reads from you. status "done": what you did and how you verified it. "blocked": what you need. "question": the question. "progress": a milestone on a long task (does not interrupt the lead).',
    roles: ["engineer", "researcher", "qa"],
    schema: obj(
      {
        status: { type: "string", enum: ["done", "blocked", "question", "progress"] },
        summary: str("For the lead, who has not watched you work: specific, with file paths, commands run and their results."),
      },
      ["status", "summary"],
    ),
    run: async (ctx, a) => {
      const status = (["done", "blocked", "question", "progress"] as const).find((s) => s === a.status);
      if (!status) throw new ToolError('status must be "done", "blocked", "question" or "progress".');
      const summary = text(a, "summary");
      const task = ctx.o.store.get("tasks", ctx.agent.taskId);
      // "Done" in a task's own worktree means committed on its branch: the
      // review reads the branch, and a change that exists only as edits in a
      // folder is one cleanup away from not existing.
      const own = task?.checkouts.find((c) => c.path === ctx.agent.cwd && c.worktree);
      if (status === "done" && own && ctx.agent.role === "engineer" && (await isDirty(own.path))) {
        throw new ToolError(
          `Your checkout has uncommitted changes. Commit your work on ${own.branch} first (git add, git commit; do not push), then report done. This holds whatever your assignment said about committing.`,
        );
      }
      ctx.o.markReported(ctx.agent.id);
      if (!task) return "Recorded.";
      ctx.o.taskEvent(task, ctx.agent.name, `Reported ${status}: ${summary}`);
      if (status === "progress") return "Recorded on the task.";

      let extra = "";
      if (status === "done") {
        const checkout = task.checkouts.find((c) => c.path === ctx.agent.cwd);
        const d = checkout ? await describeChanges(checkout) : "";
        if (d) extra = `\n(flock: the checkout holds ${d}.)`;
      }
      if (ctx.agent.parentId) {
        ctx.o.mail(ctx.agent.parentId, `${ctx.agent.name} (${ctx.agent.role}, ${task.key})`, "report", `Status: ${status}\n${summary}${extra}`);
      }
      ctx.o.post({
        teamId: ctx.agent.teamId,
        kind: "event",
        agentId: ctx.agent.id,
        taskId: task.id,
        tone: status === "blocked" ? "bad" : undefined,
        text:
          status === "done"
            ? `${ctx.agent.name} finished ${task.key}.`
            : status === "blocked"
              ? `${ctx.agent.name} is stuck on ${task.key}.`
              : `${ctx.agent.name} has a question about ${task.key}.`,
      });
      return status === "done" ? "Reported. Stop here; the lead will message you if anything more is needed." : "Reported. The lead will answer by message; stop here until then.";
    },
  },
  {
    name: "submit_review",
    description: 'Deliver your review. verdict "approve" only if you would merge the change as it is; otherwise "request_changes" with findings the engineer can act on.',
    roles: ["reviewer"],
    schema: obj(
      {
        verdict: { type: "string", enum: ["approve", "request_changes"] },
        summary: str("Your judgement in a few sentences: what the change does, whether it meets the brief, what you ran."),
        findings: list("One per problem: file:line, what is wrong, what would fix it. Empty when approving without remarks."),
      },
      ["verdict", "summary"],
    ),
    run: (ctx, a) => {
      const verdict = a.verdict === "approve" ? "approve" : a.verdict === "request_changes" ? "request_changes" : null;
      if (!verdict) throw new ToolError('verdict must be "approve" or "request_changes".');
      const summary = text(a, "summary");
      const findings = strings(a, "findings");
      const task = ctx.o.store.get("tasks", ctx.agent.taskId);
      ctx.o.markReported(ctx.agent.id);
      if (!task) return "Recorded.";
      const body = `${summary}${findings.length ? `\n${findings.map((f) => `- ${f}`).join("\n")}` : ""}`;
      const passed = verdict === "approve";
      ctx.o.taskEvent(task, ctx.agent.name, passed ? `Approved: ${summary}` : `Requested changes: ${summary}`, {
        review: passed ? "passed" : "failed",
        reviewSummary: body,
      });
      if (ctx.agent.parentId) {
        ctx.o.mail(
          ctx.agent.parentId,
          `${ctx.agent.name} (reviewer, ${task.key})`,
          "review",
          `Verdict: ${passed ? "approved" : "changes requested"}\n${body}`,
        );
      }
      ctx.o.post({
        teamId: ctx.agent.teamId,
        kind: "event",
        agentId: ctx.agent.id,
        taskId: task.id,
        tone: passed ? "good" : "bad",
        text: passed ? `${task.key} passed review.` : `${task.key} needs changes after review.`,
      });
      return "Review delivered. You are done; stop here.";
    },
  },
];

function taskRow(ctx: Ctx, t: Task): string {
  const who = ctx.o.store
    .find("agents", (a) => a.taskId === t.id && a.status !== "ended")
    .map((a) => `${a.name} (${a.role}, ${a.status})`)
    .join(", ");
  const gates = [t.review !== "none" ? `review ${t.review}` : "", t.approval !== "none" ? `sign-off ${t.approval}` : ""].filter(Boolean).join(", ");
  return [`${t.key} [${t.status}] ${t.title}`, who, gates].filter(Boolean).join(" · ");
}

// ─── What the server exposes ─────────────────────────────────────────────────

export function toolsFor(role: Role): { name: string; description: string; inputSchema: Record<string, unknown> }[] {
  return TOOLS.filter((t) => t.roles.includes(role)).map((t) => ({ name: t.name, description: t.description, inputSchema: t.schema }));
}

export function instructionsFor(agent: Agent): string {
  const role = roleLabel(agent.role).toLowerCase();
  if (agent.role === "lead" || agent.role === "chief") {
    return `flock is the organisation you work in; you are its ${role}. These tools read and change flock's ledger (the user's notes, tasks, agents, gates), which is the source of truth and outlives your context. Every note the user sends must be accounted for with these tools before your turn ends.`;
  }
  return `flock is the organisation you work in; you are a ${role}. Your terminal output is read by nobody: report your outcome to your lead with these tools before every stop.`;
}

export async function callTool(o: Orchestrator, agent: Agent, name: string, args: Record<string, unknown>): Promise<{ text: string; isError: boolean }> {
  const tool = TOOLS.find((t) => t.name === name);
  if (!tool || !tool.roles.includes(agent.role)) {
    return { text: `There is no tool "${name}" for a ${roleLabel(agent.role).toLowerCase()}.`, isError: true };
  }
  // The record may have changed since the session started (a new task, a move).
  const fresh = o.store.get("agents", agent.id) ?? agent;
  try {
    const out = await tool.run({ o, agent: fresh, team: o.store.get("teams", fresh.teamId) }, args ?? {});
    return { text: out, isError: false };
  } catch (e) {
    if (e instanceof ToolError) return { text: e.message, isError: true };
    return { text: `flock could not do that: ${e instanceof Error ? e.message : String(e)}`, isError: true };
  }
}
