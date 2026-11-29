import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { DEFAULT_SETTINGS } from "../../shared/types";
import type {
  Agent,
  AgentStatus,
  Api,
  Collection,
  DocTypes,
  Id,
  Message,
  Note,
  Patch,
  Question,
  Role,
  Settings,
  Snapshot,
  Task,
  TaskStatus,
  Team,
  TeamDraft,
} from "../../shared/types";
import { App } from "./App";
import { setSeen } from "./seen";
import { startStore } from "./store";
import "./styles/app.css";

// The window without the app around it: the real interface, in a browser, on a
// scripted organisation. Nothing here runs an agent; it exists so the interface
// can be looked at and worked on without starting twenty of them.
//
//   npm run ui:harness → http://localhost:1431/harness.html
//   ?theme=light|dark   ?empty=1 (first run)   ?open=task:API-12 | agent:Nova
//   #org  #needs  #desk  #settings  #team/API/tasks  #team/API/org

const MIN = 60_000;
const now = Date.now();
let seq = 0;
const id = (p: string): Id => `${p}-${++seq}`;

const params = new URLSearchParams(location.search);
const empty = params.has("empty");

const state: Snapshot = {
  settings: { ...DEFAULT_SETTINGS, userName: empty ? "" : "Sam" },
  teams: [],
  agents: [],
  notes: [],
  tasks: [],
  messages: [],
  questions: [],
};

// ─── Building the scripted organisation ──────────────────────────────────────

function team(name: string, key: string, charter: string, repos: string[], gates: { review: boolean; approval: boolean }): Team {
  const t: Team = {
    id: key,
    name,
    key,
    charter,
    repos: repos.map((r) => ({ id: `${key}-${r}`, name: r, path: `/Users/sam/git/${r}` })),
    lead: { model: "", effort: "" },
    workers: { model: "sonnet", effort: "" },
    maxWorkers: 4,
    gates,
    autonomy: "auto",
    isolation: "worktree",
    connectors: [],
    inheritConnectors: true,
    nextTask: 20,
    createdAt: now - 9 * 24 * 60 * MIN + seq,
  };
  state.teams.push(t);
  return t;
}

function agent(teamId: Id | null, role: Role, name: string, status: AgentStatus, extra: Partial<Agent> = {}): Agent {
  const a: Agent = {
    id: id("agent"),
    teamId,
    role,
    name,
    parentId: null,
    cwd: "/Users/sam/git",
    sessionId: id("session"),
    hasSession: true,
    status,
    model: role === "lead" ? "opus" : "sonnet",
    effort: "",
    subagents: 0,
    toolCalls: 12,
    createdAt: now - 60 * MIN + seq,
    activeAt: now,
    startedAt: now - 30 * MIN,
    ...extra,
  };
  state.agents.push(a);
  return a;
}

function task(t: Team, n: number, title: string, status: TaskStatus, extra: Partial<Task> = {}): Task {
  const k: Task = {
    id: `${t.key}-${n}`,
    key: `${t.key}-${n}`,
    teamId: t.id,
    title,
    brief: "",
    kind: "code",
    status,
    noteIds: [],
    checkouts: [],
    review: "none",
    approval: "none",
    history: [],
    createdAt: now - (200 - n) * MIN,
    updatedAt: now - Math.max(1, 40 - n * 2) * MIN,
    ...extra,
  };
  state.tasks.push(k);
  return k;
}

let noteNo = 30;
function note(teamId: Id | null, minsAgo: number, text: string, extra: Partial<Note> = {}): Note {
  const n: Note = { id: id("note"), ref: `N-${++noteNo}`, teamId, text, attachments: [], state: "filed", at: now - minsAgo * MIN, ...extra };
  state.notes.push(n);
  state.messages.push({ id: id("msg"), teamId, at: n.at, kind: "note", text, noteId: n.id });
  return n;
}

function msg(teamId: Id | null, minsAgo: number, m: Partial<Message> & Pick<Message, "kind" | "text">): Message {
  const full: Message = { id: id("msg"), teamId, at: now - minsAgo * MIN, ...m };
  state.messages.push(full);
  return full;
}

