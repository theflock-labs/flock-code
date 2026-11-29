import { useEffect, useMemo, useState } from "react";
import type { Id, Message, Note, Question } from "../../../shared/types";
import { useNav } from "../App";
import { firstSight, markAllSeen, useSeen } from "../seen";
import { channelOf, leadOf, newsOf, openQuestions, teamsOf, useData } from "../store";
import { clock, cx } from "../util";
import { Ask } from "./Ask";
import { Composer, Fate } from "./Conversation";
import { ChevronIcon, CloseIcon, GatePassIcon } from "./icons";
import { MenuButton } from "./Menu";

// Home: where you start. Three things, in the order you need them.
//
//   1. One box to say what you want, without first deciding who it is for.
//   2. What is waiting on you, from every team.
//   3. What happened since you last looked.
//
// Teams are still there, one click down in the sidebar, for when you want to
// talk to one lead or see its work. You should not have to go there to say
// something or to find out that something needs you.

/** How many of your own recent messages are shown before "Show more". */
const RECENT = 3;
/** How many news lines a team gets before the rest is one click away. */
const PER_TEAM = 4;

/** A lead's reply as one plain line: the formatting is for the chat. */
function plain(text: string): string {
  return text
    .replace(/```[\s\S]*?```/g, " ")
    .replace(/[*_`#>]+/g, "")
    .replace(/\[([^\]]+)\]\([^)]+\)/g, "$1")
    .replace(/\s+/g, " ")
    .trim();
}

export function Home() {
  const data = useData();
  const { go, openTask, openAgent } = useNav();
  const seen = useSeen();
  const teams = useMemo(() => teamsOf(data), [data]);
  const auto = data.settings.frontDesk;
  const [picked, setPicked] = useState<Id | null>(null);
  const [more, setMore] = useState(false);

  // Who the message is for: a team you picked, or nobody in particular.
  const pickedTeam = picked ? data.teams.get(picked) : undefined;
  const target = pickedTeam && !pickedTeam.archived ? pickedTeam : auto ? undefined : teams[0];

  useEffect(() => firstSight(teams.map((t) => t.id)), [teams]);

  const open = useMemo(() => openQuestions(data), [data]);
  const waiting = useMemo(() => {
    const by = new Map<Id | null, Question[]>();
    for (const q of open) by.set(q.teamId, [...(by.get(q.teamId) ?? []), q]);
    return [...by.entries()];
  }, [open]);

  // What you said lately, wherever it went, newest first.
  const said = useMemo(
    () =>
      [...data.notes.values()]
        .filter((n) => !n.fromNoteId && !n.requestedBy)
        .sort((a, b) => b.at - a.at)
        .slice(0, 12),
    [data.notes],
  );
  const desk = useMemo(() => channelOf(data, null), [data.messages]); // eslint-disable-line react-hooks/exhaustive-deps

  const news = useMemo(
    () =>
      teams
        .map((team) => ({ team, items: newsOf(data, team.id, seen[team.id] ?? Number.POSITIVE_INFINITY) }))
        .filter((x) => x.items.length > 0),
    [teams, data, seen],
  );

  if (data.ready && !teams.length) {
    return (
      <div className="panel">
        <header className="head drag">
          <h1 className="head-title">Home</h1>
        </header>
        <div className="body">
          <div className="empty">
            <h2>Create your first team.</h2>
            <p>A team is one lead agent and the repos it works on. You tell the lead what you want and it gets it done.</p>
            <button className="btn primary" onClick={() => go({ page: "new-team" })}>
              New team
            </button>
          </div>
        </div>
      </div>
    );
  }

  /** What the front desk answered to something you sent to "any team". */
  const answerTo = (note: Note): Message | undefined => {
    if (note.teamId !== null) return undefined;
    const next = desk.find((m) => m.kind === "note" && m.at > note.at);
    return desk.filter((m) => m.kind === "reply" && m.at > note.at && (!next || m.at < next.at)).at(-1);
  };

  const shown = more ? said : said.slice(0, RECENT);

  return (
    <div className="panel">
      <header className="head drag">
        <h1 className="head-title">Home</h1>
      </header>
      <div className="body">
        <div className="home">
          <h2 className="home-ask">What do you want done?</h2>
          <Composer
            teamId={target?.id ?? null}
            team={target}
            draftKey="home"
            placeholder={target ? `Message the ${target.name} lead` : "Write anything. flock picks the team."}
            onSent={() => {
              setMore(false);
              // The next thing you write is for "any team" again: a team picked
              // for one message must not quietly receive the ones after it.
              if (auto) setPicked(null);
            }}
            tools={
              <MenuButton
                label="Choose who this is for"
                className="btn quiet small"
                align="left"
                textual
                items={[
                  ...(auto ? [{ label: "Any team (flock picks)", onSelect: () => setPicked(null) }] : []),
                  ...(auto && teams.length ? ["separator" as const] : []),
                  ...teams.map((t) => ({ label: t.name, onSelect: () => setPicked(t.id) })),
                ]}
              >
                To: {target ? target.name : "Any team"}
                <ChevronIcon size={12} />
              </MenuButton>
            }
          />

          {shown.length ? (
            <div className="said-list" aria-label="Your recent messages">
              {shown.map((n) => {
                const team = n.teamId ? data.teams.get(n.teamId) : undefined;
                const reply = answerTo(n);
                return (
                  <div key={n.id} className="said">
                    <time>{clock(n.at)}</time>
                    <button className="said-text" onClick={() => team && go({ page: "team", teamId: team.id, tab: "talk" })} disabled={!team}>
                      {n.text}
                    </button>
                    <div className="said-meta">
                      {team ? <span>To {team.name}</span> : null}
                      <Fate note={n} data={data} lead={leadOf(data, n.teamId)} bare />
                    </div>
                    {reply ? <div className="said-reply">{plain(reply.text)}</div> : null}
                  </div>
                );
              })}
              {said.length > RECENT ? (
                <button className="link said-more" onClick={() => setMore((v) => !v)}>
                  {more ? "Show fewer" : "Show more of what you said"}
                </button>
              ) : null}
            </div>
          ) : null}

          <section className="home-section" aria-label="Needs you">
            <h2>
              Needs you {open.length ? <span className="count">{open.length}</span> : null}
            </h2>
            {open.length ? (
              waiting.map(([teamId, list]) => {
                const team = teamId ? data.teams.get(teamId) : undefined;
                return (
                  <div key={teamId ?? "desk"} className="home-group">
                    <h3>
                      {team ? (
                        <button className="link" onClick={() => go({ page: "team", teamId: team.id, tab: "talk" })}>
                          {team.name}
                        </button>
                      ) : (
                        "Front desk"
                      )}
                    </h3>
                    {list.map((q) => (
                      <Ask key={q.id} q={q} />
                    ))}
                  </div>
                );
              })
            ) : (
              <p className="home-none">Nothing needs you right now.</p>
            )}
          </section>

          <section className="home-section" aria-label="What's new">
            <h2>
              What's new
              {news.length ? (
                <button className="link" onClick={() => markAllSeen(teams.map((t) => t.id))}>
                  Mark all as read
                </button>
              ) : null}
            </h2>
            {news.length ? (
              news.map(({ team, items }) => (
                <div key={team.id} className="home-group">
                  <h3>
                    <button className="link" onClick={() => go({ page: "team", teamId: team.id, tab: "talk" })}>
                      {team.name}
                    </button>
                  </h3>
                  {items.slice(0, PER_TEAM).map((m) => (
                    <button
                      key={m.id}
                      className={cx("news", m.tone)}
                      onClick={() => (m.kind === "event" && m.taskId ? openTask(m.taskId) : m.kind === "event" && m.agentId ? openAgent(m.agentId) : go({ page: "team", teamId: team.id, tab: "talk" }))}
                    >
                      <span className="g">{m.tone === "good" ? <GatePassIcon size={14} /> : m.tone === "bad" ? <CloseIcon size={13} /> : <i />}</span>
                      <span className="tx">
                        {m.kind === "reply" ? <b>{m.from ?? "Lead"}: </b> : null}
                        {m.kind === "reply" ? plain(m.text) : m.text}
                      </span>
                      <time>{clock(m.at)}</time>
                    </button>
                  ))}
                  {items.length > PER_TEAM ? (
                    <button className="link news-more" onClick={() => go({ page: "team", teamId: team.id, tab: "talk" })}>
                      {items.length - PER_TEAM} more in the {team.name} chat
                    </button>
                  ) : null}
                </div>
              ))
            ) : (
              <p className="home-none">Nothing new since you last looked.</p>
            )}
          </section>
        </div>
      </div>
    </div>
  );
}
