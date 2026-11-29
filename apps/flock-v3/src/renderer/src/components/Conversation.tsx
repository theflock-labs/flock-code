import { memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import type { Agent, Id, Message, Note, Team } from "../../../shared/types";
import { api } from "../bridge";
import { useNav } from "../App";
import { channelOf, leadOf, useData, type Data } from "../store";
import { clock, cx, dayLabel, sameDay } from "../util";
import { Ask } from "./Ask";
import { ArrowIcon, CheckIcon, ClipIcon, CloseIcon, GatePassIcon, ImageIcon, NudgeIcon, SendIcon } from "./icons";
import { Markdown } from "./Markdown";

// A channel: everything you said to a lead, what became of each thing, what
// the lead said back, and what happened in between, in the order it happened.

/** Messages drawn at first; older ones are one click away. */
const PAGE = 150;

export function Conversation({ teamId }: { teamId: Id | null }) {
  const data = useData();
  const messages = useMemo(() => channelOf(data, teamId), [data.messages, teamId]); // eslint-disable-line react-hooks/exhaustive-deps
  const [shown, setShown] = useState(PAGE);
  const scroller = useRef<HTMLDivElement>(null);
  const pinned = useRef(true);
  const team = teamId ? data.teams.get(teamId) : undefined;
  const lead = leadOf(data, teamId);

  useEffect(() => setShown(PAGE), [teamId]);

  // Stay at the newest message unless you scrolled up to read.
  useLayoutEffect(() => {
    const el = scroller.current;
    if (el && pinned.current) el.scrollTop = el.scrollHeight;
  });
  useLayoutEffect(() => {
    pinned.current = true;
    const el = scroller.current;
    if (el) el.scrollTop = el.scrollHeight;
  }, [teamId]);

  // Content that settles after the first paint (a long reply wrapping, the
  // composer growing) must not leave the newest message under the fold.
  const column = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const el = scroller.current;
    if (!el) return;
    const pin = (): void => {
      if (pinned.current) el.scrollTop = el.scrollHeight;
    };
    const observer = new ResizeObserver(pin);
    observer.observe(el);
    if (column.current) observer.observe(column.current);
    return () => observer.disconnect();
  }, [teamId, messages.length === 0]); // eslint-disable-line react-hooks/exhaustive-deps

  // Only you scrolling up lets go of the newest message. A scroll event also
  // follows flock's own jump to the bottom, and if more text has arrived by
  // then the distance alone would look like "scrolled up" and strand the view.
  const lastTop = useRef(0);
  const onScroll = (): void => {
    const el = scroller.current;
    if (!el) return;
    if (el.scrollHeight - el.scrollTop - el.clientHeight < 60) pinned.current = true;
    else if (el.scrollTop < lastTop.current - 2) pinned.current = false;
    lastTop.current = el.scrollTop;
  };

  const visible = messages.length > shown ? messages.slice(messages.length - shown) : messages;
  const items = useMemo(() => group(visible), [visible]);

  return (
    <div className="talk">
      <div className="talk-scroll" ref={scroller} onScroll={onScroll}>
        {messages.length === 0 ? (
          <Empty team={team} />
        ) : (
          <div className="talk-col" ref={column} role="log" aria-label={team ? `${team.name} channel` : "Front desk"}>
            {messages.length > shown ? (
              <div className="events" style={{ justifyItems: "center", marginBottom: 12 }}>
                <button className="btn quiet small" onClick={() => setShown((n) => n + PAGE * 2)}>
                  Show older messages
                </button>
              </div>
            ) : null}
            {items.map((it) => {
              if (it.kind === "day") return <div key={`d${it.at}`} className="day">{dayLabel(it.at)}</div>;
              if (it.kind === "events") return <Events key={it.list[0]!.id} list={it.list} />;
              const m = it.message;
              if (m.kind === "note") return <NoteLine key={m.id} m={m} data={data} lead={lead} />;
              if (m.kind === "question") {
                const q = m.questionId ? data.questions.get(m.questionId) : undefined;
                return q ? <Ask key={m.id} q={q} /> : null;
              }
              return <Reply key={m.id} m={m} />;
            })}
          </div>
        )}
      </div>
      <Composer teamId={teamId} team={team} onSent={() => (pinned.current = true)} />
    </div>
  );
}

