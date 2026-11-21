// The browser proxy: the Playwright MCP endpoint the agent harness uses. Every request
// is passed through to Playwright MCP, and every answer comes
// back with the vault's passwords replaced by <secret>. Playwright's page snapshots
// show the value of every text field, password fields included, so without this the
// agent would read a password in the first snapshot after fill_password.
//
// The proxy also remembers the browser session the agent works in, so fill_password
// can press keys in that session (its tab, its focused field) without the agent ever
// holding the password. Applications run one at a time (next_application), so the
// session that called a tool last is the applying agent's.
//
// While Harsh holds a tab (Resolve in the review UI, issue #24) or after the run was
// stopped, the hold check answers every tool call itself and nothing reaches the
// browser: Playwright MCP acts on the current tab, which is then Harsh's. It comes before
// the job-board guard (#26) and also covers the pipeline's own calls (fill_password).
//
// Not covered: an agent told by a page to read a password field and transform it (say,
// reverse it) in browser_evaluate would get past the replacement. The browser has no
// access to the vault, and get_verification only reads the dedicated mailbox.

import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";

import type { BrowserGuard, PageState } from "../boards/guard.ts";
import { NO_FOCUS_KEEPER, type FocusKeeper } from "./focus.ts";
import { parseTabs, PlaywrightTabs, type Tab } from "../review/tabs.ts";
import { pageRequestRefusal } from "../pipeline/loopback.ts";
import { AccountsError } from "./vault.ts";

export const SECRET_PLACEHOLDER = "<secret>";

/**
 * The Playwright MCP 0.0.84 tools the agent may use through the proxy (defence in depth next to the
 * Hermes profile's exclude list). Left out on purpose: browser_evaluate, browser_run_code(_unsafe)
 * and browser_install (a page script reads a password field back past the redaction, or acts past
 * the job-board guard); browser_drop (drops files or data onto the page, past the guard's upload
 * rule); browser_network_requests and browser_network_request (raw request bodies and headers, where
 * a form-encoded password no longer matches the redaction); and any tool a newer Playwright adds,
 * until someone has reviewed it. The pipeline's own callTool is not limited by this list.
 */
export const AGENT_TOOLS: ReadonlySet<string> = new Set([
  "browser_close", "browser_resize", "browser_console_messages", "browser_handle_dialog", "browser_emulate_media",
  "browser_file_upload", "browser_find", "browser_fill_form", "browser_press_key", "browser_type", "browser_navigate",
  "browser_navigate_back", "browser_take_screenshot", "browser_snapshot", "browser_click", "browser_drag",
  "browser_hover", "browser_select_option", "browser_tabs", "browser_wait_for",
]);

const NOT_ALLOWED = (name: string) =>
  `Refused by the autopilot: ${name || "this tool"} is not one of the browser tools the agent may use.`;

/** Request headers not passed on: hop-by-hop ones, and compression, which would hide the text from the redaction. */
const DROP_REQUEST = new Set(["host", "connection", "content-length", "accept-encoding", "keep-alive", "transfer-encoding", "upgrade"]);
const DROP_RESPONSE = new Set(["content-length", "content-encoding", "transfer-encoding", "connection", "keep-alive"]);

export interface ToolCallResult {
  isError: boolean;
  /** The text content, with the vault's passwords removed (unless the call asked for the raw text). */
  text: string;
  /** The base64 data of the image content (a screenshot); images cannot be redacted. */
  images: string[];
}

interface Session {
  id: string;
  path: string;
  protocolVersion: string | null;
}

export class BrowserProxy {
  readonly #upstream: string;
  #lister: PlaywrightTabs | null = null;
  readonly #secrets: () => Promise<string[]>;
  readonly #hold: () => string | null;
  #server: Server | undefined;
  #url: string | null = null;
  #session: Session | null = null;
  #calls = 0;
  readonly #guard: BrowserGuard | null;
  readonly #focus: FocusKeeper;
  /** The agent's current page, as the answers passed on show it. */
  readonly #page: PageState = { url: null, refs: new Map(), dialogs: new Map() };

