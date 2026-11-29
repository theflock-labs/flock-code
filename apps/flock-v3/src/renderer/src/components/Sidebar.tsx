import { useMemo } from "react";
import { api } from "../bridge";
import { useNav } from "../App";
import { useSeen } from "../seen";
import { newsOf, openQuestions, pulseLine, pulseOf, teamsOf, useData } from "../store";
import { cx } from "../util";
import GooseMark from "./GooseMark";
import { HomeIcon, OrgIcon, PlusIcon, SettingsIcon } from "./icons";
import Wordmark from "./Wordmark";

// The one list: where you talk, what waits on you, the shape of the
// organisation, and your teams with their state in a few words each.

export function Sidebar() {
  const data = useData();
  const { view, go, info, update } = useNav();
  const teams = useMemo(() => teamsOf(data), [data]);
  const waiting = useMemo(() => openQuestions(data).length, [data]);
  const anyWorking = useMemo(() => [...data.agents.values()].some((a) => a.status === "working"), [data.agents]);
  const seen = useSeen();

  const claudeMissing = info && "error" in info.claude ? info.claude.error : null;

  return (
    <nav className="panel" aria-label="flock">
      <div className="side-head drag">
        <GooseMark width={30} flap={anyWorking} flapMs={320} />
        <Wordmark size={21} />
      </div>

      <div className="side-scroll">
        <button className="nav-row" aria-current={view.page === "home" ? "page" : undefined} onClick={() => go({ page: "home" })}>
          <HomeIcon />
          <span className="grow">Home</span>
          {waiting ? (
            <span className="count" title={`${waiting} need you`}>
              {waiting}
            </span>
          ) : null}
        </button>
        <button className="nav-row" aria-current={view.page === "org" ? "page" : undefined} onClick={() => go({ page: "org" })}>
          <OrgIcon />
          <span className="grow">Org chart</span>
        </button>

        <div className="side-label">
          <span>Teams</span>
          <button className="icon-btn" aria-label="New team" title="New team" onClick={() => go({ page: "new-team" })}>
            <PlusIcon size={15} />
          </button>
        </div>
        {teams.map((t) => {
          const p = pulseOf(data, t.id);
          const unread = newsOf(data, t.id, seen[t.id] ?? Number.POSITIVE_INFINITY).length;
          const here = (view.page === "team" || view.page === "team-settings") && view.teamId === t.id;
          return (
            <button key={t.id} className="team-row" aria-current={here ? "page" : undefined} onClick={() => go({ page: "team", teamId: t.id, tab: "talk" })}>
              <span className="team-name">{t.name}</span>
              <span className={cx("team-pulse", p.waiting > 0 && "waiting", !p.waiting && p.failed > 0 && "failed")}>{pulseLine(p, unread)}</span>
              <span className="team-mark">
                {p.waiting ? <span className="dot blocked" /> : p.failed ? <span className="dot failed" /> : p.working ? <span className="dot working" /> : null}
              </span>
            </button>
          );
        })}
        {!teams.length && data.ready ? (
          <p style={{ padding: "4px 9px", fontSize: "var(--t-sm)", color: "var(--ink-3)" }}>No teams yet.</p>
        ) : null}
      </div>

      <div className="side-foot">
        {claudeMissing ? (
          <div className="side-note warn" role="alert">
            {claudeMissing}
            <div>
              <button className="btn small outline" onClick={() => go({ page: "settings" })}>
                Open settings
              </button>
            </div>
          </div>
        ) : null}
        {update.state === "ready" ? (
          <div className="side-note">
            Update {update.version} is ready.
            <div>
              <button className="btn small primary" onClick={() => void api.installUpdate()}>
                Restart to update
              </button>
            </div>
          </div>
        ) : null}
        <button className="nav-row" aria-current={view.page === "settings" ? "page" : undefined} onClick={() => go({ page: "settings" })}>
          <SettingsIcon />
          <span className="grow">Settings</span>
        </button>
      </div>
    </nav>
  );
}
