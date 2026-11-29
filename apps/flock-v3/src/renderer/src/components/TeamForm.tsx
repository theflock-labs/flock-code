import { useState } from "react";
import { EFFORTS, MODELS } from "../../../shared/types";
import type { Autonomy, Id, Isolation, ModelChoice, TeamDraft } from "../../../shared/types";
import { api } from "../bridge";
import { useNav } from "../App";
import { teamsOf, useData } from "../store";
import { ConnectorsField, type ConnectorDraft } from "./Connectors";
import { CloseIcon, FolderIcon } from "./icons";

// A team: who you talk to, what it owns, and how careful it is.

interface RepoDraft {
  name: string;
  path: string;
  isRepo?: boolean;
}

function keyFrom(name: string): string {
  const words = name.trim().split(/[\s/_-]+/).filter(Boolean);
  const k = words.length > 1 ? words.map((w) => w[0]).join("") : (words[0] ?? "").slice(0, 4);
  return k.toUpperCase().replace(/[^A-Z0-9]/g, "").slice(0, 5);
}

function ModelFields({ label, value, onChange }: { label: string; value: ModelChoice; onChange: (v: ModelChoice) => void }) {
  return (
    <div className="form-row">
      <label className="lbl">
        <span>{label} model</span>
        <select className="field" value={value.model} onChange={(e) => onChange({ ...value, model: e.target.value })}>
          {MODELS.map((m) => (
            <option key={m.value} value={m.value}>
              {m.label}
            </option>
          ))}
        </select>
      </label>
      <label className="lbl">
        <span>Effort</span>
        <select className="field" value={value.effort} onChange={(e) => onChange({ ...value, effort: e.target.value })}>
          {EFFORTS.map((m) => (
            <option key={m.value} value={m.value}>
              {m.label}
            </option>
          ))}
        </select>
      </label>
    </div>
  );
}

