import { useEffect, useMemo } from "react";
import type { Agent, Id } from "../../../shared/types";
import { api } from "../bridge";
import { useNav } from "../App";
import { markSeen } from "../seen";
import { leadOf, openQuestions, tasksOf, useData } from "../store";
import { agentLine, type TeamTab } from "../util";
import { Conversation } from "./Conversation";
import { MoreIcon, RenewIcon, SettingsIcon, TerminalIcon } from "./icons";
import { MenuButton } from "./Menu";
import { Org } from "./Org";
import { Tasks } from "./Tasks";

// A team: the channel with its lead, and two other ways to look at the same
// ledger (the work, and who is doing it).

export function TeamView({ teamId, tab }: { teamId: Id; tab: TeamTab }) {
  const data = useData();
  const { go, openAgent } = useNav();
  const team = data.teams.get(teamId);
  const lead = leadOf(data, teamId);
  const open = useMemo(() => tasksOf(data, teamId).filter((t) => t.status === "todo" || t.status === "doing" || t.status === "review").length, [data, teamId]);
  const waiting = useMemo(() => openQuestions(data, teamId).length, [data, teamId]);
  const workers = useMemo(
    () => [...data.agents.values()].filter((a) => a.teamId === teamId && a.role !== "lead" && a.status !== "ended" && a.status !== "asleep").length,
    [data.agents, teamId],
  );
  // Having a team's chat open is what reading it means: now, and for as long
  // as it stays open while more arrives.
  const latest = useMemo(() => {
    let at = 0;
    for (const m of data.messages.values()) if (m.teamId === teamId && m.at > at) at = m.at;
    return at;
  }, [data.messages, teamId]);
  useEffect(() => {
    if (tab === "talk") markSeen(teamId, Math.max(latest, Date.now()));
  }, [tab, teamId, latest]);

  if (!team) return <div className="panel" />;

  const set = (t: TeamTab): void => go({ page: "team", teamId, tab: t });

  return (
    <div className="panel">
      <header className="head drag">
        <h1 className="head-title">{team.name}</h1>
        <div className="tabs" role="tablist" aria-label={`${team.name} views`}>
          <button className="tab" role="tab" aria-selected={tab === "talk"} onClick={() => set("talk")}>
            Chat
            {waiting ? <span className="count">{waiting}</span> : null}
          </button>
          <button className="tab" role="tab" aria-selected={tab === "tasks"} onClick={() => set("tasks")}>
            Tasks
            {open ? <span className="n">{open}</span> : null}
          </button>
          <button className="tab" role="tab" aria-selected={tab === "org"} onClick={() => set("org")}>
            Agents
            {workers ? <span className="n">{workers}</span> : null}
          </button>
        </div>
        <div className="head-spacer" />
        {lead ? <LeadChip agent={lead} /> : null}
        <MenuButton
          label="Team options"
          items={[
            ...(lead ? [{ label: "Open the lead's terminal", icon: <TerminalIcon />, onSelect: () => openAgent(lead.id) }] : []),
            ...(lead ? [{ label: "Restart the lead with a clean memory", icon: <RenewIcon />, onSelect: () => void api.rotate(lead.id) }] : []),
            "separator" as const,
            { label: "Team settings", icon: <SettingsIcon />, onSelect: () => go({ page: "team-settings", teamId }) },
          ]}
        >
          <MoreIcon />
        </MenuButton>
      </header>
      {tab === "talk" ? <Conversation teamId={teamId} /> : tab === "tasks" ? <Tasks teamId={teamId} /> : <Org teamId={teamId} />}
    </div>
  );
}

/** The lead's state, at the end of the header. Click it for the session. */
export function LeadChip({ agent }: { agent: Agent }) {
  const { openAgent } = useNav();
  const line = agent.status === "asleep" || agent.status === "ended" ? "Lead is asleep" : agent.status === "idle" ? "Lead is idle" : agentLine(agent);
  return (
    <button className="lead-chip" onClick={() => openAgent(agent.id)} title={`Open ${agent.name}'s terminal`}>
      <span className={`dot ${agent.status}`} />
      <span className="t">{line}</span>
    </button>
  );
}