  /**
   * `upstream` is Playwright MCP's origin (http://browser:8931); `secrets` lists the
   * passwords to remove; `guard` refuses calls the job-board rules forbid (src/boards/guard.ts);
   * `hold` returns why agents may not use the browser at all now (Harsh holds a tab, the
   * run was stopped; src/review/handoff.ts), or null.
   */
  constructor(
    upstream: string,
    secrets: () => Promise<string[]>,
    guard: BrowserGuard | null = null,
    hold: () => string | null = () => null,
    focus: FocusKeeper = NO_FOCUS_KEEPER,
  ) {
    this.#focus = focus;
    this.#upstream = upstream.replace(/\/+$/, "");
    this.#secrets = secrets;
    this.#guard = guard;
    this.#hold = hold;
  }

  get url(): string | null {
    return this.#url;
  }

  async listen(port: number, host: string): Promise<string> {
    const server = createServer((req, res) => {
      const refusal = pageRequestRefusal(req, host, (server.address() as AddressInfo).port);
      if (refusal !== null) {
        res.writeHead(403, { "content-type": "text/plain" }).end(refusal);
        return;
      }
      this.#handle(req, res).catch(() => {
        if (!res.headersSent) res.writeHead(502, { "content-type": "text/plain" }).end("The browser could not be reached.");
        else res.destroy();
      });
    });
    this.#server = server;
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(port, host, () => resolve());
    });
    const address = server.address() as AddressInfo;
    this.#url = `http://${host.includes(":") ? `[${host}]` : host}:${address.port}`;
    return this.#url;
  }

  async close(): Promise<void> {
    const server = this.#server;
    if (!server) return;
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }

  /**
   * Calls a Playwright MCP tool in the agent's own browser session. The answer comes to
   * the pipeline only; the agent never sees it. `redact: false` leaves the text as it is,
   * for an answer the caller decodes and redacts itself (a base64 payload).
   */
  /**
   * The browser's open tabs. From the agent's session when it has one (so `current` is the
   * agent's current tab), else from a session of the pipeline's own, which only lists: it
   * opens no tab and none is current in it.
   */
  async listTabs(): Promise<Tab[]> {
    if (this.#session) {
      const res = await this.callTool("browser_tabs", { action: "list" });
      if (res.isError) throw new AccountsError("The browser refused browser_tabs.");
      return parseTabs(res.text);
    }
    this.#lister ??= new PlaywrightTabs(this.#upstream);
    return (await this.#lister.list()).map((t) => ({ ...t, current: false }));
  }

  async callTool(name: string, args: Record<string, unknown>, options: { redact?: boolean } = {}): Promise<ToolCallResult> {
    const blocked = this.#hold();
    if (blocked) throw new AccountsError(blocked);
    const session = this.#session;
    if (!session) {
      throw new AccountsError("The browser agent has not used the browser through the pipeline's browser proxy yet; open the page first.");
    }
    const id = `autopilot-${++this.#calls}`;
    const headers: Record<string, string> = {
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
      "mcp-session-id": session.id,
    };
    if (session.protocolVersion) headers["mcp-protocol-version"] = session.protocolVersion;
    let res: Response;
    try {
      res = await fetch(`${this.#upstream}${session.path}`, {
        method: "POST",
        headers,
        body: JSON.stringify({ jsonrpc: "2.0", id, method: "tools/call", params: { name, arguments: args } }),
        signal: AbortSignal.timeout(60_000),
      });
    } catch {
      throw new AccountsError("The browser could not be reached.");
    }
    // Never quote the answer in an error: a key press's answer names the key.
    if (!res.ok) throw new AccountsError(`The browser answered ${name} with HTTP ${res.status}.`);
    const message = findResponse(await res.text(), res.headers.get("content-type") ?? "", id);
    if (!message) throw new AccountsError(`The browser gave no answer to ${name}.`);
    if (message.error) throw new AccountsError(`The browser refused ${name}.`);
    const content = message.result?.content ?? [];
    const text = content.map((c) => (c.type === "text" && typeof c.text === "string" ? c.text : "")).join("\n");
    const images = content.flatMap((c) => (c.type === "image" && typeof c.data === "string" ? [c.data] : []));
    return { isError: message.result?.isError === true, text: options.redact === false ? text : redact(text, await this.#secrets()), images };
  }

  /** `text` with the vault's passwords replaced by <secret>. */
  async scrub(text: string): Promise<string> {
    return redact(text, await this.#secrets());
  }

  async #handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const method = req.method ?? "GET";
    const path = req.url ?? "/";
    const body = method === "GET" || method === "HEAD" ? null : await readBody(req);
    const headers = new Headers();
    for (const [name, value] of Object.entries(req.headers)) {
      if (DROP_REQUEST.has(name) || value === undefined) continue;
      headers.set(name, Array.isArray(value) ? value.join(", ") : value);
    }
    const sessionId = header(req, "mcp-session-id");
    const blocked = body && callsTool(body) ? this.#hold() : null;
    if (body && blocked) {
      const text = JSON.stringify(refuseCalls(body, blocked));
      res.writeHead(200, { "content-type": "application/json", "content-length": String(Buffer.byteLength(text)) }).end(text);
      return;
    }
    if (sessionId && body && callsTool(body)) {
      this.#session = { id: sessionId, path: path.split("?")[0] ?? "/", protocolVersion: header(req, "mcp-protocol-version") };
    }
    if (method === "DELETE" && sessionId && this.#session?.id === sessionId) this.#session = null;

    const refusals = body ? this.#refusals(body) : null;
    if (refusals) {
      const text = JSON.stringify(refusals.length === 1 ? refusals[0] : refusals);
      res.writeHead(200, { "content-type": "application/json", "content-length": String(Buffer.byteLength(text)) }).end(text);
      return;
    }

    // A tool call can bring Chrome to the front (its launch, a tab brought forward): the
    // focus goes back to the app Harsh was in (focus.ts).
    if (body && callsTool(body)) return this.#focus.around(() => this.#forward(res, method, path, headers, body));
    return this.#forward(res, method, path, headers, body);
  }

  async #forward(res: ServerResponse, method: string, path: string, headers: Headers, body: Buffer | null): Promise<void> {
    const upstream = await fetch(`${this.#upstream}${path}`, {
      method,
      headers,
      ...(body ? { body: new Uint8Array(body) } : {}),
    });
    const out: Record<string, string> = {};
    upstream.headers.forEach((value, name) => {
      if (!DROP_RESPONSE.has(name)) out[name] = value;
    });
    const type = upstream.headers.get("content-type") ?? "";
    if (!upstream.body) {
      res.writeHead(upstream.status, out).end();
      return;
    }
    if (body && listsTools(body)) {
      // The answer to tools/list is held back whole so the tools the agent may not use can be removed.
      const text = redact(onlyAgentTools(await upstream.text(), type), await this.#secrets());
      res.writeHead(upstream.status, { ...out, "content-length": String(Buffer.byteLength(text)) }).end(text);
      return;
    }
    if (type.includes("text/event-stream")) {
      res.writeHead(upstream.status, out);
      res.flushHeaders();
      this.#observe(await this.#stream(upstream.body, res), type);
      return;
    }
    const text = redact(await upstream.text(), await this.#secrets());
    this.#observe(text, type);
    res.writeHead(upstream.status, { ...out, "content-length": String(Buffer.byteLength(text)) }).end(text);
  }

  /**
   * Passes an event stream on with the passwords replaced. A password split across two
   * chunks is caught by holding back the last (longest password − 1) characters until
   * the next chunk, except at the end of an event, where nothing is pending.
   */
  async #stream(body: ReadableStream<Uint8Array>, res: ServerResponse): Promise<string> {
    const decoder = new TextDecoder();
    let pending = "";
    let seen = "";
    const reader = body.getReader();
    res.on("close", () => void reader.cancel().catch(() => undefined));
    for (;;) {
      const { done, value } = await reader.read();
      const secrets = await this.#secrets();
      pending = redact(pending + (done ? decoder.decode() : decoder.decode(value, { stream: true })), secrets);
      if (done) {
        res.end(pending);
        return seen + pending;
      }
      const hold = /\r?\n\r?\n$/.test(pending) ? 0 : Math.max(0, ...secrets.map((s) => s.length - 1));
      const cut = Math.max(0, pending.length - hold);
      if (cut > 0) {
        res.write(pending.slice(0, cut));
        // Kept to learn the current page from; a stream far larger than a snapshot is not.
        if (seen.length < MAX_OBSERVED) seen += pending.slice(0, cut);
      }
      pending = pending.slice(cut);
    }
  }

  /**
   * The JSON-RPC answers for the tool calls in `body` the guard refuses, or null when it
   * refuses none (a batch with any refused call is refused whole).
   */
  #refusals(body: Buffer): object[] | null {
    let parsed: unknown;
    try {
      parsed = JSON.parse(body.toString("utf8"));
    } catch {
      return null;
    }
    const messages = (Array.isArray(parsed) ? parsed : [parsed]) as { id?: unknown; method?: unknown; params?: { name?: unknown; arguments?: unknown } }[];
    const calls = messages.filter((m) => m?.method === "tools/call");
    let refusal: string | null = null;
    for (const m of calls) {
      const name = typeof m.params?.name === "string" ? m.params.name : "";
      const args = typeof m.params?.arguments === "object" && m.params.arguments !== null ? (m.params.arguments as Record<string, unknown>) : {};
      refusal ??= AGENT_TOOLS.has(name) ? (this.#guard ? this.#guard(name, args, this.#page) : null) : NOT_ALLOWED(name);
    }
    if (refusal === null) return null;
    return messages
      .filter((m) => m?.id !== undefined)
      .map((m) => ({ jsonrpc: "2.0", id: m.id, result: { content: [{ type: "text", text: refusal }], isError: true } }));
  }

  /** Learns the current page from an answer: its "Page URL" line and, from a snapshot, the element refs. */
  #observe(body: string, type: string): void {
    const texts: string[] = [];
    const chunks = type.includes("text/event-stream")
      ? body.split(/\r?\n/).filter((l) => l.startsWith("data:")).map((l) => l.slice(5).trim())
      : [body];
    for (const chunk of chunks) {
      let parsed: unknown;
      try {
        parsed = JSON.parse(chunk);
      } catch {
        continue;
      }
      for (const m of (Array.isArray(parsed) ? parsed : [parsed]) as RpcMessage[]) {
        for (const c of m?.result?.content ?? []) if (c.type === "text" && typeof c.text === "string") texts.push(c.text);
      }
    }
    for (const text of texts) {
      const urls = [...text.matchAll(/Page URL:\s*(\S+)/g)];
      const url = urls.at(-1)?.[1];
      const { refs, dialogs } = snapshotRefs(text);
      if (url !== undefined && url !== this.#page.url) {
        this.#page.url = url;
        this.#page.refs = refs;
        this.#page.dialogs = dialogs;
      } else if (refs.size > 0) {
        this.#page.refs = refs;
        this.#page.dialogs = dialogs;
      }
    }
  }
}

const MAX_OBSERVED = 4 * 1024 * 1024;

/**
 * The element refs of a snapshot (Playwright's YAML tree, one `- role "name" [ref=…]` per
 * line, children indented under their parent) with each ref's role and name, and the
 * label of the nearest dialog each ref is nested in.
 */
export function snapshotRefs(text: string): { refs: Map<string, string>; dialogs: Map<string, string> } {
  const refs = new Map<string, string>();
  const dialogs = new Map<string, string>();
  const open: { indent: number; label: string }[] = [];
  for (const line of text.split(/\r?\n/)) {
    const item = /^(\s*)-\s+/.exec(line);
    if (!item) continue;
    const indent = item[1]?.length ?? 0;
    while (open.length > 0 && (open.at(-1)?.indent ?? 0) >= indent) open.pop();
    const m = /^\s*-\s+([\w-]+)(?:\s+"((?:[^"\\]|\\.)*)")?[^\n]*\[ref=([\w-]+)\]/.exec(line);
    if (!m) continue;
    const ref = m[3] as string;
    const role = m[1] ?? "";
    refs.set(ref, `${role} ${m[2] ?? ""}`.trim());
    const dialog = open.at(-1);
    if (dialog) dialogs.set(ref, dialog.label);
    if (role === "dialog" || role === "alertdialog") open.push({ indent, label: m[2] ?? "" });
  }
  return { refs, dialogs };
}