if (!empty) {
  const api = team(
    "API",
    "API",
    "Owns the public REST API and its SDKs. Every change ships with tests. Never change a response shape without a version bump. Pull requests go against develop.",
    ["public-api", "api-gateway", "sdk-js"],
    { review: true, approval: true },
  );
  const cloud = team("Cloud", "CLD", "Owns the AWS landing zone and the Terraform modules. Plans are reviewed before any apply.", ["infra-live", "terraform-modules"], {
    review: true,
    approval: true,
  });
  const sre = team("SRE", "SRE", "Owns runbooks, alerts and on-call tooling.", ["runbooks", "observability"], { review: true, approval: false });
  const iam = team("Identity", "IAM", "Owns the Auth0 tenant configuration and the login experience.", ["auth0-tenant", "login-ui"], { review: true, approval: false });

  iam.connectors = [
    { id: "c-auth0", name: "auth0", config: { command: "npx", args: ["-y", "@auth0/auth0-mcp-server", "run"], env: { AUTH0_DOMAIN: "${AUTH0_DOMAIN}" } }, scope: "team", trusted: true },
  ];
  iam.inheritConnectors = false;
  cloud.connectors = [
    { id: "c-aws", name: "aws-docs", config: { command: "uvx", args: ["awslabs.aws-documentation-mcp-server@latest"] }, scope: "team", trusted: true },
    { id: "c-tfc", name: "terraform-cloud", config: { type: "http", url: "https://mcp.example.com/terraform", headers: { Authorization: "Bearer ${TFC_TOKEN}" } }, scope: "lead", trusted: false },
  ];

  const desk = agent(null, "chief", "Front desk", "idle", { model: "sonnet" });
  const apiLead = agent(api.id, "lead", "API lead", "working", { parentId: desk.id, activity: "flock: get task", toolCalls: 48 });
  const cloudLead = agent(cloud.id, "lead", "Cloud lead", "idle", { parentId: desk.id });
  agent(sre.id, "lead", "SRE lead", "asleep", { parentId: desk.id });
  const iamLead = agent(iam.id, "lead", "Identity lead", "working", { parentId: desk.id, activity: "Read …/tenant/rules/enrich.js" });

  // ── API: a morning of thinking out loud ──
  const n1 = note(api.id, 172, "the export endpoint is getting hammered by one customer again. we need rate limiting on /v2/exports, per api key I think. also the 429 body should say when to retry");
  const n2 = note(api.id, 171, "oh and while you're in there the sdk still retries on 429 immediately which makes it worse");
  const n3 = note(api.id, 168, "unrelated: do we log the tenant id on export requests? I couldn't find it in datadog yesterday", { filed: { how: "answered" } });
  const t12 = task(api, 12, "Rate-limit POST /v2/exports per API key", "review", {
    noteIds: [n1.id],
    review: "pending",
    brief:
      "**Goal:** stop a single API key from saturating the export workers.\n\n**Where:** `public-api`, `src/routes/exports` and the shared limiter in `src/middleware/limits.ts`.\n\n**Constraints from Sam:** \"per api key I think\" and \"the 429 body should say when to retry\".\n\n**Done when:** more than 10 export requests a minute from one key return 429 with a `Retry-After` header and a JSON body carrying `retry_after_seconds`; other keys are unaffected; covered by tests.",
    checkouts: [{ repoId: "API-public-api", path: "/Users/sam/.flock-v3/worktrees/api/api-12/public-api", branch: "flock/api-12-rate-limit-exports", base: "origin/develop", worktree: true }],
    history: [
      { at: now - 170 * MIN, by: "API lead", text: "Created from N-31." },
      { at: now - 169 * MIN, by: "API lead", text: "Started Nova (engineer) in public-api." },
      { at: now - 141 * MIN, by: "Nova", text: "Reported done: token bucket per key in limits.ts, 429 with Retry-After and retry_after_seconds. 14 tests added, npm test passes (212/212)." },
      { at: now - 140 * MIN, by: "API lead", text: "Review requested (Juno)." },
    ],
  });
  const t13 = task(api, 13, "SDK: back off on 429 using Retry-After", "review", {
    noteIds: [n2.id],
    review: "passed",
    approval: "pending",
    reviewSummary: "Correct and small. The retry loop now honours Retry-After with jitter and gives up after three attempts. Ran the SDK suite: 88/88.",
    brief: "**Goal:** the JS SDK must not retry a 429 immediately.\n\n**Where:** `sdk-js`, `src/http/retry.ts`.\n\n**Done when:** a 429 waits for `Retry-After` (capped at 30 s, with jitter) before retrying, at most three times.",
    checkouts: [{ repoId: "API-sdk-js", path: "/Users/sam/.flock-v3/worktrees/api/api-13/sdk-js", branch: "flock/api-13-sdk-back-off-on-429", base: "origin/develop", worktree: true }],
    history: [
      { at: now - 169 * MIN, by: "API lead", text: "Created from N-32." },
      { at: now - 150 * MIN, by: "Mika", text: "Reported done: retry.ts honours Retry-After with jitter, three attempts. Tests added." },
      { at: now - 132 * MIN, by: "Lena", text: "Approved: correct and small. Ran the SDK suite: 88/88." },
      { at: now - 131 * MIN, by: "API lead", text: "Asked for your approval." },
    ],
  });
  n1.filed = { how: "task", taskIds: [t12.id] };
  n2.filed = { how: "task", taskIds: [t13.id] };

  msg(api.id, 170, { kind: "event", text: "New task API-12: Rate-limit POST /v2/exports per API key", taskId: t12.id });
  msg(api.id, 169.8, { kind: "event", text: "New task API-13: SDK: back off on 429 using Retry-After", taskId: t13.id });
  msg(api.id, 169.5, { kind: "event", text: "Nova (engineer) started on API-12.", taskId: t12.id });
  msg(api.id, 169.3, { kind: "event", text: "Mika (engineer) started on API-13.", taskId: t13.id });
  msg(api.id, 167, {
    kind: "reply",
    from: "API lead",
    text:
      "Two tasks from that, both started:\n\n- **API-12** rate limiting on `/v2/exports`, per API key, with a retry time in the 429 body. Nova is on it.\n- **API-13** the SDK backing off on 429 instead of retrying at once. Mika is on it.\n\nOn the tenant id: yes, it is logged, as `tenant.id` on the `export.requested` event. It is missing from the Datadog facet list, which is why you could not filter on it. Want a task for the SRE team to add the facet?",
  });

  const n4 = note(api.id, 160, "yes send that to sre. and one thing I'm not sure about, should the limit be per key or per tenant? some tenants have like 40 keys");
  const q1: Question = {
    id: id("q"),
    kind: "question",
    teamId: api.id,
    agentId: apiLead.id,
    taskId: t12.id,
    text: "API-12: a tenant with 40 keys would get 40 times the export budget under a per-key limit. Should the limit be per key, per tenant, or both?",
    options: ["Per key", "Per tenant", "Both: per key, with a tenant ceiling"],
    state: "open",
    at: now - 158 * MIN,
  };
  state.questions.push(q1);
  n4.filed = { how: "task", taskIds: [t12.id] };
  msg(api.id, 159, { kind: "reply", from: "API lead", text: "Passed the facet request to the SRE lead. Your second point changes API-12, so I've attached it there and I need a decision from you before Nova goes further than per-key." });
  msg(api.id, 158, { kind: "question", text: q1.text, questionId: q1.id, taskId: t12.id, from: "API lead" });

  msg(api.id, 150, { kind: "event", text: "Mika finished API-13.", taskId: t13.id });
  msg(api.id, 149.6, { kind: "event", text: "Lena (reviewer) started on API-13.", taskId: t13.id });
  msg(api.id, 141, { kind: "event", text: "Nova finished API-12.", taskId: t12.id });
  msg(api.id, 140, { kind: "event", text: "Juno (reviewer) started on API-12.", taskId: t12.id });
  msg(api.id, 132, { kind: "event", tone: "good", text: "API-13 passed review.", taskId: t13.id });
  const q2: Question = {
    id: id("q"),
    kind: "approval",
    teamId: api.id,
    agentId: apiLead.id,
    taskId: t13.id,
    text: "Approve API-13? SDK: back off on 429 using Retry-After",
    detail:
      "The JS SDK now waits for Retry-After (capped at 30 s, with jitter) before retrying a 429, and gives up after three attempts.\n\nChanged: sdk-js/src/http/retry.ts and its tests. One commit on flock/api-13-sdk-back-off-on-429, not pushed.\nVerified: the SDK suite passes 88/88; the reviewer ran it independently.",
    options: ["Approve", "Request changes"],
    state: "open",
    at: now - 131 * MIN,
  };
  state.questions.push(q2);
  msg(api.id, 131, { kind: "question", text: q2.text, questionId: q2.id, taskId: t13.id, from: "API lead" });
  msg(api.id, 130, { kind: "reply", quiet: true, from: "API lead", text: "API-13 passed review and needs your approval. API-12 is in review with Juno." });

  const n5 = note(api.id, 34, "we should probably version the error format at some point, every endpoint invents its own. not now");
  const t17 = task(api, 17, "One error format across endpoints, versioned", "backlog", {
    noteIds: [n5.id],
    brief: "Sam: \"every endpoint invents its own. not now\". Survey the current error bodies and propose a single versioned shape.",
    history: [{ at: now - 33 * MIN, by: "API lead", text: "Created from N-35." }],
  });
  n5.filed = { how: "task", taskIds: [t17.id] };
  msg(api.id, 33, { kind: "event", text: "New task API-17 (for later): One error format across endpoints, versioned", taskId: t17.id });
  msg(api.id, 32.5, { kind: "reply", from: "API lead", text: "Saved as **API-17** for later. Nothing started." });

  const n6 = note(api.id, 6, "pagination on /v2/documents is off by one when the cursor lands on a deleted row. customer ticket from this morning, screenshot attached", {
    attachments: ["/Users/sam/.flock-v3/attachments/2026-11-29-9f2c1a.png"],
  });
  const t14 = task(api, 14, "Fix cursor pagination skipping a row after a delete", "doing", {
    noteIds: [n6.id],
    brief: "**Goal:** `/v2/documents` must not skip or repeat a row when the cursor row was deleted.\n\n**Where:** `public-api`, `src/routes/documents/list.ts`.\n\n**Done when:** a regression test reproduces the ticket and passes.",
    checkouts: [{ repoId: "API-public-api", path: "/Users/sam/.flock-v3/worktrees/api/api-14/public-api", branch: "flock/api-14-fix-cursor-pagination", base: "origin/develop", worktree: true }],
    history: [
      { at: now - 5 * MIN, by: "API lead", text: "Created from N-36." },
      { at: now - 4.6 * MIN, by: "API lead", text: "Started Ezra (researcher) in public-api." },
      { at: now - 4.5 * MIN, by: "API lead", text: "Started Remy (engineer) in public-api." },
    ],
  });
  n6.filed = { how: "task", taskIds: [t14.id] };
  msg(api.id, 5, { kind: "event", text: "New task API-14: Fix cursor pagination skipping a row after a delete", taskId: t14.id });
  msg(api.id, 4.6, { kind: "event", text: "Ezra (researcher) started on API-14.", taskId: t14.id });
  msg(api.id, 4.5, { kind: "event", text: "Remy (engineer) started on API-14.", taskId: t14.id });
  msg(api.id, 4, { kind: "reply", from: "API lead", text: "That is **API-14**. Ezra is finding every place the cursor is decoded, and Remy is writing the regression test from the ticket's screenshot first." });
  note(api.id, 0.4, "also can we get a changelog entry for the rate limit before it ships", { state: "delivered", filed: undefined });

  task(api, 16, "Document the export limits in the API reference", "todo", { kind: "ops", brief: "Follow-up to API-12 once the numbers are final." });
  task(api, 18, "Drop the v1 export route", "backlog", { brief: "Usage is under 0.1% of export calls." });
  task(api, 11, "Return 404, not 500, for an unknown export id", "done", {
    review: "passed",
    approval: "passed",
    result: "Unknown export ids now return 404 with the standard error body. One commit on `flock/api-11-unknown-export-404`, pull request opened against develop.",
    pr: "https://github.com/example/public-api/pull/482",
    closedAt: now - 26 * 60 * MIN,
  });
  task(api, 10, "Trim whitespace in tenant slugs", "dropped", { closedAt: now - 30 * 60 * MIN });

  agent(api.id, "engineer", "Nova", "idle", { parentId: apiLead.id, taskId: t12.id, branch: t12.checkouts[0]!.branch });
  agent(api.id, "reviewer", "Juno", "working", { parentId: apiLead.id, taskId: t12.id, activity: "Run npm test -- limits", toolCalls: 9 });
  agent(api.id, "engineer", "Mika", "asleep", { parentId: apiLead.id, taskId: t13.id });
  agent(api.id, "reviewer", "Lena", "ended", { parentId: apiLead.id, taskId: t13.id });
  agent(api.id, "researcher", "Ezra", "working", { parentId: apiLead.id, taskId: t14.id, activity: "Search decodeCursor", toolCalls: 6 });
  agent(api.id, "engineer", "Remy", "working", { parentId: apiLead.id, taskId: t14.id, activity: "Edit …/documents/list.test.ts", subagents: 1, toolCalls: 17 });

  // ── Cloud: an agent that needs permission ──
  const c7 = task(cloud, 7, "Move the artifact bucket to intelligent tiering", "doing", {
    brief: "Apply the lifecycle rule in `infra-live/prod/storage`. Plan first.",
    history: [{ at: now - 21 * MIN, by: "Cloud lead", text: "Started Odin (engineer) in infra-live." }],
  });
  const odin = agent(cloud.id, "engineer", "Odin", "blocked", { parentId: cloudLead.id, taskId: c7.id, reason: "Waiting for your permission." });
  state.questions.push({
    id: id("q"),
    kind: "permission",
    teamId: cloud.id,
    agentId: odin.id,
    taskId: c7.id,
    text: "Odin wants to run: terraform plan -out=tiering.plan",
    detail: "cd prod/storage && terraform plan -out=tiering.plan",
    options: ["Allow", "Deny"],
    state: "open",
    at: now - 2 * MIN,
  });
  task(cloud, 8, "Pin the AWS provider across modules", "todo");
  note(cloud.id, 22, "artifact bucket costs are silly, move it to intelligent tiering", { filed: { how: "task", taskIds: [c7.id] } });
  msg(cloud.id, 21, { kind: "event", text: "New task CLD-7: Move the artifact bucket to intelligent tiering", taskId: c7.id });
  msg(cloud.id, 20.5, { kind: "event", text: "Odin (engineer) started on CLD-7.", taskId: c7.id });
  msg(cloud.id, 20, { kind: "reply", from: "Cloud lead", text: "That is **CLD-7**. Odin will plan it first. Nothing is applied until you approve." });

  // ── SRE: asked by the API lead ──
  const s3 = task(sre, 3, "Add tenant.id as a Datadog facet on export events", "todo", { kind: "ops" });
  note(sre.id, 159, "Export requests log tenant.id on the export.requested event, but it is not a facet in Datadog, so nobody can filter on it. Please add the facet. Sam asked for this.", {
    filed: { how: "task", taskIds: [s3.id] },
    requestedBy: apiLead.id,
    requestedFor: t12.id,
  });
  msg(sre.id, 158, { kind: "event", text: "New task SRE-3: Add tenant.id as a Datadog facet on export events", taskId: s3.id });
  msg(api.id, 159.2, { kind: "event", text: "Asked the SRE team: Export requests log tenant.id on the export.requested event, but it is not a facet in Datadog" });
  void n3;

  // ── Identity ──
  const i4 = task(iam, 4, "Verify the passwordless flow on the staging tenant", "doing", { kind: "research" });
  const i5 = task(iam, 5, "Add the department claim to ID tokens", "doing");
  agent(iam.id, "qa", "Iris", "working", { parentId: iamLead.id, taskId: i4.id, activity: "wink: click", toolCalls: 22 });
  agent(iam.id, "engineer", "Kai", "working", { parentId: iamLead.id, taskId: i5.id, activity: "Edit …/actions/post-login.js", subagents: 2, toolCalls: 31 });

  // ── The front desk ──
  const d1 = note(null, 23, "artifact bucket costs are silly, move it to intelligent tiering. and someone should check passwordless still works on staging after friday's tenant change", {
    filed: { how: "routed", teamIds: [cloud.id, iam.id] },
  });
  void d1;
  msg(null, 22.5, { kind: "reply", from: "Front desk", text: "The bucket went to **Cloud**. The passwordless check went to **Identity**." });
}