type Item = { kind: "day"; at: number } | { kind: "events"; list: Message[] } | { kind: "one"; message: Message };

function group(messages: Message[]): Item[] {
  const out: Item[] = [];
  let prev: Message | undefined;
  for (const m of messages) {
    if (!prev || !sameDay(prev.at, m.at)) out.push({ kind: "day", at: m.at });
    const last = out[out.length - 1];
    if (m.kind === "event") {
      if (last?.kind === "events") last.list.push(m);
      else out.push({ kind: "events", list: [m] });
    } else out.push({ kind: "one", message: m });
    prev = m;
  }
  return out;
}

// ─── What you said ───────────────────────────────────────────────────────────

function NoteLine({ m, data, lead }: { m: Message; data: Data; lead: Agent | undefined }) {
  const note = m.noteId ? data.notes.get(m.noteId) : undefined;
  // Not everything in a lead's inbox is from you: another team's lead can ask.
  const asker = note?.requestedBy ? data.agents.get(note.requestedBy) : undefined;
  return (
    <div className={cx("note", asker && "peer")}>
      {asker ? <div className="note-from">{asker.name} asks</div> : null}
      <div className="note-bubble">{m.text}</div>
      {note?.attachments.length ? (
        <div className="note-files">
          {note.attachments.map((p) => (
            <button key={p} className="file-chip" onClick={() => void api.openPath(p)} title={p}>
              <ImageIcon size={13} />
              {p.split("/").pop()}
            </button>
          ))}
        </div>
      ) : null}
      {note ? <Fate note={note} data={data} lead={lead} /> : null}
    </div>
  );
}

/** What became of a note. */
export function Fate({ note, data, lead, bare }: { note: Note; data: Data; lead: Agent | undefined; bare?: boolean }) {
  const { openTask, go } = useNav();
  // Sent to "any team": the one reading it is picking a team, not doing the work.
  const routing = note.teamId === null;
  const time = bare ? null : (
    <>
      <time>{clock(note.at)}</time>
      {note.fromNoteId ? <span>via the front desk</span> : null}
    </>
  );

  if (note.state === "captured") {
    const busy = lead && (lead.status === "working" || lead.status === "starting" || lead.status === "blocked");
    return (
      <div className="fate">
        {time}
        <span>{routing ? "Saved" : busy ? "Saved. The lead reads it next" : "Saved"}</span>
      </div>
    );
  }
  if (note.state === "delivered") {
    // Handed over and the lead went quiet without dealing with it.
    const dropped = lead && (lead.status === "idle" || lead.status === "asleep" || lead.status === "failed");
    if (dropped) {
      return (
        <div className="fate pending">
          {time}
          <span>{routing ? "Not sent to a team yet" : "No reply yet"}</span>
          <button className="link" onClick={() => lead && void api.nudge(lead.id)}>
            <NudgeIcon size={12} style={{ verticalAlign: "-2px", marginRight: 3 }} />
            {routing ? "Try again" : "Remind the lead"}
          </button>
        </div>
      );
    }
    return (
      <div className="fate">
        {time}
        <span>{routing ? "Picking a team" : "The lead has it"}</span>
      </div>
    );
  }

  const f = note.filed;
  if (!f) return <div className="fate">{time}</div>;
  if (f.how === "task") {
    const tasks = f.taskIds.map((id) => data.tasks.get(id)).filter((t) => !!t);
    return (
      <div className="fate">
        {time}
        {tasks.map((t) => (
          <button key={t.id} className="to link" onClick={() => openTask(t.id)} title={t.title}>
            <ArrowIcon size={12} />
            <span>
              {t.key} {t.title}
            </span>
          </button>
        ))}
      </div>
    );
  }
  if (f.how === "routed") {
    return (
      <div className="fate">
        {time}
        {f.teamIds.map((id) => {
          const t = data.teams.get(id);
          return t ? (
            <button key={id} className="to link" onClick={() => go({ page: "team", teamId: id, tab: "talk" })}>
              <ArrowIcon size={12} />
              <span>{t.name}</span>
            </button>
          ) : null;
        })}
      </div>
    );
  }
  if (f.how === "answered") {
    return (
      <div className="fate">
        {time}
        <span className="to">
          <CheckIcon size={12} />
          <span>Answered</span>
        </span>
      </div>
    );
  }
  return (
    <div className="fate" title={f.why}>
      {time}
      <span className="to">
        <span>Skipped: {f.why}</span>
      </span>
    </div>
  );
}