/** `text` with every secret replaced by the placeholder, longest first. */
export function redact(text: string, secrets: string[]): string {
  let out = text;
  for (const secret of [...secrets].filter((s) => s.length > 0).sort((a, b) => b.length - a.length)) {
    out = out.replaceAll(secret, SECRET_PLACEHOLDER);
  }
  return out;
}

interface RpcMessage {
  id?: unknown;
  result?: { content?: { type: string; text?: unknown; data?: unknown }[]; isError?: boolean };
  error?: unknown;
}

/** The JSON-RPC response with `id` in a JSON or event-stream body. */
function findResponse(body: string, type: string, id: string): RpcMessage | undefined {
  const chunks = type.includes("text/event-stream")
    ? body
        .split(/\r?\n/)
        .filter((line) => line.startsWith("data:"))
        .map((line) => line.slice(5).trim())
    : [body];
  for (const chunk of chunks) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(chunk);
    } catch {
      continue;
    }
    for (const message of Array.isArray(parsed) ? parsed : [parsed]) {
      if ((message as RpcMessage | null)?.id === id) return message as RpcMessage;
    }
  }
  return undefined;
}

function callsTool(body: Buffer): boolean {
  try {
    const parsed: unknown = JSON.parse(body.toString("utf8"));
    return (Array.isArray(parsed) ? parsed : [parsed]).some((m) => (m as { method?: unknown } | null)?.method === "tools/call");
  } catch {
    return false;
  }
}

