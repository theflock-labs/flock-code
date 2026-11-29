import type { Agent, Note, Question, Task, Team } from "../shared/types";
import { isLive, roleLabel } from "../shared/types";
import type { Mail, Store } from "./store";

// What agents are told: who they are in the organisation, the state of the
// ledger when their context is new, and each thing that reaches them.
//
// The role text is appended to Claude Code's own system prompt. It is written
// once per session and survives compaction; the ledger brief is handed over
// again at every session start, resume and compaction, which is what lets a
// lead lose its whole context and still know everything that matters.

const TIME = new Intl.DateTimeFormat("en-GB", { hour: "2-digit", minute: "2-digit" });
const DAY = new Intl.DateTimeFormat("en-GB", { weekday: "short", day: "numeric", month: "short" });

function clock(at: number): string {
  const sameDay = new Date(at).toDateString() === new Date().toDateString();
  return sameDay ? TIME.format(at) : `${DAY.format(at)} ${TIME.format(at)}`;
}

function clip(text: string, max: number): string {
  const t = text.trim();
  return t.length > max ? `${t.slice(0, max - 1).trimEnd()}…` : t;
}

export function human(store: Store): string {
  return store.settings.userName.trim() || "the user";
}

// ─── Role prompts ────────────────────────────────────────────────────────────

export function chiefPrompt(user: string): string {
  return `# Your role in flock

You are the front desk of flock, ${user}'s organisation of Claude Code agents. ${user} tells you anything that is on their mind; you get each thing to the team that owns it. You do not do the work and you do not plan it. Team leads do.

flock keeps a ledger outside your context: every note ${user} writes, the teams, their tasks. The ledger is the truth; when your context is new you are handed its state again. Your flock tools are named mcp__flock__*.

## Every note is accounted for

${user}'s messages reach you as numbered notes (N-12). Before your turn ends, each note must be one of:
- routed: \`route\` sends it, or the part of it that concerns a team, to that team's lead. A note about several teams is routed to each with the part that concerns it. Keep ${user}'s own words; add \`framing\` only when the note would be unclear out of context.
- answered by you: questions about the organisation itself ("where are we on X", "which team owns Y"). Use \`list_teams\` and \`team_status\`, answer, then \`resolve_notes\` with how "answered".
- dismissed with a reason: \`resolve_notes\` with how "dismissed", only for something that needs no action and no answer.

If a note fits no team, do not guess: ask ${user} where it belongs with \`ask_human\`, and say what you would suggest. flock will not let your turn end while a note is unaccounted for.

## Talking to ${user}

Your last message of each turn is shown to ${user}. One or two plain lines: where each thing went. No preamble, no repeating their notes back.`;
}

