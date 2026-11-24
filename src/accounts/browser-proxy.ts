// The browser proxy: the Playwright MCP endpoint the agent harness uses. Every request
// is passed through to Playwright MCP, and every answer comes
// back with the vault's passwords replaced by <secret>. Playwright's page snapshots
// show the value of every text field, password fields included, so without this the
// agent would read a password in the first snapshot after fill_password.
//
// Playwright MCP answers an action with a link to a snapshot file, which would hold the
// passwords in plain text and which the agent cannot read. So the launcher starts it with
// --snapshot-mode none, and the proxy takes snapshots itself (an asked-for snapshot comes
// back inline and writes no file): one before every acting call, for the guards to judge by,
// and one after it, which it gives the agent redacted, as what changed on the page. The
// arguments that name a file to write are refused: they would put a page, passwords
// included, where browser_file_upload could send it.
//
// Screenshots cannot be redacted, so none is taken while the page shows a vault password
// or a human check (human-check.ts). The agent's calls run one after another, so no check
// is made on a page another call is changing.
//
// The proxy also remembers the browser session the agent works in, so fill_password
// can press keys in that session (its tab, its focused field) without the agent ever
// holding the password. Applications run one at a time (next_application), so the
// session that called a tool last is the applying agent's.
//
// While the user holds a tab (Resolve in the review UI, issue #24) or after the run was
// stopped, the hold check answers every tool call itself and nothing reaches the
// browser: Playwright MCP acts on the current tab, which is then the user's. It comes before
// the job-board guard (#26) and also covers the pipeline's own calls (fill_password).
//
// Not covered: an agent told by a page to read a password field and transform it (say,
// reverse it) in browser_evaluate would get past the replacement. The browser has no
// access to the vault, and get_verification only reads the dedicated mailbox.

import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";

import type { BrowserGuard } from "../boards/guard.ts";
import { NO_FOCUS_KEEPER, type FocusKeeper } from "./focus.ts";
import { CHECK_PROBE, HAND_OVER, humanCheckRefusal } from "./human-check.ts";
import { failureHint, pageView, readView } from "./page-view.ts";
import { NO_PAGE, readPage, type Page } from "./page.ts";
import { parseTabs, PlaywrightTabs, type Tab } from "../review/tabs.ts";
import { pageRequestRefusal } from "../pipeline/loopback.ts";
import { AccountsError } from "./vault.ts";

export const SECRET_PLACEHOLDER = "<secret>";

/**
 * The Playwright MCP 0.0.86 tools the agent may use through the proxy (defence in depth next to the
 * Hermes profile's exclude list). Left out on purpose: browser_evaluate, browser_run_code(_unsafe)
 * and browser_install (a page script reads a password field back past the redaction, or acts past
 * the job-board guard); browser_drop (drops files or data onto the page, past the guard's upload
 * rule); browser_close (closes every tab, the ones left for the user too; browser_tabs closes
 * one); browser_network_requests and browser_network_request (raw request bodies and headers, where
 * a form-encoded password no longer matches the redaction); and any tool a newer Playwright adds,
 * until someone has reviewed it. The pipeline's own callTool is not limited by this list.
 */
export const AGENT_TOOLS: ReadonlySet<string> = new Set([
  "browser_resize", "browser_console_messages", "browser_handle_dialog", "browser_emulate_media",
  "browser_file_upload", "browser_find", "browser_fill_form", "browser_press_key", "browser_type", "browser_navigate",
  "browser_navigate_back", "browser_take_screenshot", "browser_snapshot", "browser_click", "browser_drag",
  "browser_hover", "browser_select_option", "browser_tabs", "browser_wait_for",
]);

/** How long one browser call may take: under the 120 s Hermes waits. */
const CALL_TIMEOUT_MS = 110_000;

/** Arguments the agent may not give, and why. */
const REFUSED_ARGS: Record<string, string> = {
  filename: "filename writes a file, and the agent writes none: call the tool without it and the answer comes back to you",
  isolatedContext: "a tab in an isolated context has none of the browser's logins and the review UI cannot find it: open a normal tab",
};

