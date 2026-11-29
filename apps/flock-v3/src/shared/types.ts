// The ledger: everything flock knows, as plain records.
//
// An agent's context window is a cache. This is the truth: what you said, what
// it turned into, who is working on it, which gates it has passed. A lead that
// is compacted, restarted or replaced is handed this back and carries on.

export type Id = string;

// ─── Teams ───────────────────────────────────────────────────────────────────

export interface Repo {
  id: Id;
  /** Short name the lead uses to address it: "storefront-api". */
  name: string;
  /** Absolute path of the checkout on this machine. */
  path: string;
}

export type Autonomy =
  /** Agents never stop for a permission prompt. */
  | "full"
  /** Claude Code's auto mode decides what is safe; what it will not decide
   *  comes to "Needs you". */
  | "auto"
  /** Edits are allowed; anything else that would prompt comes to "Needs you". */
  | "guarded";

export type Isolation =
  /** Each task gets its own git worktree and branch per repository. */
  | "worktree"
  /** Agents work in the checkout itself. */
  | "shared";

export interface Gates {
  /** A reviewer agent must approve before a task can be closed. */
  review: boolean;
  /** You must approve before a task can be closed. */
  approval: boolean;
}

/** An MCP server that only this team's agents are given: the Auth0 tenant for
 *  the identity team, the cloud provider's tools for the cloud team. */
export interface Connector {
  id: Id;
  /** The server's name. Its tools are named mcp__<name>__*. */
  name: string;
  /** The server as Claude Code's own `mcpServers` entry: a command to run
   *  ({command, args, env}) or a remote one ({type: "http", url, headers}). */
  config: Record<string, unknown>;
  /** Who on the team gets it. */
  scope: "team" | "lead";
  /** Its tools run without a permission prompt. */
  trusted: boolean;
}

export interface ModelChoice {
  /** A `claude --model` alias. Empty: Claude Code's own default. */
  model: string;
  /** A `claude --effort` level. Empty: default. */
  effort: string;
}

export interface Team {
  id: Id;
  name: string;
  /** Prefix of its task keys: "API" gives API-1, API-2. */
  key: string;
  /** What this team owns and how it likes to work. Read by its lead. */
  charter: string;
  repos: Repo[];
  lead: ModelChoice;
  workers: ModelChoice;
  /** Most workers the lead may have running at once. */
  maxWorkers: number;
  gates: Gates;
  autonomy: Autonomy;
  isolation: Isolation;
  connectors: Connector[];
  /** Whether its agents also load the MCP servers of your own Claude Code
   *  setup. Off: they get flock and the team's connectors, nothing else. */
  inheritConnectors: boolean;
  /** Next number for a task key. */
  nextTask: number;
  createdAt: number;
  archived?: boolean;
}

// ─── Agents ──────────────────────────────────────────────────────────────────

export type Role =
  /** The front desk: takes anything you say and routes it to a team. */
  | "chief"
  /** A team's spokesperson: talks to you, plans, delegates, enforces gates. */
  | "lead"
  | "engineer"
  | "researcher"
  | "reviewer"
  | "qa";

export const WORKER_ROLES: Role[] = ["engineer", "researcher", "reviewer", "qa"];

export type AgentStatus =
  /** Process spawned, Claude Code not up yet. */
  | "starting"
  /** In a turn. */
  | "working"
  /** At its prompt with nothing to do. */
  | "idle"
  /** Stopped on something only a person can clear (a prompt in its terminal). */
  | "blocked"
  /** No process; the session is kept and wakes on the next message. */
  | "asleep"
  /** Ended for good. */
  | "ended"
  | "failed";

export interface Agent {
  id: Id;
  /** Null for the front desk. */
  teamId: Id | null;
  role: Role;
  name: string;
  /** Who it answers to. Null for the front desk and, without one, for leads. */
  parentId: Id | null;
  taskId?: Id;
  repoId?: Id;
  cwd: string;
  /** Claude Code session id flock imposed, so the session can be resumed. */
  sessionId: string;
  /** True once Claude Code reported the session, i.e. there is one to resume. */
  hasSession: boolean;
  status: AgentStatus;
  /** What it is doing right now, in a few words: "Edit src/auth.ts". */
  activity?: string;
  /** Why it is blocked or failed. */
  reason?: string;
  /** flock was closed while it was mid-turn, and you have not yet said
   *  whether it should carry on. */
  interrupted?: boolean;
  model: string;
  effort: string;
  branch?: string;
  /** Claude Code's own subagents running inside this session. */
  subagents: number;
  /** Tool calls this session, a rough measure of how much it has done. */
  toolCalls: number;
  createdAt: number;
  startedAt?: number;
  /** Last moment it did anything. */
  activeAt: number;
  endedAt?: number;
}

// ─── What you say ────────────────────────────────────────────────────────────