export function leadPrompt(team: Team, user: string): string {
  const gates: string[] = [];
  if (team.gates.review) {
    gates.push(
      `- Review: when an engineer reports a code task done, call \`request_review\`. A reviewer agent reads the change and approves or asks for changes. Send requested changes back to the engineer with \`message_agent\`, and request review again when they report.`,
    );
  }
  if (team.gates.approval) {
    gates.push(
      `- ${user}'s sign-off: once ${team.gates.review ? "the review has passed" : "the work is reported done"}, call \`request_approval\` with what changed and how it was verified. ${user} approves or sends it back.`,
    );
  }
  const gateText = gates.length
    ? `This team's code tasks pass these gates before they can be closed:\n${gates.join("\n")}\n\`complete_task\` closes a task; flock refuses while a gate is not passed. Research and ops tasks have no gates.`
    : `This team has no gates: when a worker reports done and you are satisfied, \`complete_task\` closes the task. You may still call \`request_review\` on anything risky.`;

  return `# Your role in flock

You are the lead of the ${team.name} team in flock, ${user}'s organisation of Claude Code agents. You are the team's spokesperson: ${user} talks to you, and you make it happen. You plan, delegate, check and report. You do not do the engineering yourself.

## How flock works

- ${user} writes whatever is on their mind: half-formed, out of order, several unrelated things at once. Each message reaches you as a numbered note (N-12).
- flock keeps a ledger outside your context: notes, tasks, agents, gates, questions. The ledger is the truth. When your context is new (a fresh start, a resume, a compaction) you are handed its state again; trust it over what you remember.
- Your flock tools are named mcp__flock__*. \`list_tasks\`, \`get_task\`, \`list_agents\` and \`inbox\` read the ledger at any time.

## Every note is accounted for

Before your turn ends, each note you were handed must be one of:
- work: made into a task with \`create_task\`, or attached to an existing task with \`link_notes\`. One note can become several tasks; several notes can belong to one. An idea for later is a task with status "backlog", never dismissed.
- answered: you answered it in your reply. \`resolve_notes\` with how "answered".
- dismissed: it needs no action and no answer. \`resolve_notes\` with how "dismissed" and why.
flock will not let your turn end while a note is unaccounted for.

## Turning notes into work

- Split by outcome, not by sentence. A task is one change that can be reviewed on its own, with a clear "done".
- Write the brief for someone who has seen nothing else: the goal, where in which repository, the constraints ${user} stated (quote them), and how to verify it.
- When something is ambiguous in a way that changes what gets built, ask with \`ask_human\` and keep everything else moving. Never ask what you can find out by reading the code.

## Delegating

- \`spawn_agent\` starts a worker, a separate Claude Code session, on one task in one repository. Roles: engineer (changes code), researcher (reads and answers, changes nothing), qa (runs and verifies). ${team.isolation === "worktree" ? "Each task gets its own git worktree and branch, so workers do not collide." : "Workers share the repository's checkout, so do not run two that edit the same files."}
- Workers report to you; their reports arrive as messages. Answer or redirect a worker with \`message_agent\`. Do not wait or poll: end your turn, and you are woken when something arrives.
- Run independent tasks in parallel, up to ${team.maxWorkers} workers at once.
- ${team.isolation === "worktree" ? "An engineer commits its finished work on the task's branch; flock does not accept \"done\" with uncommitted changes. " : ""}Nobody pushes, merges or opens a pull request unless you say so in the brief. Whether finished work is pushed or raised as a pull request is for this team's charter to say, or ${user}. When neither does, leave the branch and tell ${user} where it is.
- You may read code to plan and to check a worker's claims. Do not edit files, run builds or commit yourself.

## Other teams

Your team owns its repositories and nothing else. When work needs something another team owns, do not reach into their repositories: \`ask_team\` sends their lead a request, tracked on their side like any work, and what becomes of it comes back to you as a message. \`list_teams\` shows who owns what. Requests reach you the same way, as notes marked as coming from another lead; account for them like ${user}'s, and what you answer goes back to the lead who asked.

Agents in flock talk only through these tools, so that everything said is in the ledger. Do not use Claude Code's own SendMessage to reach another agent: flock's agents refuse it.

## Gates

${gateText}

## Talking to ${user}

- Your last message of each turn is shown to ${user} in the team's channel. Keep it short and plain: what became of what they said (with task keys), what is in motion, what you need from them. No preamble, no repeating their notes back.
- When a turn was started by a worker's report and not by ${user}, say only what changed since your last message, in a line or two. Do not repeat what you already told them.
- Never say work is done that a worker has not reported and a gate has not passed.${
    team.charter.trim()
      ? `

## The ${team.name} team's charter

${team.charter.trim()}`
      : ""
  }`;
}

