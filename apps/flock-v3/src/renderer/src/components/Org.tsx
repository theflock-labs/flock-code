import { useEffect, useMemo, useRef, useState } from "react";
import type { Agent, Id } from "../../../shared/types";
import { isLive, roleLabel } from "../../../shared/types";
import { useNav } from "../App";
import { leadOf, teamsOf, useData, type Data } from "../store";
import { agentLine, cx } from "../util";
import { PlusIcon } from "./icons";

// The organisation, drawn: you at the top, the front desk under you, a lead
// per team, and each lead's workers stacked beneath it. Every box is a live
// agent: what it is doing is written in it, and clicking it opens its session.
// The lines to agents that are mid-turn move.
//
// Leads sit side by side and workers stack downward, so the chart grows by a
// column per team and a row per worker: twenty agents fit a window.

const NODE_MAX = 216;
const NODE_MIN = 172;
const NODE_H = 54;
const YOU_W = 132;
const YOU_H = 36;
const COL_GAP = 24;
const LEVEL_GAP = 40;
const STACK_GAP = 8;
const INDENT = 20;
const PAD = 24;
const ADD_W = 38;

interface Box {
  key: string;
  x: number;
  y: number;
  w: number;
  h: number;
  agent?: Agent;
  kind: "you" | "agent" | "add";
  sub?: string;
}

interface Wire {
  d: string;
  live: boolean;
  key: string;
}

/** A line from the bottom of one box to the top of another, with square turns. */
function drop(x1: number, y1: number, x2: number, y2: number): string {
  if (Math.abs(x1 - x2) < 0.5) return `M${x1} ${y1}V${y2}`;
  const mid = y1 + (y2 - y1) / 2;
  const r = Math.min(7, Math.abs(x2 - x1) / 2, (y2 - y1) / 2);
  const s = x2 > x1 ? 1 : -1;
  return `M${x1} ${y1}V${mid - r}Q${x1} ${mid} ${x1 + s * r} ${mid}H${x2 - s * r}Q${x2} ${mid} ${x2} ${mid + r}V${y2}`;
}

/** A line down a lead's left edge and into the side of a worker below it. */
function branch(x: number, y1: number, x2: number, y2: number): string {
  const r = 6;
  return `M${x} ${y1}V${y2 - r}Q${x} ${y2} ${x + r} ${y2}H${x2}`;
}

function layout(
  data: Data,
  only: Id | undefined,
  showFinished: boolean,
  avail: number,
): { boxes: Box[]; wires: Wire[]; width: number; height: number } {
  const boxes: Box[] = [];
  const wires: Wire[] = [];
  const teams = teamsOf(data).filter((t) => !only || t.id === only);
  const desk = !only && data.settings.frontDesk ? leadOf(data, null) : undefined;
  const hasDeskRow = !only && data.settings.frontDesk;

  // Boxes are as wide as the window lets them be, so the whole organisation
  // is in view for as long as it can be.
  const cols = Math.max(1, teams.length);
  const extra = only ? 0 : COL_GAP + ADD_W;
  const fit = Math.floor((avail - PAD * 2 - extra - (cols - 1) * COL_GAP) / cols) - INDENT;
  const NODE_W = Math.max(NODE_MIN, Math.min(NODE_MAX, fit));
  const colW = NODE_W + INDENT;
  const row = teams.length ? teams.length * colW + (teams.length - 1) * COL_GAP + extra : NODE_W;
  const width = Math.max(row, NODE_W) + PAD * 2;
  const centre = width / 2;

  let y = PAD;
  let parentBottom: { x: number; y: number } | null = null;

  if (!only) {
    boxes.push({ key: "you", kind: "you", x: centre - YOU_W / 2, y, w: YOU_W, h: YOU_H });
    parentBottom = { x: centre, y: y + YOU_H };
    y += YOU_H + LEVEL_GAP;
    if (hasDeskRow) {
      const box: Box = { key: "desk", kind: "agent", agent: desk, x: centre - NODE_W / 2, y, w: NODE_W, h: NODE_H, sub: "Routes what you say" };
      boxes.push(box);
      wires.push({ key: "you-desk", d: drop(parentBottom.x, parentBottom.y, centre, y), live: desk?.status === "working" });
      parentBottom = { x: centre, y: y + NODE_H };
      y += NODE_H + LEVEL_GAP;
    }
  }

  const left = (width - row) / 2;
  let height = y + NODE_H;

  teams.forEach((team, i) => {
    const x = left + i * (colW + COL_GAP);
    const lead = leadOf(data, team.id);
    const leadBox: Box = { key: `lead-${team.id}`, kind: "agent", agent: lead, x, y, w: NODE_W, h: NODE_H, sub: team.name };
    boxes.push(leadBox);
    if (parentBottom) {
      wires.push({ key: `to-${team.id}`, d: drop(parentBottom.x, parentBottom.y, x + NODE_W / 2, y), live: lead?.status === "working" });
    }

    const workers = [...data.agents.values()]
      .filter((a) => a.teamId === team.id && a.role !== "lead" && (showFinished || a.status !== "ended"))
      .sort((a, b) => Number(isLive(b)) - Number(isLive(a)) || a.createdAt - b.createdAt);
    let wy = y + NODE_H + STACK_GAP + 6;
    for (const w of workers) {
      boxes.push({ key: w.id, kind: "agent", agent: w, x: x + INDENT, y: wy, w: NODE_W, h: NODE_H });
      wires.push({ key: `w-${w.id}`, d: branch(x + 10, y + NODE_H, x + INDENT, wy + NODE_H / 2), live: w.status === "working" });
      wy += NODE_H + STACK_GAP;
    }
    height = Math.max(height, wy);
  });

  if (!only) {
    const x = teams.length ? left + teams.length * (colW + COL_GAP) - INDENT : centre - ADD_W / 2;
    boxes.push({ key: "add", kind: "add", x, y: y + (NODE_H - ADD_W) / 2, w: ADD_W, h: ADD_W });
  }

  return { boxes, wires, width, height: height + PAD };
}