export type NoteState =
  /** Written down; the lead has not been handed it yet. */
  | "captured"
  /** In the lead's context. Not yet accounted for. */
  | "delivered"
  /** Accounted for: see `filed`. */
  | "filed";

export type Filing =
  | { how: "task"; taskIds: Id[] }
  | { how: "answered" }
  | { how: "routed"; teamIds: Id[] }
  | { how: "dismissed"; why: string };

/** One thing you said, kept verbatim. */
export interface Note {
  id: Id;
  /** N-12: how the lead refers to it. */
  ref: string;
  /** Null: said to the front desk. */
  teamId: Id | null;
  text: string;
  /** Absolute paths of images sent with it. */
  attachments: string[];
  state: NoteState;
  filed?: Filing;
  /** The front-desk note this was routed from. */
  fromNoteId?: Id;
  /** Not from you: another team's lead asked this of the team. */
  requestedBy?: Id;
  /** The task of theirs it is for. */
  requestedFor?: Id;
  /** How the front desk framed it when routing. */
  framing?: string;
  at: number;
  deliveredAt?: number;
  filedAt?: number;
}

// ─── Work ────────────────────────────────────────────────────────────────────

export type TaskStatus = "backlog" | "todo" | "doing" | "review" | "done" | "dropped";

export type GateState = "none" | "pending" | "passed" | "failed";

export interface Checkout {
  repoId: Id;
  /** Where the work happens: a worktree, or the repo itself. */
  path: string;
  branch: string;
  /** The branch it was cut from. */
  base: string;
  worktree: boolean;
}

export interface TaskEvent {
  at: number;
  /** Agent name, "you", or "flock". */
  by: string;
  text: string;
}

export interface Task {
  id: Id;
  /** API-12. */
  key: string;
  teamId: Id;
  title: string;
  /** What done looks like, in the lead's words. */
  brief: string;
  kind: "code" | "research" | "ops";
  status: TaskStatus;
  /** The notes this came from: the provenance of the work. */
  noteIds: Id[];
  checkouts: Checkout[];
  review: GateState;
  approval: GateState;
  /** What the reviewer said last. */
  reviewSummary?: string;
  /** What was delivered. */
  result?: string;
  /** A pull request, when one was opened. */
  pr?: string;
  history: TaskEvent[];
  createdAt: number;
  updatedAt: number;
  closedAt?: number;
}

// ─── Conversation ────────────────────────────────────────────────────────────

/** One line in a team's channel (or the front desk's). */
export interface Message {
  id: Id;
  teamId: Id | null;
  at: number;
  kind:
    /** Something you said; `noteId` is set. */
    | "note"
    /** The lead's words at the end of a turn. */
    | "reply"
    /** Something that happened: an agent started, a task moved, a gate passed. */
    | "event"
    /** A question for you; `questionId` is set. */
    | "question";
  text: string;
  /** Who said it: the agent's name for a reply. */
  from?: string;
  noteId?: Id;
  questionId?: Id;
  taskId?: Id;
  agentId?: Id;
  /** A reply to a turn nobody typed (a worker report, a wake-up): shown quieter. */
  quiet?: boolean;
  tone?: "good" | "bad";
}

// ─── What waits on you ───────────────────────────────────────────────────────

export type QuestionKind =
  /** The lead asks something. */
  | "question"
  /** A task is ready and its team wants your sign-off. */
  | "approval"
  /** Claude Code wants permission for a tool call. */
  | "permission"
  /** An agent is stuck on something in its terminal. */
  | "attention"
  /** flock was closed while agents were mid-turn: pick up where they were? */
  | "resume";

export interface Question {
  id: Id;
  kind: QuestionKind;
  teamId: Id | null;
  agentId: Id;
  taskId?: Id;
  text: string;
  /** More to read: the tool input for a permission, a summary for an approval. */
  detail?: string;
  /** Quick answers. Free text is always possible for a question. */
  options: string[];
  state: "open" | "answered" | "expired";
  answer?: string;
  at: number;
  answeredAt?: number;
}

// ─── Settings ────────────────────────────────────────────────────────────────

export type Theme = "system" | "light" | "dark";

export interface Settings {
  /** How agents refer to you. */
  userName: string;
  theme: Theme;
  /** Path of the `claude` binary. Empty: found on PATH. */
  claudePath: string;
  /** Whether there is a front desk that routes for you. */
  frontDesk: boolean;
  chief: ModelChoice;
  defaults: {
    lead: ModelChoice;
    workers: ModelChoice;
  };
  /** Minutes an idle worker keeps its process before it is put to sleep. */
  sleepAfterMin: number;
}

export const DEFAULT_SETTINGS: Settings = {
  userName: "",
  theme: "system",
  claudePath: "",
  frontDesk: true,
  chief: { model: "sonnet", effort: "" },
  defaults: {
    lead: { model: "", effort: "" },
    workers: { model: "", effort: "" },
  },
  sleepAfterMin: 10,
};

