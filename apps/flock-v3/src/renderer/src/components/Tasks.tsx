import { useMemo, useState } from "react";
import type { Agent, Id, Task, Team } from "../../../shared/types";
import { isLive } from "../../../shared/types";
import { useNav } from "../App";
import { tasksOf, useData, type Data } from "../store";
import { ago, cx } from "../util";

// A team's work as one list, grouped by where it stands. Each row carries its
// track: the steps between "started" and "done" for this team, and how far the
// task has got through them.

export function Tasks({ teamId }: { teamId: Id }) {
  const data = useData();
  const { side } = useNav();
  const team = data.teams.get(teamId);
  const tasks = useMemo(() => tasksOf(data, teamId), [data, teamId]);
  const [allClosed, setAllClosed] = useState(false);
  if (!team) return null;

  const moving = tasks.filter((t) => t.status === "doing" || t.status === "review");
  const next = tasks.filter((t) => t.status === "todo");
  const backlog = tasks.filter((t) => t.status === "backlog");
  const closed = tasks.filter((t) => t.status === "done" || t.status === "dropped").sort((a, b) => (b.closedAt ?? 0) - (a.closedAt ?? 0));
  const current = side?.kind === "task" ? side.taskId : null;

  if (!tasks.length) {
    return (
      <div className="body">
        <div className="empty">
          <h2>No tasks yet.</h2>
          <p>The {team.name} lead creates tasks from what you tell it in the chat.</p>
        </div>
      </div>
    );
  }

  const groupOf = (title: string, list: Task[], more?: React.ReactNode): React.ReactNode =>
    list.length ? (
      <section className="work-group" aria-label={title}>
        <h3>
          {title} <span>{list.length}</span>
          {more}
        </h3>
        {list.map((t) => (
          <TaskRow key={t.id} task={t} team={team} data={data} current={current === t.id} />
        ))}
      </section>
    ) : null;

  return (
    <div className="body">
      <div className="work">
        {groupOf("In progress", moving)}
        {groupOf("To do", next)}
        {groupOf("Later", backlog)}
        {groupOf(
          "Done",
          allClosed ? closed : closed.slice(0, 8),
          closed.length > 8 ? <button onClick={() => setAllClosed((v) => !v)}>{allClosed ? "Show fewer" : `Show all ${closed.length}`}</button> : null,
        )}
      </div>
    </div>
  );
}

function TaskRow({ task, team, data, current }: { task: Task; team: Team; data: Data; current: boolean }) {
  const { openTask } = useNav();
  const agents = [...data.agents.values()].filter((a) => a.taskId === task.id && a.status !== "ended");
  const waiting = [...data.questions.values()].some((q) => q.taskId === task.id && q.state === "open");
  const closed = task.status === "done" || task.status === "dropped";

  return (
    <button
      className={cx("task-row", closed && "closed", task.status === "dropped" && "dropped")}
      aria-current={current ? "true" : undefined}
      onClick={() => openTask(task.id)}
    >
      <span className="task-key">{task.key}</span>
      <span className="task-title">{task.title}</span>
      <Who task={task} agents={agents} waiting={waiting} />
      <Track task={task} team={team} />
      <span className="task-age">{ago(closed ? (task.closedAt ?? task.updatedAt) : task.updatedAt)}</span>
    </button>
  );
}

function Who({ task, agents, waiting }: { task: Task; agents: Agent[]; waiting: boolean }) {
  if (waiting) {
    return (
      <span className="task-who waiting">
        <span className="dot blocked" />
        <span>Needs you</span>
      </span>
    );
  }
  if (task.status === "done") return <span className="task-who" />;
  if (task.status === "dropped") {
    return (
      <span className="task-who">
        <span>Dropped</span>
      </span>
    );
  }
  const active = agents.find((a) => a.status === "working") ?? agents.find((a) => isLive(a)) ?? agents[0];
  if (!active) return <span className="task-who" />;
  const others = agents.length - 1;
  return (
    <span className="task-who" title={agents.map((a) => `${a.name} (${a.role})`).join(", ")}>
      <span className={`dot ${active.status}`} />
      <span>
        {active.name}
        {active.role !== "engineer" ? ` · ${active.role}` : ""}
        {others > 0 ? ` +${others}` : ""}
      </span>
    </span>
  );
}

type Step = "done" | "now" | "wait" | "fail" | "";

/** The steps a task of this team goes through, and the state of each. */
export function trackOf(task: Task, team: Team): { label: string; state: Step }[] {
  const gated = task.kind === "code";
  const steps: { label: string; state: Step }[] = [];
  const started = task.status !== "backlog" && task.status !== "todo";
  const done = task.status === "done";

  const built = done || task.status === "review" || task.review === "passed" || task.review === "failed";
  steps.push({ label: gated ? "Build" : "Work", state: built ? "done" : started ? "now" : "" });

  if (gated && (team.gates.review || task.review !== "none")) {
    steps.push({
      label: "Review",
      state: task.review === "passed" ? "done" : task.review === "failed" ? "fail" : task.review === "pending" ? "now" : done ? "done" : "",
    });
  }
  if (gated && (team.gates.approval || task.approval !== "none")) {
    steps.push({
      label: "Your approval",
      state: task.approval === "passed" ? "done" : task.approval === "failed" ? "fail" : task.approval === "pending" ? "wait" : done ? "done" : "",
    });
  }
  return steps;
}

const STEP_WORD: Record<Step, string> = { done: "done", now: "in progress", wait: "waiting for you", fail: "needs changes", "": "not started" };

function Track({ task, team }: { task: Task; team: Team }) {
  if (task.status === "dropped" || task.status === "backlog") return <span className="track" />;
  const steps = trackOf(task, team);
  const label = steps.map((s) => `${s.label} ${STEP_WORD[s.state]}`).join(", ");
  return (
    <span className={cx("track", task.status === "done" && "all")} role="img" aria-label={label} title={label}>
      {steps.map((s) => (
        <i key={s.label} className={s.state || undefined} />
      ))}
    </span>
  );
}
