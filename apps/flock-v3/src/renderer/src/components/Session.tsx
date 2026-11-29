import { FitAddon } from "@xterm/addon-fit";
import { Terminal as Xterm, type ITheme } from "@xterm/xterm";
import "@xterm/xterm/css/xterm.css";
import { useEffect, useRef } from "react";
import type { Agent, Id } from "../../../shared/types";
import { isLive, roleLabel } from "../../../shared/types";
import { api } from "../bridge";
import { useNav } from "../App";
import { useData } from "../store";
import { statusWord } from "../util";
import { CloseIcon, RenewIcon, SleepIcon, WakeIcon } from "./icons";

// An agent's session: the real Claude Code, running, that you can read and
// type into. Only the session on screen is drawn at all; every other agent's
// output stays in the main process until you open it.

const DARK: ITheme = {
  background: "#16181d",
  foreground: "#eceef1",
  cursor: "#eceef1",
  cursorAccent: "#16181d",
  selectionBackground: "#b8c1cc40",
  black: "#1f2228",
  red: "#ff7b72",
  green: "#56d394",
  yellow: "#e3b85c",
  blue: "#79aef2",
  magenta: "#d9a0e6",
  cyan: "#6fd1d9",
  white: "#d6d9de",
  brightBlack: "#7c828b",
  brightRed: "#ffa198",
  brightGreen: "#7ee3ad",
  brightYellow: "#f0cd85",
  brightBlue: "#a3c8f7",
  brightMagenta: "#e8bff0",
  brightCyan: "#9be3e8",
  brightWhite: "#ffffff",
};

// On paper "white" is ink and the bright colours go deeper, so a program that
// prints white or bright text stays readable on a light ground.
const LIGHT: ITheme = {
  background: "#ffffff",
  foreground: "#111318",
  cursor: "#111318",
  cursorAccent: "#ffffff",
  selectionBackground: "#4d596633",
  black: "#f3f4f6",
  red: "#c21f2d",
  green: "#1f7a43",
  yellow: "#8a5a00",
  blue: "#1f5fbf",
  magenta: "#9b3a8a",
  cyan: "#0b7285",
  white: "#111318",
  brightBlack: "#676c75",
  brightRed: "#a01622",
  brightGreen: "#155c32",
  brightYellow: "#6b4500",
  brightBlue: "#174a96",
  brightMagenta: "#7a2d6c",
  brightCyan: "#085766",
  brightWhite: "#000000",
};

const FONT = 'ui-monospace, "SF Mono", Menlo, Monaco, "Cascadia Mono", Consolas, "Liberation Mono", monospace';

function themeNow(): ITheme {
  return document.documentElement.dataset.theme === "light" ? LIGHT : DARK;
}

function Terminal({ agentId }: { agentId: Id }) {
  const host = useRef<HTMLDivElement>(null);

  useEffect(() => {
    const el = host.current;
    if (!el) return;
    const term = new Xterm({
      fontFamily: FONT,
      fontSize: 12.5,
      lineHeight: 1.2,
      cursorBlink: true,
      scrollback: 2000,
      macOptionIsMeta: true,
      allowProposedApi: true,
      theme: themeNow(),
    });
    const fit = new FitAddon();
    term.loadAddon(fit);
    term.open(el);
    try {
      fit.fit();
    } catch {
      /* not laid out yet */
    }

    let alive = true;
    let ready = false;
    const early: string[] = [];
    const offTerm = api.onTerm((id, data) => {
      if (id !== agentId) return;
      if (ready) term.write(data);
      else early.push(data);
    });
    void api.attach(agentId, term.cols, term.rows).then((replay) => {
      if (!alive) return;
      if (replay) term.write(replay);
      for (const d of early) term.write(d);
      ready = true;
      term.focus();
    });

    const onData = term.onData((d) => void api.write(agentId, d));
    const onResize = term.onResize(({ cols, rows }) => void api.resize(agentId, cols, rows));

    let raf = 0;
    const observer = new ResizeObserver(() => {
      cancelAnimationFrame(raf);
      raf = requestAnimationFrame(() => {
        try {
          fit.fit();
        } catch {
          /* gone */
        }
      });
    });
    observer.observe(el);

    const themeWatch = new MutationObserver(() => {
      term.options.theme = themeNow();
    });
    themeWatch.observe(document.documentElement, { attributes: true, attributeFilter: ["data-theme"] });

    return () => {
      alive = false;
      cancelAnimationFrame(raf);
      observer.disconnect();
      themeWatch.disconnect();
      offTerm();
      onData.dispose();
      onResize.dispose();
      void api.detach(agentId);
      term.dispose();
    };
  }, [agentId]);

  return <div className="term-wrap" ref={host} />;
}

