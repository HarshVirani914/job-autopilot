// The pipeline MCP server over Streamable HTTP: how an agent harness in another process
// reaches the pipeline. Every request must carry `Authorization: Bearer <token>`, the token
// the launcher generates for each `up`, so nothing else on the network can call a pipeline
// tool. The token is compared in constant time.
// The new core's tools are served beside the pipeline's, at a path of their own.
// Each MCP session gets its own server from its endpoint's factory; sessions share the state database,
// the model controller, the browser proxy and the process state (main.ts). Past MAX_SESSIONS
// the least recently used idle sessions are closed, so a harness that reconnects without
// deleting cannot pile them up. A session with a call in flight is never closed: that
// dropped the call's answer, and the client then waited out its whole tool timeout (Hermes:
// 400 s) for a `wait` or `next_job` the server had long finished.

import { createHash, randomUUID, timingSafeEqual } from "node:crypto";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";

import { pageRequestRefusal } from "./loopback.ts";

import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { isInitializeRequest } from "@modelcontextprotocol/sdk/types.js";
import { errorMessage } from "../util/error.ts";
import { BodyTooLargeError, readBody } from "../util/http.ts";

/** The URL path the MCP endpoint is served at. */
export const MCP_PATH = "/mcp";
/** The URL path of the core's MCP endpoint, whose tools carry the same names as some pipeline tools and so cannot share one. */
export const CORE_MCP_PATH = "/core/mcp";
/** A shorter token is refused: the launcher makes 64 hex characters. */
export const MIN_TOKEN_LENGTH = 32;
const MAX_SESSIONS = 64;
const MAX_BODY_BYTES = 4 * 1024 * 1024;

type SessionServer = Pick<McpServer, "connect" | "close">;

/** What servePipelineHttp needs: the bearer token, a server factory per MCP session for each endpoint and the bind address. */
export interface PipelineHttpOptions {
  host: string;
  port: number;
  token: string;
  makeServer: () => SessionServer;
  makeCoreServer: () => SessionServer;
}

/** A running endpoint: its URL and a way to stop it. */
export interface PipelineHttp {
  /** The endpoint, http://host:port/mcp, with the port actually bound. */
  url: string;
  close(): Promise<void>;
}

interface Session {
  transport: StreamableHTTPServerTransport;
  server: SessionServer;
  /** The endpoint the session was opened at; it is not served at the other. */
  path: string;
  /** Calls (POSTs) of this session whose response is not finished yet. */
  inFlight: number;
}

/** A failure to start the endpoint, such as a token that is too short. */
export class PipelineHttpError extends Error {}

/** Serves the pipeline over Streamable HTTP; rejects with PipelineHttpError when it cannot start. */
export async function servePipelineHttp(o: PipelineHttpOptions): Promise<PipelineHttp> {
  if (o.token.length < MIN_TOKEN_LENGTH) {
    throw new PipelineHttpError(`AUTOPILOT_PIPELINE_TOKEN must be at least ${MIN_TOKEN_LENGTH} characters; the HTTP endpoint never runs without one`);
  }
  const expected = digest(o.token);
  // Insertion order is use order: a session is moved to the end on every request, so the
  // first entry is the least recently used one.
  const sessions = new Map<string, Session>();

  const closeSession = async (id: string): Promise<void> => {
    const s = sessions.get(id);
    if (!s) return;
    sessions.delete(id);
    await s.server.close().catch(() => undefined);
  };

  /** Closes the least recently used idle sessions until at most MAX_SESSIONS are left, or none is idle. */
  const evict = (): void => {
    for (const [id, s] of sessions) {
      if (sessions.size <= MAX_SESSIONS) return;
      if (s.inFlight === 0) void closeSession(id);
    }
  };

  /**
   * Hands one request to the session's transport. A POST (a call) counts as in flight until
   * its response is done; the standalone GET stream does not, as a client may hold it open
   * for the whole session.
   */
  const dispatch = async (s: Session, req: IncomingMessage, res: ServerResponse, body: unknown): Promise<void> => {
    if (req.method !== "POST") return s.transport.handleRequest(req, res, body);
    s.inFlight++;
    let done = false;
    const finish = (): void => {
      if (done) return;
      done = true;
      s.inFlight--;
    };
    res.once("close", finish);
    res.once("finish", finish);
    await s.transport.handleRequest(req, res, body);
  };

  const handle = async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    const path = new URL(req.url ?? "/", "http://pipeline").pathname;
    if (path !== MCP_PATH && path !== CORE_MCP_PATH) return reply(res, 404, "not found");
    if (!authorized(req.headers.authorization, expected)) {
      res.setHeader("WWW-Authenticate", 'Bearer realm="otium-pipeline"');
      return reply(res, 401, "a valid bearer token is required");
    }

    const header = req.headers["mcp-session-id"];
    const sessionId = Array.isArray(header) ? header[0] : header;
    if (sessionId) {
      const s = sessions.get(sessionId);
      if (!s || s.path !== path) return reply(res, 404, "unknown or expired session; initialize a new one");
      const body = req.method === "POST" ? await readJson(req) : undefined;
      if (body instanceof Error) return reply(res, 400, body.message);
      sessions.delete(sessionId);
      sessions.set(sessionId, s);
      await dispatch(s, req, res, body);
      if (req.method === "DELETE") await closeSession(sessionId);
      return;
    }

    if (req.method !== "POST") return reply(res, 400, "no session: send an initialize request first");
    const body = await readJson(req);
    if (body instanceof Error) return reply(res, 400, body.message);
    if (!isInitializeRequest(body)) return reply(res, 400, "no session: send an initialize request first");

    const server = path === CORE_MCP_PATH ? o.makeCoreServer() : o.makeServer();
    const transport: StreamableHTTPServerTransport = new StreamableHTTPServerTransport({
      sessionIdGenerator: () => randomUUID(),
      onsessioninitialized: (id) => {
        sessions.set(id, session);
        evict();
      },
    });
    transport.onclose = () => {
      if (transport.sessionId) sessions.delete(transport.sessionId);
    };
    const session: Session = { transport, server, path, inFlight: 0 };
    await server.connect(transport);
    await dispatch(session, req, res, body);
  };

  const http: Server = createServer((req, res) => {
    const refusal = pageRequestRefusal(req, o.host, (http.address() as AddressInfo).port);
    if (refusal !== null) return reply(res, 403, refusal);
    handle(req, res).catch((error: unknown) => {
      console.error(`pipeline http: ${errorMessage(error)}`);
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
  let body: Buffer;
  try {
    body = await readBody(req, MAX_BODY_BYTES);
  } catch (error) {
    return error instanceof BodyTooLargeError ? error : new Error("request body could not be read");
  }
  try {
    return JSON.parse(body.toString("utf8")) as unknown;
  } catch {
    return new Error("request body is not JSON");
  }
}

/** A JSON-RPC error body, as the MCP transport answers its own refusals. */
function reply(res: ServerResponse, status: number, message: string): void {
  res.writeHead(status, { "content-type": "application/json" });
  res.end(JSON.stringify({ jsonrpc: "2.0", error: { code: -32000, message }, id: null }));
}