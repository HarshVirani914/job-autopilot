// The pipeline MCP server over Streamable HTTP (issue #52): how the agent harness reaches
// the pipeline when it runs in its own container. Every request must carry
// `Authorization: Bearer <token>`, the token the launcher generates for each `up` and
// gives to the agent and pipeline containers only, so nothing else on the network (the
// gateway's ingress forwarder, a container that joins later) can call a pipeline tool.
// The token is compared in constant time.
//
// Each MCP session gets its own server from `makeServer`, as each stdio subprocess did:
// they share the state database, the LISA controller, the browser proxy and the process
// state (per-host limiters, the background discovery read; main.ts). A session
// ends when the client deletes it; the oldest sessions are closed when there are more
// than MAX_SESSIONS, so a harness that reconnects without deleting cannot pile them up.

import { createHash, randomUUID, timingSafeEqual } from "node:crypto";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";

import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { isInitializeRequest } from "@modelcontextprotocol/sdk/types.js";

export const MCP_PATH = "/mcp";
/** A shorter token is refused: the launcher makes 64 hex characters. */
export const MIN_TOKEN_LENGTH = 32;
const MAX_SESSIONS = 16;
const MAX_BODY_BYTES = 4 * 1024 * 1024;

export interface PipelineHttpOptions {
  host: string;
  port: number;
  token: string;
  makeServer: () => McpServer;
}

export interface PipelineHttp {
  /** The endpoint, http://host:port/mcp, with the port actually bound. */
  url: string;
  close(): Promise<void>;
}

interface Session {
  transport: StreamableHTTPServerTransport;
  server: McpServer;
}

export class PipelineHttpError extends Error {}

export async function servePipelineHttp(o: PipelineHttpOptions): Promise<PipelineHttp> {
  if (o.token.length < MIN_TOKEN_LENGTH) {
    throw new PipelineHttpError(`AUTOPILOT_PIPELINE_TOKEN must be at least ${MIN_TOKEN_LENGTH} characters; the HTTP endpoint never runs without one`);
  }
  const expected = digest(o.token);
  // Insertion order is age order: the first entry is the oldest session.
  const sessions = new Map<string, Session>();

  const closeSession = async (id: string): Promise<void> => {
    const s = sessions.get(id);
    if (!s) return;
    sessions.delete(id);
    await s.server.close().catch(() => undefined);
  };

  const handle = async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    const path = new URL(req.url ?? "/", "http://pipeline").pathname;
    if (path !== MCP_PATH) return reply(res, 404, "not found");
    if (!authorized(req.headers.authorization, expected)) {
      res.setHeader("WWW-Authenticate", 'Bearer realm="job-autopilot-pipeline"');
      return reply(res, 401, "a valid bearer token is required");
    }

    const header = req.headers["mcp-session-id"];
    const sessionId = Array.isArray(header) ? header[0] : header;
    if (sessionId) {
      const s = sessions.get(sessionId);
      if (!s) return reply(res, 404, "unknown or expired session; initialize a new one");
      const body = req.method === "POST" ? await readJson(req) : undefined;
      if (body instanceof Error) return reply(res, 400, body.message);
      await s.transport.handleRequest(req, res, body);
      if (req.method === "DELETE") await closeSession(sessionId);
      return;
    }

    if (req.method !== "POST") return reply(res, 400, "no session: send an initialize request first");
    const body = await readJson(req);
    if (body instanceof Error) return reply(res, 400, body.message);
    if (!isInitializeRequest(body)) return reply(res, 400, "no session: send an initialize request first");

    const server = o.makeServer();
    const transport: StreamableHTTPServerTransport = new StreamableHTTPServerTransport({
      sessionIdGenerator: () => randomUUID(),
      onsessioninitialized: (id) => {
        sessions.set(id, { transport, server });
        while (sessions.size > MAX_SESSIONS) {
          const oldest = sessions.keys().next().value;
          if (oldest === undefined) break;
          void closeSession(oldest);
        }
      },
    });
    transport.onclose = () => {
      if (transport.sessionId) sessions.delete(transport.sessionId);
    };
    await server.connect(transport);
    await transport.handleRequest(req, res, body);
  };

  const http: Server = createServer((req, res) => {
    handle(req, res).catch((error: unknown) => {
      console.error(`pipeline http: ${error instanceof Error ? error.message : String(error)}`);
      if (!res.headersSent) reply(res, 500, "internal error");
      else res.end();
    });
  });
  await new Promise<void>((resolve, reject) => {
    http.once("error", reject);
    http.listen(o.port, o.host, () => resolve());
  });
  const address = http.address() as AddressInfo;
  const host = address.family === "IPv6" ? `[${address.address}]` : address.address;

  return {
    url: `http://${host}:${address.port}${MCP_PATH}`,
    close: async () => {
      await Promise.all([...sessions.keys()].map(closeSession));
      http.closeAllConnections();
      await new Promise<void>((resolve) => http.close(() => resolve()));
    },
  };
}

function digest(value: string): Buffer {
  return createHash("sha256").update(value, "utf8").digest();
}

/** `Bearer <token>`, compared in constant time: both sides are hashed to the same length first. */
function authorized(header: string | undefined, expected: Buffer): boolean {
  const m = /^Bearer[ \t]+(\S+)[ \t]*$/i.exec(header ?? "");
  if (!m?.[1]) return false;
  return timingSafeEqual(digest(m[1]), expected);
}

async function readJson(req: IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req as AsyncIterable<Buffer>) {
    size += chunk.length;
    if (size > MAX_BODY_BYTES) return new Error("request body too large");
    chunks.push(chunk);
  }
  try {
    return JSON.parse(Buffer.concat(chunks).toString("utf8")) as unknown;
  } catch {
    return new Error("request body is not JSON");
  }
}

/** A JSON-RPC error body, as the MCP transport answers its own refusals. */
function reply(res: ServerResponse, status: number, message: string): void {
  res.writeHead(status, { "content-type": "application/json" });
  res.end(JSON.stringify({ jsonrpc: "2.0", error: { code: -32000, message }, id: null }));
}