export function Session({ agentId }: { agentId: Id }) {
  const data = useData();
  const { closeSide, openTask } = useNav();
  const agent = data.agents.get(agentId);
  if (!agent) return null;
  const task = agent.taskId ? data.tasks.get(agent.taskId) : undefined;
  const live = isLive(agent);
  const isLead = agent.role === "lead" || agent.role === "chief";
  const sub = [isLead ? "" : roleLabel(agent.role), task ? task.key : "", agent.model || "", statusWord(agent.status)].filter(Boolean).join(" · ");

  return (
    <aside className="panel side" aria-label={`${agent.name}'s terminal`}>
      <div className="side-headbar drag">
        <span className={`dot ${agent.status}`} />
        <div className="grow">
          <div className="side-title">{agent.name}</div>
          <div className="side-sub">{sub}</div>
        </div>
        {task ? (
          <button className="btn quiet small" onClick={() => openTask(task.id)}>
            {task.key}
          </button>
        ) : null}
        {isLead ? (
          <button className="icon-btn" aria-label="Restart with a clean memory" title="Restart with a clean memory. Tasks and notes are kept" onClick={() => void api.rotate(agent.id)}>
            <RenewIcon />
          </button>
        ) : null}
        {live ? (
          <button className="icon-btn" aria-label="Put to sleep" title="Put to sleep. It wakes up when it gets a message" onClick={() => void api.stopAgent(agent.id)}>
            <SleepIcon />
          </button>
        ) : (
          <button className="icon-btn" aria-label="Wake up" title="Wake up" onClick={() => void api.wakeAgent(agent.id)}>
            <WakeIcon />
          </button>
        )}
        <button className="icon-btn" aria-label="Close" onClick={closeSide}>
          <CloseIcon />
        </button>
      </div>

      <div className="session">
        {agent.status === "blocked" && agent.reason ? (
          <div className="session-banner" role="status">
            {agent.reason}
          </div>
        ) : null}
        {agent.status === "starting" && agent.reason ? (
          <div className="session-banner" role="status">
            Answer the question in the terminal below.
          </div>
        ) : null}
        {live ? <Terminal key={agent.startedAt ?? 0} agentId={agent.id} /> : <Rest agent={agent} />}
      </div>
    </aside>
  );
}

function Rest({ agent }: { agent: Agent }) {
  if (agent.status === "failed") {
    return (
      <div className="session-rest">
        <h3>{agent.name} stopped</h3>
        <p>{agent.reason || "It stopped unexpectedly."}</p>
        <button className="btn primary" onClick={() => void api.wakeAgent(agent.id)}>
          Start again
        </button>
      </div>
    );
  }
  if (agent.status === "ended") {
    return (
      <div className="session-rest">
        <h3>{agent.name} is finished</h3>
        <p>Its task is closed. Open the task to see what it did.</p>
        {agent.hasSession ? (
          <button className="btn outline" onClick={() => void api.wakeAgent(agent.id)}>
            Open it again
          </button>
        ) : null}
      </div>
    );
  }
  return (
    <div className="session-rest">
      <h3>{agent.name} is asleep</h3>
      <p>
        {agent.hasSession ? "It wakes up when it gets a message. Its conversation is saved." : "It starts when it gets its first message."}
        {agent.reason ? ` ${agent.reason}` : ""}
      </p>
      <button className="btn outline" onClick={() => void api.wakeAgent(agent.id)}>
        Wake up now
      </button>
    </div>
  );
}