// ─── The whole state, as the window sees it ──────────────────────────────────

export interface Snapshot {
  settings: Settings;
  teams: Team[];
  agents: Agent[];
  notes: Note[];
  tasks: Task[];
  messages: Message[];
  questions: Question[];
}

export type Collection = "teams" | "agents" | "notes" | "tasks" | "messages" | "questions";

export interface DocTypes {
  teams: Team;
  agents: Agent;
  notes: Note;
  tasks: Task;
  messages: Message;
  questions: Question;
}

/** One change, pushed to the window as it happens. */
export type Patch =
  | { [C in Collection]: { collection: C; doc: DocTypes[C] } }[Collection]
  | { collection: Collection; removed: Id }
  | { settings: Settings };

// ─── Window ⇄ main ───────────────────────────────────────────────────────────

export interface TeamDraft {
  name: string;
  key: string;
  charter: string;
  repos: { name: string; path: string }[];
  lead: ModelChoice;
  workers: ModelChoice;
  maxWorkers: number;
  gates: Gates;
  autonomy: Autonomy;
  isolation: Isolation;
  connectors: Omit<Connector, "id">[];
  inheritConnectors: boolean;
}

export interface AppInfo {
  version: string;
  platform: string;
  dataDir: string;
  /** The `claude` that agents will run, or why there is none. */
  claude: { path: string; version: string } | { error: string };
}

export type UpdateState =
  | { state: "idle" }
  | { state: "checking" }
  | { state: "none"; checkedAt: number }
  | { state: "downloading"; version: string; percent: number }
  | { state: "ready"; version: string }
  | { state: "error"; message: string };

export interface Api {
  snapshot(): Promise<Snapshot>;
  info(): Promise<AppInfo>;

  /** Say something. `teamId` null sends it to the front desk. */
  say(teamId: Id | null, text: string, attachments?: string[]): Promise<void>;
  answer(questionId: Id, answer: string): Promise<void>;
  /** Save a pasted image and return its path. */
  stageImage(bytes: Uint8Array, ext: string): Promise<string>;

  createTeam(draft: TeamDraft): Promise<Id>;
  updateTeam(id: Id, draft: TeamDraft): Promise<void>;
  archiveTeam(id: Id): Promise<void>;
  pickFolder(): Promise<{ name: string; path: string; isRepo: boolean } | null>;

  setTaskStatus(taskId: Id, status: TaskStatus): Promise<void>;

  /** Start the team's lead (or the front desk for null) without saying anything. */
  wake(teamId: Id | null): Promise<void>;
  /** Hand an agent a fresh context: new session, same ledger. */
  rotate(agentId: Id): Promise<void>;
  stopAgent(agentId: Id): Promise<void>;
  wakeAgent(agentId: Id): Promise<void>;
  /** Hand its pending items to a lead now, whatever flock thinks it is doing. */
  nudge(agentId: Id): Promise<void>;

  /** Terminal: returns what is already on screen; output then arrives by `onTerm`. */
  attach(agentId: Id, cols: number, rows: number): Promise<string>;
  detach(agentId: Id): Promise<void>;
  write(agentId: Id, data: string): Promise<void>;
  resize(agentId: Id, cols: number, rows: number): Promise<void>;

  setSettings(patch: Partial<Settings>): Promise<void>;
  openPath(path: string): Promise<void>;
  openExternal(url: string): Promise<void>;

  updateState(): Promise<UpdateState>;
  checkForUpdates(): Promise<void>;
  installUpdate(): Promise<void>;

  onPatch(cb: (patches: Patch[]) => void): () => void;
  onTerm(cb: (agentId: Id, data: string) => void): () => void;
  onUpdate(cb: (state: UpdateState) => void): () => void;
}

// ─── Small shared helpers ────────────────────────────────────────────────────

export const OPEN_TASK: TaskStatus[] = ["todo", "doing", "review"];

export function isLive(a: Agent): boolean {
  return a.status === "starting" || a.status === "working" || a.status === "idle" || a.status === "blocked";
}

export function roleLabel(role: Role): string {
  switch (role) {
    case "chief":
      return "Front desk";
    case "lead":
      return "Lead";
    case "engineer":
      return "Engineer";
    case "researcher":
      return "Researcher";
    case "reviewer":
      return "Reviewer";
    case "qa":
      return "QA";
  }
}

export const MODELS: { value: string; label: string }[] = [
  { value: "", label: "Default" },
  { value: "fable", label: "Fable" },
  { value: "opus", label: "Opus" },
  { value: "sonnet", label: "Sonnet" },
  { value: "haiku", label: "Haiku" },
];

export const EFFORTS: { value: string; label: string }[] = [
  { value: "", label: "Default" },
  { value: "low", label: "Low" },
  { value: "medium", label: "Medium" },
  { value: "high", label: "High" },
  { value: "xhigh", label: "Extra high" },
  { value: "max", label: "Max" },
];