export function Org({ teamId }: { teamId?: Id }) {
  const data = useData();
  const { openAgent, go, side } = useNav();
  const [showFinished, setShowFinished] = useState(false);
  const scroller = useRef<HTMLDivElement>(null);
  const [avail, setAvail] = useState(1000);
  useEffect(() => {
    const el = scroller.current;
    if (!el) return;
    const observer = new ResizeObserver(() => setAvail(el.clientWidth));
    observer.observe(el);
    setAvail(el.clientWidth);
    return () => observer.disconnect();
  }, []);
  const { boxes, wires, width, height } = useMemo(() => layout(data, teamId, showFinished, avail), [data, teamId, showFinished, avail]);
  const current = side?.kind === "agent" ? side.agentId : null;
  const finished = useMemo(
    () => [...data.agents.values()].filter((a) => a.status === "ended" && (!teamId || a.teamId === teamId)).length,
    [data.agents, teamId],
  );

  return (
    <>
      <div className="org-scroll" ref={scroller}>
        <div className="org" style={{ width, height }}>
          <svg className="wires" width={width} height={height} aria-hidden="true">
            {wires.map((w) => (
              <path key={w.key} d={w.d} />
            ))}
            {wires
              .filter((w) => w.live)
              .map((w) => (
                <path key={`live-${w.key}`} d={w.d} className="live" />
              ))}
          </svg>
          {boxes.map((b) => {
            const style = { left: b.x, top: b.y, width: b.w, height: b.h };
            if (b.kind === "you") {
              return (
                <div key={b.key} className="node you" style={style}>
                  {data.settings.userName.trim() || "You"}
                </div>
              );
            }
            if (b.kind === "add") {
              return (
                <button key={b.key} className="node-add" style={style} onClick={() => go({ page: "new-team" })} aria-label="New team" title="New team">
                  <PlusIcon size={15} />
                </button>
              );
            }
            const a = b.agent;
            if (!a) {
              // A lead that has never been started: the team exists, nobody has spoken to it.
              return (
                <div key={b.key} className="node resting" style={style}>
                  <div className="node-top">
                    <span className="node-name">{b.key === "desk" ? "Front desk" : `${b.sub} lead`}</span>
                  </div>
                  <div className="node-line">
                    <span className="dot asleep" />
                    <span>Not started</span>
                  </div>
                </div>
              );
            }
            const task = a.taskId ? data.tasks.get(a.taskId) : undefined;
            const resting = a.status === "asleep" || a.status === "ended";
            const role = a.role === "lead" || a.role === "chief" ? "" : `${roleLabel(a.role).toLowerCase()}${task ? ` · ${task.key}` : ""}`;
            return (
              <button
                key={b.key}
                className={cx("node", resting && "resting", a.status === "blocked" && "waiting", a.status === "failed" && "stopped")}
                style={style}
                aria-current={current === a.id ? "true" : undefined}
                onClick={() => openAgent(a.id)}
                title={task ? `${task.key} ${task.title}` : undefined}
              >
                <div className="node-top">
                  <span className="node-name">{a.name}</span>
                  {role ? <span className="node-role">{role}</span> : null}
                </div>
                <div className="node-line">
                  <span className={`dot ${a.status}`} />
                  <span>
                    {agentLine(a)}
                    {a.subagents > 0 && a.status === "working" ? ` · +${a.subagents} helping` : ""}
                  </span>
                </div>
              </button>
            );
          })}
        </div>
      </div>
      <div className="org-legend">
        <span>
          <i className="dot working" /> Working
        </span>
        <span>
          <i className="dot idle" /> Idle
        </span>
        <span>
          <i className="dot asleep" /> Asleep
        </span>
        <span>
          <i className="dot blocked" /> Needs you
        </span>
        <span>
          <i className="dot failed" /> Stopped
        </span>
        {finished ? (
          <label>
            <input type="checkbox" checked={showFinished} onChange={(e) => setShowFinished(e.target.checked)} />
            Show finished ({finished})
          </label>
        ) : null}
      </div>
    </>
  );
}