// ─── The stand-in for the main process ───────────────────────────────────────

const patchListeners = new Set<(p: Patch[]) => void>();
const termListeners = new Set<(id: Id, data: string) => void>();

function put<C extends Collection>(collection: C, doc: DocTypes[C]): void {
  const list = state[collection] as DocTypes[C][];
  const i = list.findIndex((x) => x.id === doc.id);
  if (i >= 0) list[i] = doc;
  else list.push(doc);
  const patch = { collection, doc } as Patch;
  for (const l of patchListeners) l([patch]);
}

function change<C extends Collection>(collection: C, docId: Id, patch: Partial<DocTypes[C]>): void {
  const cur = (state[collection] as DocTypes[C][]).find((x) => x.id === docId);
  if (cur) put(collection, { ...cur, ...patch });
}

const later = (ms: number, fn: () => void): void => void setTimeout(fn, ms);

/** A lead's turn, scripted: enough to see a note travel through its states. */
function pretendTurn(teamId: Id | null, n: Note): void {
  const lead = state.agents.find((a) => a.teamId === teamId && (a.role === "lead" || a.role === "chief"));
  const t = state.teams.find((x) => x.id === teamId);
  if (!lead) return;
  later(500, () => {
    change("notes", n.id, { state: "delivered", deliveredAt: Date.now() });
    change("agents", lead.id, { status: "working", activity: "Thinking" });
  });
  later(1600, () => change("agents", lead.id, { activity: "flock: create task" }));
  later(2600, () => {
    if (t) {
      const key = `${t.key}-${t.nextTask}`;
      change("teams", t.id, { nextTask: t.nextTask + 1 });
      const title = n.text.split(/[.\n]/)[0]!.slice(0, 70);
      put("tasks", {
        id: key,
        key,
        teamId: t.id,
        title: title.charAt(0).toUpperCase() + title.slice(1),
        brief: n.text,
        kind: "code",
        status: "todo",
        noteIds: [n.id],
        checkouts: [],
        review: "none",
        approval: "none",
        history: [{ at: Date.now(), by: lead.name, text: `Created from ${n.ref}.` }],
        createdAt: Date.now(),
        updatedAt: Date.now(),
      });
      change("notes", n.id, { state: "filed", filed: { how: "task", taskIds: [key] }, filedAt: Date.now() });
      put("messages", { id: id("msg"), teamId, at: Date.now(), kind: "event", text: `New task ${key}: ${title}`, taskId: key });
    } else {
      change("notes", n.id, { state: "filed", filed: { how: "answered" }, filedAt: Date.now() });
    }
  });
  later(3600, () => {
    put("messages", {
      id: id("msg"),
      teamId,
      at: Date.now(),
      kind: "reply",
      from: lead.name,
      text: t ? "Saved as a task. (This is the demo: no agent is running.)" : "This is the demo: no agent is running, so nothing was sent to a team.",
    });
    change("agents", lead.id, { status: "idle", activity: undefined });
  });
}

