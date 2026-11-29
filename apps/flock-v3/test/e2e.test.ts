import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { expect, test } from "vitest";
import { agentEnv, resolveShellPath } from "../src/main/env";
import { setGitEnv } from "../src/main/git";
import { Orchestrator } from "../src/main/orchestrator";
import { resolvePaths, setLogPath } from "../src/main/paths";
import { plainTail, PtyManager } from "../src/main/pty";
import { AgentServer } from "../src/main/server";
import { Store } from "../src/main/store";

// The whole loop against the real Claude Code: a note goes in, a lead files
// it, a worker changes a scratch repository in its own worktree, a reviewer
// passes it, the lead closes the task. Costs real tokens, so it only runs when
// asked:  FLOCK_E2E=1 npx vitest run test/e2e.test.ts
//
// FLOCK_E2E_MODEL picks the model for every agent (default haiku).

const enabled = !!process.env.FLOCK_E2E;
const model = process.env.FLOCK_E2E_MODEL || "haiku";

test.skipIf(!enabled)(
  "a note becomes a reviewed change",
  async () => {
    const root = fs.mkdtempSync(path.join(process.env.FLOCK_E2E_DIR || os.tmpdir(), "flock-e2e-"));
    process.env.FLOCK_HOME = path.join(root, "home");
    const repo = path.join(root, "greeter");
    fs.mkdirSync(repo, { recursive: true });
    fs.writeFileSync(path.join(repo, "greet.js"), `export function greet(name) {\n  return \`Hello, \${name}!\`;\n}\n`);
    fs.writeFileSync(
      path.join(repo, "greet.test.js"),
      `import assert from "node:assert";\nimport { test } from "node:test";\nimport { greet } from "./greet.js";\n\ntest("greet", () => {\n  assert.equal(greet("Ada"), "Hello, Ada!");\n});\n`,
    );
    fs.writeFileSync(path.join(repo, "package.json"), `{ "name": "greeter", "type": "module", "scripts": { "test": "node --test" } }\n`);
    const gitc = (...a: string[]): void => void execFileSync("git", ["-C", repo, ...a], { stdio: "ignore" });
    gitc("init", "-b", "main");
    gitc("add", ".");
    gitc("-c", "user.name=flock", "-c", "user.email=flock@example.invalid", "commit", "-m", "greeter");

    const paths = resolvePaths();
    setLogPath(paths.log);
    const store = new Store(paths.ledger);
    store.load();
    store.setSettings({ userName: "Sam", frontDesk: false });
    const pty = new PtyManager();
    const o = new Orchestrator(store, pty, paths);
    const server = new AgentServer(o, "e2e");
    const shellPath = await resolveShellPath();
    o.setShellPath(shellPath);
    setGitEnv(agentEnv(shellPath, {}));
    o.setPort(await server.listen());
    o.boot();

    const claude = await o.claude();
    expect("path" in claude, JSON.stringify(claude)).toBe(true);

    const screens = new Map<string, string>();
    pty.on("data", (id, chunk) => screens.set(id, ((screens.get(id) ?? "") + chunk).slice(-20000)));

    const teamId = o.createTeam({
      name: "Greeter",
      key: "GRT",
      charter: "Owns the greeter library. Keep changes small and tested with `npm test`.",
      repos: [{ name: "greeter", path: repo }],
      lead: { model, effort: "" },
      workers: { model, effort: "" },
      maxWorkers: 2,
      gates: { review: true, approval: false },
      autonomy: (process.env.FLOCK_E2E_AUTONOMY as "full" | "auto" | "guarded") || "full",
      isolation: "worktree",
      connectors: [],
      inheritConnectors: true,
    });

    o.say(teamId, "add a farewell(name) function to greet.js that returns 'Goodbye, <name>!' and cover it with a test. also, unrelated: which node version does this repo need? just tell me, no task needed");

    const started = Date.now();
    const seen = new Set<string>();
    const answered = new Set<string>();
    const dump = (): void => {
      for (const m of store.all("messages").sort((a, b) => a.at - b.at)) {
        if (seen.has(m.id)) continue;
        seen.add(m.id);
        console.log(`[${Math.round((m.at - started) / 1000)}s] ${m.kind}${m.from ? ` ${m.from}` : ""}: ${m.text.slice(0, 600)}`);
      }
    };

    const deadline = Date.now() + 14 * 60_000;
    let done = false;
    let second = false;
    while (Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 3000));
      dump();
      // "One more thing", said while the lead is in the middle of its turn.
      const leadNow = store.all("agents").find((a) => a.role === "lead");
      if (!second && leadNow?.status === "working" && leadNow.toolCalls >= 1) {
        second = true;
        o.say(teamId, "one more thing: greet.js should also export shout(name), the greeting in upper case, with a test");
      }
      const tasks = store.all("tasks");
      const agents = store.all("agents");
      if (agents.some((a) => a.status === "failed")) break;
      // The scratch repository is new to Claude Code, which asks before a lead
      // may reach it. In the app you answer that in the session; here the test
      // is the person, and the folder is one it just made.
      for (const q of store.all("questions").filter((x) => x.state === "open" && x.kind === "attention")) {
        const screen = plainTail(screens.get(q.agentId) ?? "", 2500);
        if (/Yes,\s*(add\s*it|I\s*trust\s*this\s*folder)/.test(screen) && !answered.has(q.id)) {
          answered.add(q.id);
          console.log(`[answering the folder question for ${store.get("agents", q.agentId)?.name}]`);
          pty.write(q.agentId, "\x1b[B");
          await new Promise((r) => setTimeout(r, 300));
          pty.write(q.agentId, "\r");
        }
      }
      const open = store.all("questions").filter((q) => q.state === "open" && !answered.has(q.id));
      if (open.length) {
        console.log("needs you:", open.map((q) => `${q.kind}: ${q.text}`).join(" | "));
        break;
      }
      if (tasks.length && tasks.every((t) => t.status === "done") && agents.find((a) => a.role === "lead")?.status === "idle") {
        done = true;
        break;
      }
    }
    dump();

    console.log("\n── agents");
    for (const a of store.all("agents")) {
      console.log(`${a.name} · ${a.role} · ${a.status} · tools ${a.toolCalls}${a.reason ? ` · ${a.reason}` : ""}${a.branch ? ` · ${a.branch}` : ""}`);
    }
    console.log("\n── notes");
    for (const n of store.all("notes")) console.log(`${n.ref} [${n.state}] ${JSON.stringify(n.filed ?? null)}`);
    console.log("\n── tasks");
    for (const t of store.all("tasks")) {
      console.log(`${t.key} [${t.status}] ${t.title} · review ${t.review} · approval ${t.approval}`);
      for (const h of t.history) console.log(`   ${h.by}: ${h.text.slice(0, 300)}`);
      for (const c of t.checkouts) {
        console.log(`   checkout ${c.path} (${c.branch} from ${c.base})`);
        try {
          console.log(execFileSync("git", ["-C", c.path, "log", "--oneline", "-5"]).toString());
        } catch {
          /* no checkout */
        }
      }
    }
    if (!done) {
      for (const a of store.all("agents")) {
        console.log(`\n── screen of ${a.name}\n${plainTail(screens.get(a.id) ?? "", 1500)}`);
      }
    }

    // The lead's session start must have reached flock (it is how the ledger is
    // handed over), and a session flock has seen must come back when resumed.
    const leadEnd = store.all("agents").find((a) => a.role === "lead")!;
    const sawStart = fs.readFileSync(paths.log, "utf8").includes(`session start ${leadEnd.name} startup`);
    let resumed = false;
    if (done) {
      o.stopAgent(leadEnd.id, false);
      await new Promise((r) => setTimeout(r, 2500));
      o.wakeAgent(leadEnd.id);
      for (let i = 0; i < 20 && !resumed; i++) {
        await new Promise((r) => setTimeout(r, 1500));
        resumed = store.get("agents", leadEnd.id)?.status === "idle" && fs.readFileSync(paths.log, "utf8").includes(`session start ${leadEnd.name} resume`);
      }
      console.log("resumed:", resumed, store.get("agents", leadEnd.id)?.status, store.get("agents", leadEnd.id)?.reason ?? "");
    }
    console.log(fs.readFileSync(paths.log, "utf8").split("\n").filter((l) => / hook | session start |restarting/.test(l)).join("\n"));

    o.shutdown();
    server.close();
    await new Promise((r) => setTimeout(r, 1500));

    expect(sawStart, "the SessionStart hook never reached flock").toBe(true);
    expect(leadEnd.hasSession, "the lead's session was never recorded").toBe(true);
    expect(resumed, "the lead's session did not come back when resumed").toBe(true);

    expect(done, "the task was not closed in time").toBe(true);
    const notes = store.all("notes");
    expect(notes.every((n) => n.state === "filed")).toBe(true);
    expect(second, "the second note was never sent").toBe(true);
    for (const task of store.all("tasks").filter((t) => t.kind === "code")) {
      expect(task.review, task.key).toBe("passed");
      expect(task.checkouts[0]?.worktree, task.key).toBe(true);
      // The work is committed on the task's branch, whatever the permission mode.
      const commits = execFileSync("git", ["-C", task.checkouts[0]!.path, "rev-list", "--count", "main..HEAD"]).toString().trim();
      expect(Number(commits), `${task.key} has no commit`).toBeGreaterThan(0);
    }
    console.log(fs.readFileSync(paths.log, "utf8").split("\n").filter((l) => /mid-turn|denied|tool /.test(l)).join("\n"));
  },
  16 * 60_000,
);