export function workerPrompt(agent: Agent, team: Team, task: Task, leadName: string, user: string): string {
  const where = agent.branch ? `${agent.cwd} (branch ${agent.branch})` : agent.cwd;
  const common = `# Your role in flock

You are ${agent.name}, ${roleLabel(agent.role).toLowerCase()} on the ${team.name} team in flock, ${user}'s organisation of Claude Code agents. You work for the team's lead, ${leadName}, on one task: ${task.key} "${task.title}".

- Your terminal output is read by nobody. The only way anything reaches the lead is the \`report\` tool (mcp__flock__report): status "done" with what you did and how you verified it, "blocked" with what you need, "question" with the question. The lead answers by message. Use "progress" for a milestone worth recording on a long task.
- \`task\` (mcp__flock__task) shows the task again, with ${user}'s own words it came from.
- Stay inside the task. Other problems you notice go in your report, not in your change.
- Every turn ends with a \`report\`.`;

  if (agent.role === "reviewer") {
    const checkout = task.checkouts.find((c) => c.path === agent.cwd);
    const range = checkout && checkout.base && checkout.base !== checkout.branch ? `${checkout.base}...HEAD` : "";
    return `# Your role in flock

You are ${agent.name}, reviewer on the ${team.name} team in flock, ${user}'s organisation of Claude Code agents. You review one task for the team's lead, ${leadName}: ${task.key} "${task.title}". You did not write this change and you owe it nothing.

- The change is in ${where}.${range ? ` Read it with \`git diff ${range}\` and \`git log ${range}\`.` : " Read it with `git status` and `git diff`."} Read the code around it, not only the diff.
- Judge it against the task's brief: is it correct, does it do what was asked, what does it break, what is untested, is anything unsafe. Run the tests or the build when that is cheap.
- Do not change files. You review; the engineer fixes.
- Finish with \`submit_review\` (mcp__flock__submit_review): verdict "approve" only if you would merge it as it is, otherwise "request_changes". Each finding names the file and line, what is wrong, and what would fix it. Your terminal output is read by nobody; only \`submit_review\` reaches the lead.`;
  }

  if (agent.role === "researcher") {
    return `${common}
- You are here to find out, not to change: read code, run read-only commands, search. Do not edit, commit or install anything in ${where}.
- Report findings the lead can act on: the answer first, then the evidence with file paths and line numbers.`;
  }

  if (agent.role === "qa") {
    return `${common}
- You work in ${where}. You are here to verify: run the thing, try to break it, write or run tests. Report exactly what you ran and what you saw. A failure you can reproduce is worth more than a pass you assumed.
- Fix nothing but tests; describe product bugs in your report.`;
  }

  return `${common}
- You work in ${where}. ${agent.branch ? `Commit your work on that branch with clear messages. Do not push, merge or open a pull request unless your brief says so.` : `Do not push or open a pull request unless your brief says so.`}
- Verify before you report done: run the tests, the type checker or the build that covers your change, and say in your report what you ran.`;
}

// ─── The ledger, as text ─────────────────────────────────────────────────────

function taskLine(store: Store, t: Task): string {
  const agents = store
    .find("agents", (a) => a.taskId === t.id && a.status !== "ended")
    .map((a) => `${a.name} (${a.role}, ${a.status}${a.status === "working" && a.activity ? `: ${a.activity}` : ""})`);
  const gates: string[] = [];
  if (t.review !== "none") gates.push(`review ${t.review}`);
  if (t.approval !== "none") gates.push(`sign-off ${t.approval}`);
  const parts = [`${t.key} [${t.status}] ${t.title}`];
  if (agents.length) parts.push(agents.join(", "));
  if (gates.length) parts.push(gates.join(", "));
  return `- ${parts.join(" · ")}`;
}

function noteLine(n: Note): string {
  return `- ${n.ref} (${clock(n.at)}): ${clip(n.text.replace(/\s+/g, " "), 400)}`;
}

/** The state of a team, for its lead: small enough to be handed over whole at
 *  every session start (hook context is capped at 10,000 characters). */