export function TeamForm({ teamId }: { teamId?: Id }) {
  const data = useData();
  const { go } = useNav();
  const existing = teamId ? data.teams.get(teamId) : undefined;
  const first = teamsOf(data).length === 0;

  const [name, setName] = useState(existing?.name ?? "");
  const [key, setKey] = useState(existing?.key ?? "");
  const [keyTouched, setKeyTouched] = useState(!!existing);
  const [charter, setCharter] = useState(existing?.charter ?? "");
  const [repos, setRepos] = useState<RepoDraft[]>(existing?.repos.map((r) => ({ name: r.name, path: r.path })) ?? []);
  const [lead, setLead] = useState<ModelChoice>(existing?.lead ?? { model: "", effort: "" });
  const [workers, setWorkers] = useState<ModelChoice>(existing?.workers ?? { model: "", effort: "" });
  const [maxWorkers, setMaxWorkers] = useState(existing?.maxWorkers ?? 4);
  const [review, setReview] = useState(existing?.gates.review ?? true);
  const [approval, setApproval] = useState(existing?.gates.approval ?? false);
  const [autonomy, setAutonomy] = useState<Autonomy>(existing?.autonomy ?? "auto");
  const [isolation, setIsolation] = useState<Isolation>(existing?.isolation ?? "worktree");
  const [connectors, setConnectors] = useState<ConnectorDraft[]>(
    existing?.connectors?.map((c) => ({ name: c.name, config: c.config, scope: c.scope, trusted: c.trusted })) ?? [],
  );
  const [inheritConnectors, setInheritConnectors] = useState(existing?.inheritConnectors ?? true);
  const [userName, setUserName] = useState(data.settings.userName);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const [confirmArchive, setConfirmArchive] = useState(false);

  const addRepo = async (): Promise<void> => {
    const picked = await api.pickFolder();
    if (!picked) return;
    setRepos((cur) => (cur.some((r) => r.path === picked.path) ? cur : [...cur, picked]));
  };

  const save = async (): Promise<void> => {
    if (!name.trim()) {
      setError("The team needs a name.");
      return;
    }
    setBusy(true);
    setError("");
    const draft: TeamDraft = {
      name,
      key: key || keyFrom(name),
      charter,
      repos: repos.map((r) => ({ name: r.name, path: r.path })),
      lead,
      workers,
      maxWorkers,
      gates: { review, approval },
      autonomy,
      isolation,
      connectors,
      inheritConnectors,
    };
    try {
      if (first && userName.trim() !== data.settings.userName) await api.setSettings({ userName: userName.trim() });
      if (existing) {
        await api.updateTeam(existing.id, draft);
        go({ page: "team", teamId: existing.id, tab: "talk" });
      } else {
        const id = await api.createTeam(draft);
        go({ page: "team", teamId: id, tab: "talk" });
      }
    } catch (e) {
      setError(e instanceof Error ? e.message : "Could not save. Try again.");
      setBusy(false);
    }
  };

  return (
    <div className="panel">
      <header className="head drag">
        <h1 className="head-title">{existing ? `${existing.name} settings` : "New team"}</h1>
      </header>
      <div className="body">
        <form
          className="form"
          onSubmit={(e) => {
            e.preventDefault();
            void save();
          }}
        >
          {!existing ? (
            <>
              <h1>{first ? "Create your first team" : "New team"}</h1>
              <p className="lede">
                A team is one lead agent and the repos it works on. You tell the lead what you want. It plans the work and starts other agents to do it.
              </p>
            </>
          ) : null}

          {first && !existing ? (
            <fieldset>
              <legend>You</legend>
              <label className="lbl">
                <span>What should agents call you?</span>
                <input className="field" value={userName} onChange={(e) => setUserName(e.target.value)} placeholder="Your first name" autoComplete="off" />
              </label>
            </fieldset>
          ) : null}

          <fieldset>
            <legend>The team</legend>
            <div className="form-row three">
              <label className="lbl">
                <span>Name</span>
                <input
                  className="field"
                  value={name}
                  onChange={(e) => {
                    setName(e.target.value);
                    if (!keyTouched) setKey(keyFrom(e.target.value));
                  }}
                  placeholder="API, Cloud, SRE, Identity"
                  autoFocus={!existing}
                  autoComplete="off"
                />
              </label>
              <label className="lbl">
                <span>Task prefix</span>
                <input
                  className="field mono"
                  value={key}
                  onChange={(e) => {
                    setKeyTouched(true);
                    setKey(e.target.value.toUpperCase().replace(/[^A-Z0-9]/g, "").slice(0, 6));
                  }}
                  placeholder="API"
                  aria-describedby="key-help"
                  autoComplete="off"
                />
              </label>
              <label className="lbl">
                <span>Max agents at once</span>
                <input className="field" type="number" min={1} max={12} value={maxWorkers} onChange={(e) => setMaxWorkers(Number(e.target.value) || 1)} />
              </label>
            </div>
            <label className="lbl">
              <span>Instructions for the lead</span>
              <textarea
                className="field"
                rows={5}
                value={charter}
                onChange={(e) => setCharter(e.target.value)}
                placeholder={"What this team is responsible for, and any rules to follow.\nExample: Owns the public REST API. Always add tests. Open pull requests against develop."}
              />
              <small>The lead reads this every time it starts.</small>
            </label>
          </fieldset>

          <fieldset>
            <legend>Repositories</legend>
            <p className="hint">The folders this team works in. Add as many as you need.</p>
            <div className="repo-list">
              {repos.map((r, i) => (
                <div key={r.path} className="repo">
                  <FolderIcon />
                  <input
                    value={r.name}
                    aria-label="Repository name"
                    onChange={(e) => setRepos((cur) => cur.map((x, j) => (j === i ? { ...x, name: e.target.value } : x)))}
                  />
                  <span className={r.isRepo === false ? "p warn" : "p"} title={r.path}>
                    {r.isRepo === false ? "Not a git repo. Agents will edit this folder directly" : <bdi>{r.path}</bdi>}
                  </span>
                  <button type="button" className="icon-btn" aria-label={`Remove ${r.name}`} onClick={() => setRepos((cur) => cur.filter((_, j) => j !== i))}>
                    <CloseIcon size={13} />
                  </button>
                </div>
              ))}
            </div>
            <button type="button" className="btn outline" style={{ marginTop: 10 }} onClick={() => void addRepo()}>
              Add a folder
            </button>
          </fieldset>

          <ConnectorsField value={connectors} onChange={setConnectors} inherit={inheritConnectors} onInherit={setInheritConnectors} />

          <fieldset>
            <legend>Before a task is done</legend>
            <p className="hint">Checks every code change must pass. The lead cannot skip them.</p>
            <label className="choice">
              <input type="checkbox" checked={review} onChange={(e) => setReview(e.target.checked)} />
              <span>
                <b>Another agent reviews it</b>
                <small>A separate agent checks the change and can send it back.</small>
              </span>
            </label>
            <label className="choice">
              <input type="checkbox" checked={approval} onChange={(e) => setApproval(e.target.checked)} />
              <span>
                <b>You approve it</b>
                <small>The lead asks you before it closes a task.</small>
              </span>
            </label>
          </fieldset>

          <fieldset>
            <legend>Where agents work</legend>
            <label className="choice">
              <input type="radio" name="isolation" checked={isolation === "worktree"} onChange={() => setIsolation("worktree")} />
              <span>
                <b>A separate copy per task</b>
                <small>Each task gets its own git worktree and branch, so agents don't get in each other's way.</small>
              </span>
            </label>
            <label className="choice">
              <input type="radio" name="isolation" checked={isolation === "shared"} onChange={() => setIsolation("shared")} />
              <span>
                <b>Directly in the repo folder</b>
                <small>Agents edit your folder, on whatever branch is checked out.</small>
              </span>
            </label>
          </fieldset>

          <fieldset>
            <legend>Permissions</legend>
            <p className="hint">What agents can do without asking you.</p>
            <label className="choice">
              <input type="radio" name="autonomy" checked={autonomy === "auto"} onChange={() => setAutonomy("auto")} />
              <span>
                <b>Auto</b>
                <small>Claude Code runs what it thinks is safe and asks you about the rest.</small>
              </span>
            </label>
            <label className="choice">
              <input type="radio" name="autonomy" checked={autonomy === "guarded"} onChange={() => setAutonomy("guarded")} />
              <span>
                <b>Ask me</b>
                <small>Agents can edit files. For anything else, they ask you first.</small>
              </span>
            </label>
            <label className="choice">
              <input type="radio" name="autonomy" checked={autonomy === "full"} onChange={() => setAutonomy("full")} />
              <span>
                <b>Never ask</b>
                <small>Agents run any command without asking. Fastest, but there is no safety net.</small>
              </span>
            </label>
          </fieldset>

          <fieldset>
            <legend>Models</legend>
            <p className="hint">Default means whatever your Claude Code is set to.</p>
            <ModelFields label="Lead" value={lead} onChange={setLead} />
            <ModelFields label="Worker" value={workers} onChange={setWorkers} />
          </fieldset>

          <div className="form-actions">
            <button className="btn primary" type="submit" disabled={busy}>
              {existing ? "Save" : "Create team"}
            </button>
            {existing ? (
              <button type="button" className="btn quiet" onClick={() => go({ page: "team", teamId: existing.id, tab: "talk" })}>
                Cancel
              </button>
            ) : null}
            <span className="form-error" role="alert">
              {error}
            </span>
            <span className="grow" />
            {existing ? (
              confirmArchive ? (
                <>
                  <span style={{ fontSize: "var(--t-sm)", color: "var(--ink-3)" }}>Its agents stop. Nothing is deleted.</span>
                  <button type="button" className="btn outline danger" onClick={() => void api.archiveTeam(existing.id)}>
                    Archive {existing.name}
                  </button>
                  <button type="button" className="btn quiet" onClick={() => setConfirmArchive(false)}>
                    Keep
                  </button>
                </>
              ) : (
                <button type="button" className="btn quiet danger" onClick={() => setConfirmArchive(true)}>
                  Archive team
                </button>
              )
            ) : null}
          </div>
        </form>
      </div>
    </div>
  );
}