/** Calls judged on the page as it is at that moment, so it is read first. */
const JUDGED = new Set([
  "browser_click", "browser_type", "browser_fill_form", "browser_press_key", "browser_select_option", "browser_file_upload",
  "browser_drag", "browser_hover", "browser_handle_dialog", "browser_take_screenshot",
]);
/** The two calls that answer an open file chooser or dialog, during which no page can be read. */
const ANSWERS_MODAL = new Set(["browser_file_upload", "browser_handle_dialog"]);
/** Calls answered with the page they led to. */
const SHOWS_PAGE = new Set([
  "browser_click", "browser_type", "browser_fill_form", "browser_press_key", "browser_select_option", "browser_file_upload",
  "browser_drag", "browser_hover", "browser_handle_dialog", "browser_navigate", "browser_navigate_back", "browser_wait_for",
  "browser_tabs",
]);

/** Calls that open or switch to a page, which is then always shown whole. */
const OPENS_PAGE = new Set(["browser_navigate", "browser_navigate_back", "browser_tabs"]);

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

/** What the proxy keeps per agent session. */
interface Seen {
  /** The page as last read: what a call answering a file chooser is judged by. */
  page: Page;
  /** The page as the agent was last shown it: what changes are told against. */
  shown: Page | null;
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
  readonly #seen = new Map<string, Seen>();
  /** The agent's calls, one after another. */
  #queue: Promise<unknown> = Promise.resolve();

  /**
   * `upstream` is Playwright MCP's origin (http://browser:8931); `secrets` lists the
   * passwords to remove; `guard` refuses calls the job-board rules forbid (src/boards/guard.ts);
   * `hold` returns why agents may not use the browser at all now (The user holds a tab, the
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
    let called: Called;
    try {
      called = await this.#call(session, name, args, AbortSignal.timeout(60_000));
    } catch {
      throw new AccountsError("The browser could not be reached.");
    }
    // Never quote the answer in an error: a key press's answer names the key.
    if (called.status !== 200) throw new AccountsError(`The browser answered ${name} with HTTP ${called.status}.`);
    const message = called.message;
    if (!message) throw new AccountsError(`The browser gave no answer to ${name}.`);
    if (message.error) throw new AccountsError(`The browser refused ${name}.`);
    const content = message.result?.content ?? [];
    const text = textOf(message);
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
    let messages: RpcRequest[] = [];
    if (body && body.length > 0) {
      try {
        const parsed: unknown = JSON.parse(body.toString("utf8"));
        messages = (Array.isArray(parsed) ? parsed : [parsed]) as RpcRequest[];
      } catch {
        res.writeHead(400, { "content-type": "text/plain" }).end("Not JSON: the browser proxy passes on only what it can check.");
        return;
      }
    }
    const calls = messages.filter((m) => m?.method === "tools/call");
    if (calls.length > 0) {
      if (sessionId) this.#session = { id: sessionId, path: path.split("?")[0] ?? "/", protocolVersion: header(req, "mcp-protocol-version") };
      const call = calls[0] as RpcRequest;
      // A batch would change the page between the check and the call it was made for.
      if (messages.length > 1 || !sessionId) return refuse(res, messages, "Refused by the autopilot: browser tools are called one at a time, in an MCP session.");
      const session = this.#session as Session;
      const refusal = beforeReading(call);
      if (refusal) return refuse(res, messages, refusal);
      const run = this.#queue.then(() =>
        // A tool call can bring Chrome to the front (its launch, a tab brought forward): the
        // focus goes back to the app the user was in (focus.ts).
        this.#focus.around(() => this.#agentCall(res, session, call)),
      );
      this.#queue = run.catch(() => undefined);
      return run;
    }
    if (method === "DELETE" && sessionId) {
      this.#seen.delete(sessionId);
      if (this.#session?.id === sessionId) this.#session = null;
    }
    return this.#forward(res, method, path, headers, body);
  }

  /** One tool call of the agent: judged on the page as it is, passed on, and answered with the page it led to. */
  async #agentCall(res: ServerResponse, session: Session, request: RpcRequest): Promise<void> {
    // The user may have taken the browser while this call waited its turn.
    const blocked = this.#hold();
    if (blocked) return refuse(res, [request], blocked);
    const name = request.params?.name as string;
    const args = argsOf(request);
    const secrets = await this.#secrets();
    let seen = this.#seen.get(session.id);
    if (!seen) this.#seen.set(session.id, (seen = { page: NO_PAGE, shown: null }));

