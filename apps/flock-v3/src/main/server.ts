import http from "node:http";
import type { AddressInfo } from "node:net";
import type { Agent } from "../shared/types";
import type { Orchestrator } from "./orchestrator";
import { log } from "./paths";
import { callTool, instructionsFor, toolsFor } from "./tools";

// The door agents knock on: one HTTP server on the loopback interface.
//
//   POST /hook   Claude Code's hooks (what a session is doing)
//   POST /mcp    the flock tools, as an MCP server over streamable HTTP
//
// Both identify the caller by the bearer secret its session was started with.
// The server is in this process rather than a helper binary per agent, so
// twenty agents cost twenty sockets, not twenty more processes.

const MCP_VERSIONS = ["2025-11-25", "2025-06-18", "2025-03-26", "2024-11-05"];
const MAX_BODY = 4 * 1024 * 1024;

interface Rpc {
  jsonrpc?: string;
  id?: string | number | null;
  method?: string;
  params?: Record<string, unknown>;
}

export class AgentServer {
  private server: http.Server;

  constructor(
    private o: Orchestrator,
    private version: string,
  ) {
    this.server = http.createServer((req, res) => {
      void this.handle(req, res).catch((e) => {
        log("server error", e);
        if (!res.headersSent) res.writeHead(500).end();
      });
    });
    // A permission request is held open until you answer it.
    this.server.requestTimeout = 0;
    this.server.headersTimeout = 60_000;
    this.server.keepAliveTimeout = 30_000;
  }

  listen(): Promise<number> {
    return new Promise((resolve, reject) => {
      this.server.once("error", reject);
      this.server.listen(0, "127.0.0.1", () => resolve((this.server.address() as AddressInfo).port));
    });
  }

  close(): void {
    this.server.closeAllConnections?.();
    this.server.close();
  }

  private async handle(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    const url = (req.url ?? "").split("?")[0];
    // Only this machine, and only something that was handed a secret, gets in.
    // The Host check stops a web page from reaching the port through a DNS name
    // it controls.
    const host = (req.headers.host ?? "").split(":")[0];
    if (host !== "127.0.0.1" && host !== "localhost") {
      res.writeHead(403).end();
      return;
    }
    const auth = req.headers.authorization ?? "";
    const agent = auth.startsWith("Bearer ") ? this.o.agentForToken(auth.slice(7).trim()) : undefined;
    if (!agent) {
      res.writeHead(401, { "Content-Type": "application/json" }).end(JSON.stringify({ error: "unknown agent" }));
      return;
    }

    if (url === "/mcp") {
      if (req.method === "DELETE") {
        res.writeHead(200).end();
        return;
      }
      if (req.method !== "POST") {
        // No server-initiated stream is offered.
        res.writeHead(405, { Allow: "POST, DELETE" }).end();
        return;
      }
      const body = await readBody(req);
      if (body === null) {
        res.writeHead(413).end();
        return;
      }
      let msg: Rpc | Rpc[];
      try {
        msg = JSON.parse(body) as Rpc | Rpc[];
      } catch {
        json(res, 400, { jsonrpc: "2.0", id: null, error: { code: -32700, message: "Parse error" } });
        return;
      }
      const batch = Array.isArray(msg) ? msg : [msg];
      const replies: unknown[] = [];
      for (const m of batch) {
        const reply = await this.rpc(agent, m);
        if (reply) replies.push(reply);
      }
      if (!replies.length) {
        res.writeHead(202).end();
        return;
      }
      json(res, 200, Array.isArray(msg) ? replies : replies[0]);
      return;
    }

    if (url === "/hook" && req.method === "POST") {
      const body = await readBody(req);
      let payload: Record<string, unknown> = {};
      try {
        payload = body ? (JSON.parse(body) as Record<string, unknown>) : {};
      } catch {
        /* an unreadable event is no event */
      }
      const event = String(payload.hook_event_name ?? "");
      if (event !== "PreToolUse" && event !== "PostToolUse") log("hook", agent.name, event);
      const aborted = new Promise<void>((resolve) => res.once("close", () => resolve()));
      let out: Record<string, unknown> | null = null;
      try {
        out = await this.o.hook(agent, payload, aborted);
      } catch (e) {
        // A hook that fails must never stop the agent: answer "nothing to say".
        log("hook failed", payload.hook_event_name, e);
      }
      if (res.writableEnded || res.destroyed) return;
      if (out) json(res, 200, out);
      else res.writeHead(200).end();
      return;
    }

    res.writeHead(404).end();
  }

  private async rpc(agent: Agent, m: Rpc): Promise<unknown | null> {
    const id = m.id;
    const isRequest = id !== undefined && id !== null;
    const ok = (result: unknown): unknown => ({ jsonrpc: "2.0", id, result });
    const fail = (code: number, message: string): unknown => ({ jsonrpc: "2.0", id: id ?? null, error: { code, message } });

    switch (m.method) {
      case "initialize": {
        const wanted = typeof m.params?.protocolVersion === "string" ? m.params.protocolVersion : "";
        return ok({
          protocolVersion: MCP_VERSIONS.includes(wanted) ? wanted : MCP_VERSIONS[1],
          capabilities: { tools: { listChanged: false } },
          serverInfo: { name: "flock", title: "flock", version: this.version },
          instructions: instructionsFor(agent),
        });
      }
      case "ping":
        return ok({});
      case "tools/list":
        return ok({ tools: toolsFor(agent.role) });
      case "tools/call": {
        const name = typeof m.params?.name === "string" ? m.params.name : "";
        const args = (m.params?.arguments && typeof m.params.arguments === "object" ? m.params.arguments : {}) as Record<string, unknown>;
        const out = await callTool(this.o, agent, name, args);
        log("tool", agent.name, name, out.isError ? `error: ${out.text.slice(0, 120)}` : "ok");
        return ok({ content: [{ type: "text", text: out.text }], isError: out.isError });
      }
      case "resources/list":
        return ok({ resources: [] });
      case "resources/templates/list":
        return ok({ resourceTemplates: [] });
      case "prompts/list":
        return ok({ prompts: [] });
      default:
        // Notifications (no id) are acknowledged by saying nothing.
        return isRequest ? fail(-32601, `Method not found: ${m.method}`) : null;
    }
  }
}

function json(res: http.ServerResponse, status: number, body: unknown): void {
  const text = JSON.stringify(body);
  res.writeHead(status, { "Content-Type": "application/json", "Content-Length": Buffer.byteLength(text) }).end(text);
}

function readBody(req: http.IncomingMessage): Promise<string | null> {
  return new Promise((resolve) => {
    const chunks: Buffer[] = [];
    let size = 0;
    let over = false;
    req.on("data", (c: Buffer) => {
      size += c.length;
      if (size > MAX_BODY) {
        over = true;
        return;
      }
      chunks.push(c);
    });
    req.on("end", () => resolve(over ? null : Buffer.concat(chunks).toString("utf8")));
    req.on("error", () => resolve(null));
  });
}
