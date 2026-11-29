import { useEffect, useState } from "react";
import { EFFORTS, MODELS } from "../../../shared/types";
import type { ModelChoice, Theme } from "../../../shared/types";
import { api } from "../bridge";
import { useNav } from "../App";
import { useData } from "../store";
import { clock } from "../util";

// Settings: a page, not a dialog. Everything saves as you change it.

function Model({ label, value, onChange }: { label: string; value: ModelChoice; onChange: (v: ModelChoice) => void }) {
  return (
    <div className="form-row">
      <label className="lbl">
        <span>{label}</span>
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

export function SettingsPage() {
  const data = useData();
  const { info, update } = useNav();
  const s = data.settings;
  const [name, setName] = useState(s.userName);
  const [claudePath, setClaudePath] = useState(s.claudePath);

  useEffect(() => setName(s.userName), [s.userName]);
  useEffect(() => setClaudePath(s.claudePath), [s.claudePath]);

  const claude = info?.claude;
  const updateLine =
    update.state === "checking"
      ? "Checking…"
      : update.state === "downloading"
        ? `Downloading ${update.version}: ${update.percent}%`
        : update.state === "ready"
          ? `Update ${update.version} is ready`
          : update.state === "none"
            ? `Up to date (checked ${clock(update.checkedAt)})`
            : update.state === "error"
              ? `Could not check for updates: ${update.message}`
              : "";

  return (
    <div className="panel">
      <header className="head drag">
        <h1 className="head-title">Settings</h1>
      </header>
      <div className="body">
        <div className="form">
          <fieldset style={{ marginTop: 0 }}>
            <legend>You</legend>
            <div className="form-row">
              <label className="lbl">
                <span>What agents call you</span>
                <input
                  className="field"
                  value={name}
                  onChange={(e) => setName(e.target.value)}
                  onBlur={() => name.trim() !== s.userName && void api.setSettings({ userName: name.trim() })}
                  placeholder="Your first name"
                  autoComplete="off"
                />
              </label>
              <label className="lbl">
                <span>Appearance</span>
                <select className="field" value={s.theme} onChange={(e) => void api.setSettings({ theme: e.target.value as Theme })}>
                  <option value="system">Match the system</option>
                  <option value="light">Light</option>
                  <option value="dark">Dark</option>
                </select>
              </label>
            </div>
          </fieldset>

          <fieldset>
            <legend>Claude Code</legend>
            <p className="hint">flock uses the Claude Code installed on this computer, with your login.</p>
            <dl className="kv">
              <dt>In use</dt>
              <dd>{!claude ? "Looking…" : "error" in claude ? <span style={{ color: "var(--danger)" }}>{claude.error}</span> : `${claude.version} at ${claude.path}`}</dd>
            </dl>
            <label className="lbl">
              <span>Path to claude (only if it is not found)</span>
              <input
                className="field mono"
                value={claudePath}
                onChange={(e) => setClaudePath(e.target.value)}
                onBlur={() => claudePath.trim() !== s.claudePath && void api.setSettings({ claudePath: claudePath.trim() })}
                placeholder="~/.local/bin/claude"
                autoComplete="off"
                spellCheck={false}
              />
            </label>
          </fieldset>

          <fieldset>
            <legend>Sending to any team</legend>
            <label className="choice">
              <input type="checkbox" checked={s.frontDesk} onChange={(e) => void api.setSettings({ frontDesk: e.target.checked })} />
              <span>
                <b>Let flock pick the team</b>
                <small>On Home you can write without choosing a team. An agent reads each message and sends it to the right one.</small>
              </span>
            </label>
            {s.frontDesk ? <Model label="Model for picking the team" value={s.chief} onChange={(chief) => void api.setSettings({ chief })} /> : null}
          </fieldset>

          <fieldset>
            <legend>Defaults for new agents</legend>
            <p className="hint">Used when a team has no setting of its own.</p>
            <Model label="Leads" value={s.defaults.lead} onChange={(lead) => void api.setSettings({ defaults: { ...s.defaults, lead } })} />
            <Model label="Workers" value={s.defaults.workers} onChange={(workers) => void api.setSettings({ defaults: { ...s.defaults, workers } })} />
            <label className="lbl" style={{ maxWidth: 300 }}>
              <span>Put idle agents to sleep after</span>
              <select className="field" value={s.sleepAfterMin} onChange={(e) => void api.setSettings({ sleepAfterMin: Number(e.target.value) })}>
                {[5, 10, 20, 45, 120].map((m) => (
                  <option key={m} value={m}>
                    {m} minutes
                  </option>
                ))}
              </select>
              <small>Sleeping agents wake up when they get a message. Leads stay awake three times longer.</small>
            </label>
          </fieldset>

          <fieldset>
            <legend>About</legend>
            <dl className="kv">
              <dt>Version</dt>
              <dd>
                {info?.version ?? ""}
                {updateLine ? <span style={{ color: "var(--ink-3)" }}> · {updateLine}</span> : null}
              </dd>
              <dt>Data folder</dt>
              <dd>
                {info ? (
                  <button className="link" onClick={() => void api.openPath(info.dataDir)}>
                    {info.dataDir}
                  </button>
                ) : null}
              </dd>
            </dl>
            <div style={{ display: "flex", gap: 8, marginTop: 14 }}>
              {update.state === "ready" ? (
                <button className="btn primary" onClick={() => void api.installUpdate()}>
                  Restart to update
                </button>
              ) : (
                <button className="btn outline" disabled={update.state === "checking" || update.state === "downloading"} onClick={() => void api.checkForUpdates()}>
                  Check for updates
                </button>
              )}
            </div>
          </fieldset>
        </div>
      </div>
    </div>
  );
}