// ─── What the lead said ──────────────────────────────────────────────────────

const Reply = memo(function Reply({ m }: { m: Message }) {
  return (
    <div className={cx("reply", m.quiet && "quiet")}>
      <div className="reply-from">
        {m.from ?? "Lead"}
        <time>{clock(m.at)}</time>
      </div>
      <Markdown text={m.text} />
    </div>
  );
});

// ─── What happened ───────────────────────────────────────────────────────────

function Events({ list }: { list: Message[] }) {
  const { openTask, openAgent } = useNav();
  return (
    <div className="events">
      {list.map((m) => {
        const glyph = m.tone === "good" ? <GatePassIcon size={13} /> : m.tone === "bad" ? <CloseIcon size={12} /> : <i />;
        const body = (
          <>
            <span className="g">{glyph}</span>
            <span className="tx">{m.text}</span>
            <time>{clock(m.at)}</time>
          </>
        );
        const cls = cx("event", m.tone);
        if (m.taskId) {
          return (
            <button key={m.id} className={cls} onClick={() => openTask(m.taskId!)}>
              {body}
            </button>
          );
        }
        if (m.agentId) {
          return (
            <button key={m.id} className={cls} onClick={() => openAgent(m.agentId!)}>
              {body}
            </button>
          );
        }
        return (
          <div key={m.id} className={cls}>
            {body}
          </div>
        );
      })}
    </div>
  );
}

// ─── Nothing yet ─────────────────────────────────────────────────────────────

function Empty({ team }: { team: Team | undefined }) {

  if (!team) return null;

  const checks = [team.gates.review ? "reviewed by another agent" : "", team.gates.approval ? "approved by you" : ""].filter(Boolean).join(" and ");
  return (
    <div className="empty">
      <h2>Tell the {team.name} lead what you want.</h2>
      <p>Write it any way you like. Several things at once is fine.</p>
      <ol>
        <li>
          <CheckIcon />
          <span>Everything you write is saved.</span>
        </li>
        <li>
          <ArrowIcon />
          <span>The lead turns it into tasks and puts agents on them.</span>
        </li>
        <li>
          <GatePassIcon />
          <span>{checks ? `Code is ${checks} before a task is done.` : "Nothing is checked before a task is done. You can turn on reviews in team settings."}</span>
        </li>
      </ol>
    </div>
  );
}

// ─── Saying something ────────────────────────────────────────────────────────

interface Staged {
  path: string;
  name: string;
  preview: string;
}

/** What you had typed in each channel, so moving between teams loses nothing. */
const drafts = new Map<string, string>();