const mock: Api = {
  snapshot: async () => structuredClone(state),
  info: async () => ({ version: "3.0.0-harness", platform: params.get("platform") ?? "browser", dataDir: "/Users/sam/.flock-v3", claude: { path: "/Users/sam/.local/bin/claude", version: "2.1.332 (Claude Code)" } }),
  say: async (teamId, text, attachments = []) => {
    const n: Note = { id: id("note"), ref: `N-${++noteNo}`, teamId, text, attachments, state: "captured", at: Date.now() };
    put("notes", n);
    put("messages", { id: id("msg"), teamId, at: n.at, kind: "note", text, noteId: n.id });
    pretendTurn(teamId, n);
  },
  answer: async (questionId, answer) => {
    const q = state.questions.find((x) => x.id === questionId);
    change("questions", questionId, { state: "answered", answer, answeredAt: Date.now() });
    if (q?.kind === "permission") change("agents", q.agentId, { status: "working", reason: undefined, activity: "Run terraform plan" });
    if (q?.kind === "approval" && q.taskId) change("tasks", q.taskId, { approval: /^approve/i.test(answer) ? "passed" : "failed" });
  },
  stageImage: async (_bytes, ext) => `/Users/sam/.flock-v3/attachments/pasted-${Date.now()}.${ext}`,
  createTeam: async (d: TeamDraft) => {
    const t: Team = {
      id: d.key || id("team"),
      ...d,
      repos: d.repos.map((r) => ({ id: id("repo"), ...r })),
      connectors: d.connectors.map((c) => ({ id: id("conn"), ...c })),
      nextTask: 1,
      createdAt: Date.now(),
    };
    put("teams", t);
    put("agents", {
      id: id("agent"),
      teamId: t.id,
      role: "lead",
      name: `${t.name} lead`,
      parentId: null,
      cwd: "",
      sessionId: "",
      hasSession: false,
      status: "asleep",
      model: "",
      effort: "",
      subagents: 0,
      toolCalls: 0,
      createdAt: Date.now(),
      activeAt: Date.now(),
    });
    return t.id;
  },
  updateTeam: async (teamId, d) => {
    const t = state.teams.find((x) => x.id === teamId);
    if (t) put("teams", { ...t, ...d, repos: d.repos.map((r) => ({ id: id("repo"), ...r })), connectors: d.connectors.map((c) => ({ id: id("conn"), ...c })) });
  },
  archiveTeam: async (teamId) => change("teams", teamId, { archived: true }),
  pickFolder: async () => ({ name: "billing-service", path: "/Users/sam/git/billing-service", isRepo: true }),
  setTaskStatus: async (taskId, status) => change("tasks", taskId, { status, updatedAt: Date.now() }),
  wake: async () => {},
  rotate: async () => {},
  stopAgent: async (agentId) => change("agents", agentId, { status: "asleep", activity: undefined }),
  wakeAgent: async (agentId) => change("agents", agentId, { status: "idle" }),
  nudge: async (agentId) => {
    const a = state.agents.find((x) => x.id === agentId);
    const open = state.notes.filter((n) => n.teamId === a?.teamId && n.state === "delivered");
    for (const n of open) pretendTurn(n.teamId, { ...n, state: "captured" });
  },
  attach: async (agentId) => {
    const a = state.agents.find((x) => x.id === agentId);
    return `\x1b[2m  interface harness\x1b[0m\r\n\r\n  In the app this panel is ${a?.name ?? "the agent"}'s own Claude Code session:\r\n  the real program, running, that you can read and type into.\r\n\r\n  Nothing is running here.\r\n`;
  },
  detach: async () => {},
  write: async (agentId, data) => {
    for (const l of termListeners) l(agentId, data === "\r" ? "\r\n" : data);
  },
  resize: async () => {},
  setSettings: async (patch: Partial<Settings>) => {
    state.settings = { ...state.settings, ...patch };
    for (const l of patchListeners) l([{ settings: state.settings }]);
  },
  openPath: async () => {},
  openExternal: async (url) => void window.open(url, "_blank", "noopener"),
  updateState: async () => ({ state: "none", checkedAt: Date.now() }),
  checkForUpdates: async () => {},
  installUpdate: async () => {},
  onPatch: (cb) => {
    patchListeners.add(cb);
    return () => patchListeners.delete(cb);
  },
  onTerm: (cb) => {
    termListeners.add(cb);
    return () => termListeners.delete(cb);
  },
  onUpdate: () => () => {},
};