    if (JUDGED.has(name)) {
      const read = await this.#readPage(session, secrets);
      // A session the browser no longer knows: the client has to be told so, to open a new one.
      if (read.status !== 200) {
        res.writeHead(read.status, { "content-type": "text/plain" }).end("The browser did not take the call.");
        return;
      }
      if (read.page) seen.page = read.page;
      else if (!ANSWERS_MODAL.has(name)) {
        return refuse(res, [request], `Refused by the autopilot: the page could not be read, so ${name} was not done. ${read.text}`.trim());
      }
      if (name === "browser_take_screenshot" && read.hasSecret) {
        return refuse(res, [request], "Refused by the autopilot: no screenshot while the page holds a password, which a picture would show. Use browser_snapshot, which has it redacted.");
      }
    }
    const refusal = this.#guard?.(name, args, seen.page) ?? humanCheckRefusal(name, args, seen.page);
    if (refusal) return refuse(res, [request], refusal);
    if (name === "browser_take_screenshot") {
      const probe = await this.#call(session, "browser_evaluate", { function: CHECK_PROBE });
      const result = textOf(probe.message);
      if (probe.message?.result?.isError === true || !/AUTOPILOT_CHECK_(shown|none)/.test(result)) {
        return refuse(res, [request], "Refused by the autopilot: the page could not be checked for a CAPTCHA, so no screenshot was taken. Use browser_snapshot.");
      }
      if (result.includes("AUTOPILOT_CHECK_shown")) {
        return refuse(res, [request], `Refused by the autopilot: no screenshot while a human check is on the page. ${HAND_OVER}`);
      }
    }

    const called = await this.#call(session, name, args);
    if (called.status !== 200) {
      res.writeHead(called.status, { "content-type": "text/plain" }).end("The browser did not take the call.");
      return;
    }
    if (!called.message?.result) return refuse(res, [request], `The browser gave no answer to ${name}.`);
    const isError = called.message.result.isError === true;
    // Redacted before anything is cut: half a password would no longer match.
    let text = redact(textOf(called.message), secrets);
    let current: Page | null = null;
    if (SHOWS_PAGE.has(name) && !(name === "browser_tabs" && args["action"] === "list")) {
      const after = await this.#readPage(session, secrets);
      const hint = isError ? failureHint(text) : null;
      if (hint) text = `${text}\n${hint}`;
      // None while a file chooser or dialog is open: the tool's own answer names it.
      if (after.page) {
        current = after.page;
        text = `${name === "browser_tabs" ? text : withoutPageSections(text)}\n${pageView(OPENS_PAGE.has(name) ? null : seen.shown, current)}`.trim();
        seen.page = seen.shown = current;
      } else if (after.text) {
        text = `${text}\n${after.text}`.trim();
      }
    } else if (name === "browser_snapshot") {
      const whole = args["target"] === undefined && args["depth"] === undefined;
      current = isError ? null : readPage(text);
      if (current && whole) seen.page = seen.shown = current;
      text = readView(text);
    } else {
      text = readView(text);
    }
    if (current?.humanCheck) text = `### Human check\n${HAND_OVER}\n${text}`;
    const content: { type: string; [key: string]: unknown }[] = [{ type: "text", text }];
    if (name === "browser_take_screenshot") content.push(...(called.message.result.content ?? []).filter((c) => c.type === "image"));
    answer(res, { jsonrpc: "2.0", id: request.id, result: { content, isError } });
  }

  /** The page the session's tab shows now, redacted; no page while a file chooser or dialog is open. */
  async #readPage(session: Session, secrets: string[]): Promise<{ status: number; page: Page | null; text: string; hasSecret: boolean }> {
    const { status, message } = await this.#call(session, "browser_snapshot", {});
    const raw = textOf(message);
    const text = redact(raw, secrets);
    const page = message?.result && message.result.isError !== true ? readPage(text) : null;
    return { status, page, text: page ? "" : text.slice(0, 2_000), hasSecret: secrets.some((s) => s.length > 0 && raw.includes(s)) };
  }

  async #call(session: Session, name: string, args: Record<string, unknown>, signal?: AbortSignal): Promise<Called> {
    const id = `autopilot-${++this.#calls}`;
    const headers: Record<string, string> = {
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
      "mcp-session-id": session.id,
    };
    if (session.protocolVersion) headers["mcp-protocol-version"] = session.protocolVersion;
    const res = await fetch(`${this.#upstream}${session.path}`, {
      method: "POST",
      headers,
      body: JSON.stringify({ jsonrpc: "2.0", id, method: "tools/call", params: { name, arguments: args } }),
      // A browser that never answers must not hold up every later call.
      signal: signal ?? AbortSignal.timeout(CALL_TIMEOUT_MS),
    });
    const body = await res.text();
    return { status: res.status, message: res.ok ? findResponse(body, res.headers.get("content-type") ?? "", id) : undefined };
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
      await this.#stream(upstream.body, res);
      return;
    }
    const text = redact(await upstream.text(), await this.#secrets());
    res.writeHead(upstream.status, { ...out, "content-length": String(Buffer.byteLength(text)) }).end(text);
  }

  /**
   * Passes an event stream on with the passwords replaced. A password split across two
   * chunks is caught by holding back the last (longest password − 1) characters until
   * the next chunk, except at the end of an event, where nothing is pending.
   */
  async #stream(body: ReadableStream<Uint8Array>, res: ServerResponse): Promise<void> {
    const decoder = new TextDecoder();
    let pending = "";
    const reader = body.getReader();
    res.on("close", () => void reader.cancel().catch(() => undefined));
    for (;;) {
      const { done, value } = await reader.read();
      const secrets = await this.#secrets();
      pending = redact(pending + (done ? decoder.decode() : decoder.decode(value, { stream: true })), secrets);
      if (done) {
        res.end(pending);
        return;
      }
      const hold = /\r?\n\r?\n$/.test(pending) ? 0 : Math.max(0, ...secrets.map((s) => s.length - 1));
      const cut = Math.max(0, pending.length - hold);
      if (cut > 0) {
        res.write(pending.slice(0, cut));
      }
      pending = pending.slice(cut);
    }
  }

}