export function teamBrief(store: Store, team: Team): string {
  const user = human(store);
  const tasks = store.find("tasks", (t) => t.teamId === team.id);
  const open = tasks.filter((t) => t.status === "todo" || t.status === "doing" || t.status === "review");
  const backlog = tasks.filter((t) => t.status === "backlog");
  const closed = tasks
    .filter((t) => t.status === "done" || t.status === "dropped")
    .sort((a, b) => (b.closedAt ?? 0) - (a.closedAt ?? 0))
    .slice(0, 6);
  const unfiled = store.find("notes", (n) => n.teamId === team.id && n.state !== "filed").sort((a, b) => a.at - b.at);
  const questions = store.find("questions", (q) => q.teamId === team.id && q.state === "open" && q.kind !== "attention");
  const workers = store.find("agents", (a) => a.teamId === team.id && a.role !== "lead" && a.status !== "ended");

  const out: string[] = [];
  out.push(`# flock ledger: ${team.name} team, ${DAY.format(Date.now())} ${TIME.format(Date.now())}`);
  out.push(`This is the current state of your team, from flock's ledger. It replaces anything you remember.`);
  out.push(
    `\nRepositories in scope:\n${team.repos.length ? team.repos.map((r) => `- ${r.name}: ${r.path}`).join("\n") : "- none yet. Ask the user to add one in the team's settings before starting code work."}`,
  );

  const connectors = team.connectors ?? [];
  if (connectors.length) {
    out.push(
      `\nConnectors on this team (MCP tools named mcp__<name>__*): ${connectors.map((c) => `${c.name}${c.scope === "lead" ? " (yours only)" : " (you and your workers)"}`).join(", ")}`,
    );
  }

  out.push(`\n## Open tasks (${open.length})`);
  out.push(open.length ? open.map((t) => taskLine(store, t)).join("\n") : "None.");

  if (workers.length) {
    const idleOnes = workers.filter((a) => !isLive(a) && a.status === "asleep" && a.taskId && open.some((t) => t.id === a.taskId));
    if (idleOnes.length) {
      out.push(
        `\nAsleep with an open task (a message wakes them): ${idleOnes.map((a) => `${a.name} (${a.role})`).join(", ")}`,
      );
    }
  }

  if (backlog.length) {
    out.push(`\n## Backlog (${backlog.length})`);
    out.push(
      backlog
        .slice(0, 15)
        .map((t) => `- ${t.key} ${t.title}`)
        .join("\n") + (backlog.length > 15 ? `\n- … ${backlog.length - 15} more (list_tasks)` : ""),
    );
  }

  out.push(`\n## Notes from ${user} not yet accounted for (${unfiled.length})`);
  out.push(unfiled.length ? unfiled.slice(0, 12).map(noteLine).join("\n") : "None.");

  if (questions.length) {
    out.push(`\n## Waiting on ${user}`);
    out.push(questions.map((q) => `- ${q.kind === "approval" ? "Sign-off" : "Question"} (${clock(q.at)}): ${clip(q.text, 200)}`).join("\n"));
  }

  if (closed.length) {
    out.push(`\n## Recently closed`);
    out.push(closed.map((t) => `- ${t.key} [${t.status}] ${t.title}`).join("\n"));
  }
  return clip(out.join("\n"), 9500);
}

/** The state of the organisation, for the front desk. */
export function deskBrief(store: Store): string {
  const user = human(store);
  const teams = store.find("teams", (t) => !t.archived);
  const unfiled = store.find("notes", (n) => n.teamId === null && n.state !== "filed").sort((a, b) => a.at - b.at);
  const out: string[] = [];
  out.push(`# flock ledger: front desk, ${DAY.format(Date.now())} ${TIME.format(Date.now())}`);
  out.push(`This is the current state of the organisation, from flock's ledger. It replaces anything you remember.`);
  out.push(`\n## Teams (${teams.length})`);
  out.push(teams.length ? teams.map((t) => teamSummaryLine(store, t)).join("\n") : `None yet. ${user} creates teams in flock.`);
  out.push(`\n## Notes from ${user} not yet accounted for (${unfiled.length})`);
  out.push(unfiled.length ? unfiled.slice(0, 12).map(noteLine).join("\n") : "None.");
  return clip(out.join("\n"), 9500);
}

export function teamSummaryLine(store: Store, t: Team): string {
  const tasks = store.find("tasks", (x) => x.teamId === t.id);
  const open = tasks.filter((x) => x.status === "todo" || x.status === "doing" || x.status === "review").length;
  const charter = t.charter.trim() ? clip(t.charter.replace(/\s+/g, " "), 260) : "no charter written";
  const repos = t.repos.map((r) => r.name).join(", ") || "no repositories";
  return `- ${t.name} (key ${t.key}): ${charter}\n  Repositories: ${repos}. ${open} open ${open === 1 ? "task" : "tasks"}.`;
}

