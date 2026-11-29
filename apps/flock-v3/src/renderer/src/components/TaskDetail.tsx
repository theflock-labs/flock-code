import { useMemo } from "react";
import type { Id, TaskStatus } from "../../../shared/types";
import { roleLabel } from "../../../shared/types";
import { api } from "../bridge";
import { useNav } from "../App";
import { useData } from "../store";
import { ago, agentLine, clock, dayLabel, shortPath, TASK_STATUS_LABEL } from "../util";
import { BranchIcon, CloseIcon, GateFailIcon, GateIcon, GatePassIcon, GateWaitIcon } from "./icons";
import { Markdown } from "./Markdown";
import { trackOf } from "./Tasks";

// One task, with everything that explains it: your own words it came from,
// what the lead made of them, who worked on it, and which gates it has passed.

const STATUSES: TaskStatus[] = ["backlog", "todo", "doing", "review", "done", "dropped"];

export function TaskDetail({ taskId }: { taskId: Id }) {
  const data = useData();
  const { closeSide, openAgent } = useNav();
  const task = data.tasks.get(taskId);
  const team = task ? data.teams.get(task.teamId) : undefined;
  const notes = useMemo(() => (task ? task.noteIds.map((id) => data.notes.get(id)).filter((n) => !!n) : []), [task, data.notes]);
  const agents = useMemo(() => [...data.agents.values()].filter((a) => a.taskId === taskId).sort((a, b) => a.createdAt - b.createdAt), [data.agents, taskId]);
  if (!task || !team) return null;

  const steps = trackOf(task, team);
  const gateText = (label: string): string | undefined => {
    if (label === "Review") {
      if (task.review === "pending") return "Another agent is reviewing it.";
      return task.reviewSummary;
    }
    if (label === "Your approval") {
      if (task.approval === "pending") return "Waiting for you.";
      if (task.approval === "passed") return "You approved it.";
      if (task.approval === "failed") return "You asked for changes.";
    }
    return undefined;
  };

  return (
    <aside className="panel side" aria-label={`Task ${task.key}`}>
      <div className="side-headbar drag">
        <div className="grow">
          <span className="task-key">{task.key}</span>
        </div>
        <button className="icon-btn" aria-label="Close" onClick={closeSide}>
          <CloseIcon />
        </button>
      </div>
      <div className="body">
        <div className="detail">
          <h2>{task.title}</h2>
          <div className="detail-meta">
            <select
              className="field"
              aria-label="Status"
              value={task.status}
              onChange={(e) => void api.setTaskStatus(task.id, e.target.value as TaskStatus)}
            >
              {STATUSES.map((s) => (
                <option key={s} value={s}>
                  {TASK_STATUS_LABEL[s]}
                </option>
              ))}
            </select>
            <span>{task.kind === "code" ? "Code" : task.kind === "research" ? "Research" : "Ops"}</span>
            <span>Updated {ago(task.updatedAt) === "now" ? "just now" : `${ago(task.updatedAt)} ago`}</span>
          </div>

          {task.status !== "backlog" && task.status !== "dropped" ? (
            <section>
              <h3>Progress</h3>
              <div className="gate-list">
                {steps.map((s) => {
                  const cls = s.state === "done" ? "passed" : s.state === "fail" ? "failed" : s.state === "now" || s.state === "wait" ? "pending" : "";
                  const text = gateText(s.label);
                  return (
                    <div key={s.label} className={`gate ${cls}`}>
                      {s.state === "done" ? <GatePassIcon /> : s.state === "fail" ? <GateFailIcon /> : s.state ? <GateWaitIcon /> : <GateIcon />}
                      <div>
                        <b>{s.label}</b>
                        {text ? <p>{text}</p> : null}
                      </div>
                    </div>
                  );
                })}
              </div>
            </section>
          ) : null}

          {task.result ? (
            <section>
              <h3>Result</h3>
              <Markdown text={task.result} />
              {task.pr ? (
                <p style={{ marginTop: 8 }}>
                  <a
                    href={task.pr}
                    onClick={(e) => {
                      e.preventDefault();
                      void api.openExternal(task.pr!);
                    }}
                  >
                    {task.pr}
                  </a>
                </p>
              ) : null}
            </section>
          ) : null}

          {notes.length ? (
            <section>
              <h3>What you said</h3>
              {notes.map((n) => (
                <div key={n.id}>
                  <div className="quote">{n.text}</div>
                  <span className="quote-meta">
                    {n.ref} · {dayLabel(n.at)}, {clock(n.at)}
                    {n.fromNoteId ? " · via the front desk" : ""}
                  </span>
                </div>
              ))}
            </section>
          ) : null}

          <section>
            <h3>Plan</h3>
            <Markdown text={task.brief || "No plan written."} />
          </section>

          {agents.length ? (
            <section>
              <h3>Agents</h3>
              <div className="rows">
                {agents.map((a) => (
                  <button key={a.id} className="row" onClick={() => openAgent(a.id)}>
                    <span className="l">
                      <span className={`dot ${a.status}`} />
                      <span>
                        {a.name} <span className="s">{roleLabel(a.role).toLowerCase()}</span>
                      </span>
                    </span>
                    <span className="r">{agentLine(a)}</span>
                  </button>
                ))}
              </div>
            </section>
          ) : null}

          {task.checkouts.length ? (
            <section>
              <h3>Branch</h3>
              <div className="rows">
                {task.checkouts.map((c) => {
                  const repo = team.repos.find((r) => r.id === c.repoId);
                  return (
                    <button key={c.path} className="row" onClick={() => void api.openPath(c.path)} title={`Open folder ${c.path}`}>
                      <span className="l">
                        <BranchIcon style={{ color: "var(--ink-3)", flex: "none" }} />
                        <span>
                          {repo?.name ?? "repository"} <span className="s mono">{c.branch || "no branch"}</span>
                        </span>
                      </span>
                      <span className="r">{c.worktree ? shortPath(c.path) : "in the repo folder"}</span>
                    </button>
                  );
                })}
              </div>
            </section>
          ) : null}

          <section>
            <h3>History</h3>
            <div className="history">
              {task.history.map((h, i) => (
                <div key={i}>
                  <time>{clock(h.at)}</time>
                  <span>
                    <b>{h.by === "you" ? "You" : h.by}</b> {h.text}
                  </span>
                </div>
              ))}
            </div>
          </section>
        </div>
      </div>
    </aside>
  );
}
