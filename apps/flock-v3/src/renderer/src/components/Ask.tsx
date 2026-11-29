import { useState } from "react";
import type { Question } from "../../../shared/types";
import { api } from "../bridge";
import { useNav } from "../App";
import { useData } from "../store";
import { clock } from "../util";

// One thing waiting on you. The same card wherever it appears: in the channel
// where it was asked, and in the list of everything that waits.

const KIND_LABEL: Record<Question["kind"], string> = {
  question: "asks",
  approval: "wants your approval",
  permission: "asks permission",
  attention: "",
  resume: "",
};

export function Ask({ q }: { q: Question }) {
  const data = useData();
  const { openAgent, openTask } = useNav();
  const [text, setText] = useState("");
  const [sending, setSending] = useState(false);
  const agent = data.agents.get(q.agentId);
  const task = q.taskId ? data.tasks.get(q.taskId) : undefined;

  const send = (answer: string): void => {
    if (!answer.trim() || sending) return;
    setSending(true);
    void api.answer(q.id, answer).finally(() => setSending(false));
  };

  if (q.state !== "open") {
    return (
      <div className="ask settled">
        {q.kind === "attention" ? (
          <>{q.text}</>
        ) : (
          <>
            {q.text}{" "}
            {q.state === "answered" ? (
              <>
                You: <b>{q.answer}</b>
              </>
            ) : (
              <>No longer needed.</>
            )}
          </>
        )}
      </div>
    );
  }

  const who = agent?.name ?? "An agent";

  return (
    <div className="ask" role="group" aria-label="Needs you">
      <div className="ask-who">
        {q.kind === "attention" ? (
          <span>{who} needs you</span>
        ) : q.kind === "resume" ? (
          <span>Work was stopped</span>
        ) : (
          <span>
            {who} {KIND_LABEL[q.kind]}
          </span>
        )}
        <time>{clock(q.at)}</time>
      </div>
      <div className="ask-text">{q.text}</div>
      {q.detail ? <div className={q.kind === "permission" ? "ask-detail code" : "ask-detail"}>{q.detail}</div> : null}

      {q.kind === "attention" ? (
        <div className="ask-actions">
          <button className="btn primary small" onClick={() => openAgent(q.agentId)}>
            Open terminal
          </button>
          <button className="btn quiet small" onClick={() => send("Dismissed")}>
            Dismiss
          </button>
        </div>
      ) : (
        <>
          <div className="ask-actions">
            {q.options.map((o, i) => (
              <button key={o} className={i === 0 ? "btn primary small" : "btn outline small"} disabled={sending} onClick={() => send(o)}>
                {o}
              </button>
            ))}
            {task ? (
              <button className="btn quiet small" onClick={() => openTask(task.id)}>
                View {task.key}
              </button>
            ) : null}
            {q.kind === "permission" ? (
              <button className="btn quiet small" onClick={() => openAgent(q.agentId)}>
                Open terminal
              </button>
            ) : null}
          </div>
          {q.kind !== "permission" && q.kind !== "resume" ? (
            <form
              className="ask-reply"
              onSubmit={(e) => {
                e.preventDefault();
                send(text);
              }}
            >
              <input
                className="field"
                value={text}
                onChange={(e) => setText(e.target.value)}
                placeholder={q.kind === "approval" ? "Or say what to change" : q.options.length ? "Or type your answer" : "Your answer"}
                aria-label="Your answer"
              />
              <button className="btn outline" type="submit" disabled={!text.trim() || sending}>
                Send
              </button>
            </form>
          ) : null}
        </>
      )}
    </div>
  );
}