window.flock = mock;

// What the demo's user has already read: everything up to a while ago.
setSeen(empty ? {} : Object.fromEntries(state.teams.map((t) => [t.id, now - (t.key === "API" ? 140 : t.key === "CLD" ? 30 : 5) * MIN])));

// A little life: agents that are working change what they are doing.
if (!empty && !params.has("still")) {
  const lines: Record<string, string[]> = {
    Remy: ["Edit …/documents/list.test.ts", "Run npm test -- documents", "Read …/documents/cursor.ts", "Edit …/documents/list.ts"],
    Ezra: ["Search decodeCursor", "Read …/lib/cursor.ts", "Search deleted_at", "Read …/exports/list.ts"],
    Juno: ["Run npm test -- limits", "Read …/middleware/limits.ts", "Run git diff origin/develop...HEAD"],
    Kai: ["Edit …/actions/post-login.js", "Run auth0 test action", "Read …/tenant/tenant.yaml"],
    Iris: ["wink: click", "wink: fill form", "wink: screenshot", "wink: verify"],
  };
  setInterval(() => {
    for (const a of state.agents) {
      const set = lines[a.name];
      if (a.status === "working" && set && Math.random() < 0.5) change("agents", a.id, { activity: set[Math.floor(Math.random() * set.length)], toolCalls: a.toolCalls + 1 });
    }
  }, 2200);
}

startStore();
createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <App />
  </StrictMode>,
);
