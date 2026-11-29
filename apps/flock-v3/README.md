# flock v3

Teams of Claude Code agents, each with a lead you talk to.

You tell a team's lead whatever is on your mind. flock writes it down, the lead
turns it into tasks, starts workers on them in their own git worktrees, holds
each change to the team's gates (a reviewer agent, your sign-off), and tells you
what became of what you said. Every agent is your own Claude Code, signed in as
you, running in a terminal you can open and type into.

This is the Electron rewrite. v2 (`apps/flock-desktop`, Tauri) is untouched and
the two can run side by side: v3 keeps everything under `~/.flock-v3`.

## Run it

```sh
npm install
npm run dev          # the app, with hot reload
npm run ui:harness   # the interface alone, in a browser, on a scripted organisation
                     # → http://localhost:1431/harness.html
npm test             # the ledger, the gates, roles, connectors (no agents started)
FLOCK_E2E=1 npx vitest run test/e2e.test.ts   # the whole loop against real Claude Code (uses tokens)
npm run dist         # a packaged, self-updating app in release/
```

`FLOCK_HOME=/some/dir` runs on a separate ledger (a second instance, a test).

## How it works

```
you ── note ──▶ ledger ──▶ lead ──▶ tasks ──▶ workers (own worktree + branch)
                  ▲                              │ report
                  └── reply / question ◀── lead ◀┘ ──▶ reviewer ──▶ your sign-off ──▶ done
```

- **The ledger** (`src/main/store.ts`) is the truth: notes, tasks, agents, gates,
  questions, as append-only JSONL under `~/.flock-v3/ledger`. An agent's context
  is a cache of it. A lead that is compacted, restarted or given a fresh context
  is handed the ledger again and carries on.
- **Agents are real sessions** (`src/main/pty.ts`): `claude`, unmodified, in a
  pseudo-terminal. Only the session you are looking at is drawn.
- **Hooks say what a session is doing** (`src/main/orchestrator.ts`): each launch
  passes its own `--settings` with HTTP hooks to a server on the loopback
  interface. The `Stop` hook is where flock refuses to let a lead end its turn
  with a note unaccounted for, or a worker end one without reporting.
- **Tools are how agents act on the ledger** (`src/main/tools.ts`): the same
  server speaks MCP. A lead can create tasks and start workers, a worker can only
  report, a reviewer can only deliver a verdict; `complete_task` refuses while a
  gate is open.
- **Mail** is how anything reaches an agent: as its first prompt when it starts,
  typed at its prompt when it is idle, or attached to its next tool call when it
  is mid-turn. Agents never message each other directly; Claude Code's own
  session-to-session messaging is refused for flock sessions so that everything
  said is in the ledger.
- **Connectors** are MCP servers set on a team and given only to its agents.

## Layout

```
src/shared/types.ts     the records, and the window ⇄ main contract
src/main/               store, env, pty, git, prompts, tools, server, orchestrator, updater
src/preload/            the only bridge the page has
src/renderer/           the window (React); harness.tsx is the same window on fake data
test/                   ledger.test.ts (fast), e2e.test.ts (real agents, opt-in)
```
