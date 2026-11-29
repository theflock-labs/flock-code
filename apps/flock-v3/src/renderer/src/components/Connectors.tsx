import { useState } from "react";
import type { Connector } from "../../../shared/types";
import { CloseIcon, PencilIcon, PlugIcon } from "./icons";

// A team's connectors: MCP servers only its agents are given.
//
// A connector is entered the way every MCP server documents itself, as the
// JSON you would put in a .mcp.json. Pasting a whole {"mcpServers": {...}}
// block adds every server in it.

export type ConnectorDraft = Omit<Connector, "id">;

const EXAMPLE = `{
  "command": "npx",
  "args": ["-y", "@example/mcp-server"],
  "env": { "API_TOKEN": "\${EXAMPLE_TOKEN}" }
}`;

/** What a connector runs or reaches, in one line. */
export function connectorSummary(config: Record<string, unknown>): string {
  if (typeof config.url === "string") return config.url.replace(/^https?:\/\//, "");
  const args = Array.isArray(config.args) ? config.args.filter((a) => typeof a === "string") : [];
  return [config.command, ...args].filter((x) => typeof x === "string").join(" ");
}

interface Parsed {
  list: { name: string; config: Record<string, unknown> }[];
  error: string;
}

function isServer(v: unknown): boolean {
  if (!v || typeof v !== "object" || Array.isArray(v)) return false;
  const o = v as Record<string, unknown>;
  return typeof o.command === "string" || typeof o.url === "string";
}

function parse(name: string, json: string): Parsed {
  let value: unknown;
  try {
    value = JSON.parse(json);
  } catch {
    return { list: [], error: "This is not valid JSON." };
  }
  if (!value || typeof value !== "object" || Array.isArray(value)) return { list: [], error: "The config must be a JSON object: { … }" };
  const obj = value as Record<string, unknown>;
  // One server, as its documentation shows it.
  if (isServer(obj)) {
    if (!name.trim()) return { list: [], error: "Add a name." };
    return { list: [{ name: name.trim(), config: obj }], error: "" };
  }
  // A whole .mcp.json, or the object inside its "mcpServers".
  const servers = (obj.mcpServers && typeof obj.mcpServers === "object" ? obj.mcpServers : obj) as Record<string, unknown>;
  const list = Object.entries(servers)
    .filter(([, v]) => isServer(v))
    .map(([k, v]) => ({ name: k, config: v as Record<string, unknown> }));
  if (!list.length) return { list: [], error: 'The config needs a "command" or a "url".' };
  return { list, error: "" };
}

export function ConnectorsField({
  value,
  onChange,
  inherit,
  onInherit,
}: {
  value: ConnectorDraft[];
  onChange: (v: ConnectorDraft[]) => void;
  inherit: boolean;
  onInherit: (v: boolean) => void;
}) {
  // Which connector is being edited: an index, "new", or nothing.
  const [editing, setEditing] = useState<number | "new" | null>(null);
  const [name, setName] = useState("");
  const [json, setJson] = useState("");
  const [scope, setScope] = useState<"team" | "lead">("team");
  const [trusted, setTrusted] = useState(true);
  const [error, setError] = useState("");

  const open = (i: number | "new"): void => {
    const c = i === "new" ? undefined : value[i];
    setEditing(i);
    setName(c?.name ?? "");
    setJson(c ? JSON.stringify(c.config, null, 2) : "");
    setScope(c?.scope ?? "team");
    setTrusted(c?.trusted ?? true);
    setError("");
  };

  const save = (): void => {
    const parsed = parse(name, json);
    if (parsed.error) {
      setError(parsed.error);
      return;
    }
    const added = parsed.list.map((p) => ({ name: p.name.replace(/[^A-Za-z0-9_-]+/g, "-"), config: p.config, scope, trusted }));
    if (added.some((a) => a.name.toLowerCase() === "flock")) {
      setError('The name "flock" is reserved. Pick another.');
      return;
    }
    // A name is one connector: adding one that exists replaces it.
    const names = new Set(added.map((a) => a.name));
    const keep = (list: ConnectorDraft[]): ConnectorDraft[] => list.filter((c) => !names.has(c.name));
    if (editing === "new" || editing === null) onChange([...keep(value), ...added]);
    else onChange([...keep(value.slice(0, editing)), ...added, ...keep(value.slice(editing + 1))]);
    setEditing(null);
  };

  return (
    <fieldset>
      <legend>Connectors</legend>
      <p className="hint">MCP servers only this team can use. If one needs a login, open an agent's terminal and run /mcp.</p>

      {value.length ? (
        <div className="repo-list">
          {value.map((c, i) => (
            <div key={c.name} className="repo connector">
              <PlugIcon />
              <span className="n">{c.name}</span>
              <span className="p" title={connectorSummary(c.config)}>
                <bdi>{connectorSummary(c.config)}</bdi>
              </span>
              <span className="who">
                {c.scope === "lead" ? "Lead only" : "Everyone"}
                {c.trusted ? "" : " · asks first"}
              </span>
              <button type="button" className="icon-btn" aria-label={`Edit ${c.name}`} onClick={() => open(i)}>
                <PencilIcon size={13} />
              </button>
              <button type="button" className="icon-btn" aria-label={`Remove ${c.name}`} onClick={() => onChange(value.filter((_, j) => j !== i))}>
                <CloseIcon size={13} />
              </button>
            </div>
          ))}
        </div>
      ) : null}

      {editing !== null ? (
        <div className="connector-edit">
          <div className="form-row">
            <label className="lbl" style={{ marginTop: 0 }}>
              <span>Name</span>
              <input className="field mono" value={name} onChange={(e) => setName(e.target.value)} placeholder="auth0" autoComplete="off" spellCheck={false} autoFocus />
            </label>
            <label className="lbl" style={{ marginTop: 0 }}>
              <span>Who can use it</span>
              <select className="field" value={scope} onChange={(e) => setScope(e.target.value as "team" | "lead")}>
                <option value="team">Everyone on the team</option>
                <option value="lead">Only the lead</option>
              </select>
            </label>
          </div>
          <label className="lbl">
            <span>Config (JSON)</span>
            <textarea className="field mono" rows={6} value={json} onChange={(e) => setJson(e.target.value)} placeholder={EXAMPLE} spellCheck={false} />
            <small>
              Paste the config from the server's docs. Write secrets as {"${NAME}"} so they come from your environment. You can also paste a whole .mcp.json.
            </small>
          </label>
          <label className="choice">
            <input type="checkbox" checked={trusted} onChange={(e) => setTrusted(e.target.checked)} />
            <span>
              <b>Use without asking</b>
              <small>Turn off to approve each use yourself.</small>
            </span>
          </label>
          <div style={{ display: "flex", alignItems: "center", gap: 8, marginTop: 12 }}>
            <button type="button" className="btn outline" onClick={save}>
              {editing === "new" ? "Add connector" : "Update"}
            </button>
            <button type="button" className="btn quiet" onClick={() => setEditing(null)}>
              Cancel
            </button>
            <span className="form-error" role="alert">
              {error}
            </span>
          </div>
        </div>
      ) : (
        <button type="button" className="btn outline" style={{ marginTop: 10 }} onClick={() => open("new")}>
          Add a connector
        </button>
      )}

      <label className="choice" style={{ marginTop: 14 }}>
        <input type="checkbox" checked={inherit} onChange={(e) => onInherit(e.target.checked)} />
        <span>
          <b>Also use my own MCP servers</b>
          <small>The ones already set up in your Claude Code. Turn off to use only the list above.</small>
        </span>
      </label>
    </fieldset>
  );
}