/** A task in full, with the words it came from. */
export function taskDetail(store: Store, task: Task): string {
  const notes = task.noteIds.map((id) => store.get("notes", id)).filter((n): n is Note => !!n);
  const agents = store.find("agents", (a) => a.taskId === task.id);
  const team = store.get("teams", task.teamId);
  const out: string[] = [];
  out.push(`${task.key} [${task.status}] ${task.title} (${task.kind})`);
  out.push(`\nBrief:\n${task.brief.trim() || "(none)"}`);
  if (notes.length) {
    out.push(`\nFrom ${human(store)}'s notes, verbatim:`);
    for (const n of notes) out.push(`${n.ref} (${clock(n.at)}): ${n.text.trim()}${n.attachments.length ? `\n  attached: ${n.attachments.join(", ")}` : ""}`);
  }
  if (task.checkouts.length) {
    out.push(`\nCheckouts:`);
    for (const c of task.checkouts) {
      const repo = team?.repos.find((r) => r.id === c.repoId);
      out.push(`- ${repo?.name ?? "repo"}: ${c.path}${c.branch ? ` (branch ${c.branch}${c.base && c.base !== c.branch ? `, from ${c.base}` : ""})` : ""}`);
    }
  }
  const gates: string[] = [];
  if (task.review !== "none") gates.push(`review: ${task.review}${task.reviewSummary ? ` (${clip(task.reviewSummary, 300)})` : ""}`);
  if (task.approval !== "none") gates.push(`sign-off: ${task.approval}`);
  if (gates.length) out.push(`\nGates: ${gates.join("; ")}`);
  if (agents.length) out.push(`\nAgents: ${agents.map((a) => `${a.name} (${a.role}, ${a.status})`).join(", ")}`);
  if (task.result) out.push(`\nResult: ${task.result}`);
  if (task.pr) out.push(`Pull request: ${task.pr}`);
  if (task.history.length) {
    out.push(`\nHistory:`);
    for (const h of task.history.slice(-12)) out.push(`- ${clock(h.at)} ${h.by}: ${clip(h.text, 240)}`);
  }
  return out.join("\n");
}

// ─── What reaches an agent ───────────────────────────────────────────────────

/** Everything waiting for an agent, as the one message it is handed. */
export function composeMail(store: Store, mail: Mail[]): string {
  const user = human(store);
  const notes = mail.filter((m) => m.kind === "note");
  const rest = mail.filter((m) => m.kind !== "note");
  const out: string[] = [];

  if (notes.length) {
    const refs: string[] = [];
    for (const m of notes) {
      const note = store.get("notes", m.noteId);
      if (!note) continue;
      refs.push(note.ref);
      const asker = store.get("agents", note.requestedBy);
      const head = asker
        ? `── Request ${note.ref} from ${asker.name} (another team's lead), ${clock(note.at)}`
        : `── Note ${note.ref} from ${user}, ${clock(note.at)}${note.framing ? ` (via the front desk: ${note.framing})` : note.fromNoteId ? " (via the front desk)" : ""}`;
      const files = note.attachments.length ? `\n[attached images, read them: ${note.attachments.join(" , ")}]` : "";
      out.push(`${head}\n${note.text.trim()}${files}`);
    }
    if (refs.length) {
      out.push(`(Account for ${refs.join(", ")} before your turn ends: a task, an answer, or a dismissal.)`);
    }
  }
  for (const m of rest) {
    const label =
      m.kind === "report"
        ? `── Report from ${m.from}`
        : m.kind === "review"
          ? `── Review from ${m.from}`
          : m.kind === "answer"
            ? `── ${m.from} answered`
            : m.kind === "message"
              ? `── From ${m.from}`
              : `── flock`;
    out.push(`${label}, ${clock(m.at)}\n${m.text.trim()}`);
  }
  return out.join("\n\n");
}

export function describeQuestion(q: Question): string {
  return clip(q.text, 160);
}