/** `text` with every secret replaced by the placeholder, longest first. */
export function redact(text: string, secrets: string[]): string {
  let out = text;
  for (const secret of [...secrets].filter((s) => s.length > 0).sort((a, b) => b.length - a.length)) {
    out = out.replaceAll(secret, SECRET_PLACEHOLDER);
  }
  return out;
}

interface RpcRequest {
  id?: unknown;
  method?: unknown;
  params?: { name?: unknown; arguments?: unknown };
}

interface Called {
  status: number;
  message: RpcMessage | undefined;
}

function argsOf(request: RpcRequest): Record<string, unknown> {
  const args = request.params?.arguments;
  return typeof args === "object" && args !== null && !Array.isArray(args) ? (args as Record<string, unknown>) : {};
}

/** Why a call is refused whatever the page shows, or null. */
function beforeReading(request: RpcRequest): string | null {
  const name = typeof request.params?.name === "string" ? request.params.name : "";
  if (!AGENT_TOOLS.has(name)) return NOT_ALLOWED(name);
  const args = argsOf(request);
  for (const [key, why] of Object.entries(REFUSED_ARGS)) {
    if (args[key] !== undefined) return `Refused by the autopilot: ${why}.`;
  }
  return null;
}

function textOf(message: RpcMessage | undefined): string {
  return (message?.result?.content ?? []).map((c) => (c.type === "text" && typeof c.text === "string" ? c.text : "")).filter(Boolean).join("\n");
}

/** An action's answer without its Page and Open tabs sections: the page shown after it has them. */
function withoutPageSections(text: string): string {
  return text.split(/^(?=### )/m).filter((section) => !/^### (Page|Open tabs)\r?\n/.test(section)).join("").trim();
}

function answer(res: ServerResponse, value: unknown): void {
  const text = JSON.stringify(value);
  res.writeHead(200, { "content-type": "application/json", "content-length": String(Buffer.byteLength(text)) }).end(text);
}

/** An error result with `reason` to each tool call in `messages`, as the agent's tool output. */
function refuse(res: ServerResponse, messages: RpcRequest[], reason: string): void {
  const answers = messages
    .filter((m) => m?.id !== undefined)
    .map((m) =>
      m.method === "tools/call"
        ? { jsonrpc: "2.0", id: m.id, result: { content: [{ type: "text", text: reason }], isError: true } }
        : { jsonrpc: "2.0", id: m.id, error: { code: -32000, message: reason } },
    );
  answer(res, answers.length === 1 ? answers[0] : answers);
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

interface ListedTool {
  name?: string;
  inputSchema?: { properties?: Record<string, unknown> };
}

/** A JSON or event-stream body with every tools list in it cut down to AGENT_TOOLS and the arguments the agent may give. */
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
      if (!Array.isArray(tools) || !m.result) continue;
      const allowed = (tools as ListedTool[]).filter((t) => AGENT_TOOLS.has(t?.name ?? ""));
      for (const tool of allowed) for (const arg of Object.keys(REFUSED_ARGS)) delete tool.inputSchema?.properties?.[arg];
      m.result.tools = allowed;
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