function listsTools(body: Buffer): boolean {
  try {
    const parsed: unknown = JSON.parse(body.toString("utf8"));
    return (Array.isArray(parsed) ? parsed : [parsed]).some((m) => (m as { method?: unknown } | null)?.method === "tools/list");
  } catch {
    return false;
  }
}

/** A JSON or event-stream body with every tools list in it cut down to AGENT_TOOLS. */
function onlyAgentTools(body: string, type: string): string {
  const filter = (chunk: string): string => {
    let parsed: unknown;
    try {
      parsed = JSON.parse(chunk);
    } catch {
      return chunk;
    }
    for (const m of (Array.isArray(parsed) ? parsed : [parsed]) as { result?: { tools?: unknown } }[]) {
      const tools = m?.result?.tools;
      if (Array.isArray(tools) && m.result) m.result.tools = tools.filter((t) => AGENT_TOOLS.has((t as { name?: string } | null)?.name ?? ""));
    }
    return JSON.stringify(parsed);
  };
  if (!type.includes("text/event-stream")) return filter(body);
  return body.replace(/^data:(.*)$/gm, (_line, data: string) => `data: ${filter(data.trim())}`);
}

/** A JSON-RPC answer to each tool call in `body`: an error result with `reason`, as the agent's tool output. */
function refuseCalls(body: Buffer, reason: string): unknown {
  const parsed: unknown = JSON.parse(body.toString("utf8"));
  const messages = (Array.isArray(parsed) ? parsed : [parsed]) as { id?: unknown; method?: unknown }[];
  const answers = messages
    .filter((m) => m.id !== undefined)
    .map((m) =>
      m.method === "tools/call"
        ? { jsonrpc: "2.0", id: m.id, result: { content: [{ type: "text", text: reason }], isError: true } }
        : { jsonrpc: "2.0", id: m.id, error: { code: -32000, message: reason } },
    );
  return Array.isArray(parsed) ? answers : answers[0];
}

function header(req: IncomingMessage, name: string): string | null {
  const value = req.headers[name];
  return typeof value === "string" && value !== "" ? value : null;
}

async function readBody(req: IncomingMessage): Promise<Buffer> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) chunks.push(chunk as Buffer);
  return Buffer.concat(chunks);
}