export function Composer({
  teamId,
  team,
  onSent,
  placeholder,
  tools,
  draftKey,
}: {
  teamId: Id | null;
  team: Team | undefined;
  onSent: () => void;
  placeholder?: string;
  /** Extra controls in the bottom row: on Home, who the message is for. */
  tools?: React.ReactNode;
  /** What the unsent text is kept under. Defaults to the channel. */
  draftKey?: string;
}) {
  const key = draftKey ?? teamId ?? "desk";
  const [text, setText] = useState(() => drafts.get(key) ?? "");
  const [files, setFiles] = useState<Staged[]>([]);
  const [dropping, setDropping] = useState(false);
  const [error, setError] = useState("");
  const area = useRef<HTMLTextAreaElement>(null);
  const picker = useRef<HTMLInputElement>(null);

  useEffect(() => {
    setText(drafts.get(key) ?? "");
    setFiles([]);
    setError("");
    area.current?.focus();
  }, [key]);

  useEffect(() => {
    drafts.set(key, text);
    const el = area.current;
    if (!el) return;
    el.style.height = "auto";
    el.style.height = `${Math.min(el.scrollHeight, window.innerHeight * 0.4)}px`;
  }, [text, key]);

  const stage = useCallback(async (list: File[]) => {
    for (const f of list) {
      if (!f.type.startsWith("image/")) continue;
      try {
        const ext = f.type.split("/")[1]?.replace("jpeg", "jpg") ?? "png";
        const path = await api.stageImage(new Uint8Array(await f.arrayBuffer()), ext);
        setFiles((cur) => [...cur, { path, name: f.name && f.name !== "image.png" ? f.name : path.split("/").pop()!, preview: URL.createObjectURL(f) }]);
      } catch (e) {
        setError(e instanceof Error ? e.message : "Could not attach that image.");
      }
    }
  }, []);

  const send = (): void => {
    const body = text.trim();
    if (!body && !files.length) return;
    setError("");
    void api
      .say(teamId, body, files.map((f) => f.path))
      .then(() => {
        for (const f of files) URL.revokeObjectURL(f.preview);
      })
      .catch((e: unknown) => {
        // Put it back: what you typed is never thrown away by a failed send.
        setText(body);
        setError(e instanceof Error ? e.message : "Could not send. Try again.");
      });
    setText("");
    setFiles([]);
    drafts.delete(key);
    onSent();
  };

  return (
    <div className="composer-wrap">
      <div
        className={cx("composer", dropping && "dropping")}
        onDragOver={(e) => {
          if ([...e.dataTransfer.items].some((i) => i.kind === "file")) {
            e.preventDefault();
            setDropping(true);
          }
        }}
        onDragLeave={() => setDropping(false)}
        onDrop={(e) => {
          e.preventDefault();
          setDropping(false);
          void stage([...e.dataTransfer.files]);
        }}
      >
        {files.length ? (
          <div className="composer-files">
            {files.map((f) => (
              <span key={f.path} className="file-chip">
                <img src={f.preview} alt="" />
                {f.name}
                <button aria-label={`Remove ${f.name}`} onClick={() => setFiles((cur) => cur.filter((x) => x.path !== f.path))}>
                  <CloseIcon size={11} />
                </button>
              </span>
            ))}
          </div>
        ) : null}
        <textarea
          ref={area}
          rows={1}
          value={text}
          placeholder={placeholder ?? (team ? `Message the ${team.name} lead` : "Message any team")}
          aria-label={team ? `Message the ${team.name} lead` : "Message the front desk"}
          onChange={(e) => setText(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing) {
              e.preventDefault();
              send();
            }
          }}
          onPaste={(e) => {
            const images = [...e.clipboardData.files].filter((f) => f.type.startsWith("image/"));
            if (images.length) {
              e.preventDefault();
              void stage(images);
            }
          }}
        />
        <div className="composer-row">
          <button className="icon-btn" aria-label="Attach an image" title="Attach an image" onClick={() => picker.current?.click()}>
            <ClipIcon />
          </button>
          <input
            ref={picker}
            type="file"
            accept="image/*"
            multiple
            hidden
            onChange={(e) => {
              void stage([...(e.target.files ?? [])]);
              e.target.value = "";
            }}
          />
          {tools}
          <span className="composer-hint" role="status">
            {error}
          </span>
          <button className="send" aria-label="Send" disabled={!text.trim() && !files.length} onClick={send}>
            <SendIcon size={15} />
          </button>
        </div>
      </div>
    </div>
  );
}
