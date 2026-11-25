// The dashboard chat (v2): the user drives the autopilot from the dashboard, talking to an
// agent that has the pipeline's tools and the browser's, the same two MCP servers a night
// uses. A turn goes one of two ways:
//
// - On this Mac: the agent CLI the user already has (Claude Code, Gemini CLI, Codex or
//   Hermes), started headless for each message through the same adapters a night uses
//   (agents.ts), its output turned into chat events as it arrives. Claude Code goes on with
//   its own session; the others are given the conversation so far with each message.
// - With an API key: the AI SDK calls the model itself (Anthropic, OpenAI, Google, or LISA
//   through the stack's proxy, which needs no key here) with the MCP servers' tools.
//
// One turn runs at a time. It runs on even when the page that sent it closes: the
// conversation, the answer so far and whether a turn is running are kept here, and the page
// reads them back. The conversation is saved in the services folder (chat.json, 0600).

import { spawn } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { createInterface } from "node:readline";
import type { ServerResponse } from "node:http";
import { randomUUID } from "node:crypto";

import {
  convertToModelMessages,
  createUIMessageStream,
  isStepCount,
  pipeUIMessageStreamToResponse,
  readUIMessageStream,
  streamText,
  type LanguageModel,
  type ToolSet,
  type UIMessage,
  type UIMessageStreamWriter,
} from "ai";
import { createAnthropic } from "@ai-sdk/anthropic";
import { createGoogleGenerativeAI } from "@ai-sdk/google";
import { createOpenAI } from "@ai-sdk/openai";
import { createOpenAICompatible } from "@ai-sdk/openai-compatible";
import { createMCPClient, type MCPClient } from "@ai-sdk/mcp";

import { AGENT_INFO, AGENT_KINDS, agentLaunch, isAgentKind, outputFormat, type AgentConnection, type AgentKind, type OutputFormat } from "./agents.ts";
import { KEY_PROVIDERS, isKeyProvider, type KeyProvider, type KeyStore } from "./keys.ts";
import { ReviewError } from "./morning.ts";
import { SERVER_INSTRUCTIONS } from "../pipeline/runbook.ts";

export const API_PROVIDERS = ["lisa", ...KEY_PROVIDERS] as const;
export type ApiProvider = (typeof API_PROVIDERS)[number];

export type ChatTarget = { via: "local"; agent: AgentKind; model: string | null } | { via: "api"; provider: ApiProvider; model: string };

export interface ChatConfig {
  /** chat.json and each agent's folder (agents/<kind>) go here: the launcher's runs/services. */
  servicesDir: string;
  /** The repository, where Hermes starts. */
  repo: string;
  hermesProfile: string;
  /** The command for an agent ("" for the usual one): the Settings override, or Hermes's. */
  command: (kind: AgentKind) => string;
  /** The agent Settings chose: a new conversation starts with it. */
  chosen: () => AgentKind;
  connection: () => AgentConnection | null;
  keys: KeyStore;
  /** LISA through the stack's proxy (http://127.0.0.1:port/v1), and its models; null when the stack did not say. */
  lisa: { url: string | null; models: string[] };
  /** For "installed?" checks. */
  path: string | undefined;
  onPath: (command: string, path: string | undefined) => boolean;
  /** Provider model lists (tests replace it). */
  fetch?: typeof fetch;
}

export interface ChatView {
  messages: UIMessage[];
  target: ChatTarget;
  busy: boolean;
  /** The answer being written, while a turn runs. */
  partial: UIMessage | null;
}

export interface ChatModel {
  id: string;
  label: string;
}

export interface ChatChoice {
  via: "local" | "api";
  /** The agent kind (local) or the provider (api). */
  id: string;
  label: string;
  /** Installed (local), or a key is set / the stack names LISA (api). */
  ready: boolean;
  note: string;
  /** The agent's own default comes first for local agents (id ""). */
  models: ChatModel[];
}

export interface ChatOptions {
  choices: ChatChoice[];
}

interface Saved {
  messages: UIMessage[];
  target: ChatTarget | null;
  /** Claude Code's session and how many messages it has seen, so a turn goes on with it only when nothing came between. */
  claude: { session: string; upTo: number } | null;
}

/** What the pipeline notes as the calling agent for the API path. */
export const CHAT_CLIENT_NAME = "job-autopilot-dashboard";

const PROVIDER_LABEL: Record<ApiProvider, string> = { lisa: "LISA", anthropic: "Anthropic", openai: "OpenAI", google: "Google" };

/** Models each CLI takes with its model flag; the CLI's own default is always offered first. */
const LOCAL_MODELS: Record<AgentKind, ChatModel[]> = {
  hermes: [],
  claude: [
    { id: "opus", label: "Opus" },
    { id: "sonnet", label: "Sonnet" },
    { id: "haiku", label: "Haiku" },
  ],
  gemini: [
    { id: "gemini-2.5-pro", label: "Gemini 2.5 Pro" },
    { id: "gemini-2.5-flash", label: "Gemini 2.5 Flash" },
  ],
  codex: [],
};

const SYSTEM = [
  "You are the job autopilot's assistant in its dashboard, talking with the user, who owns this autopilot.",
  "You have the pipeline's tools (the job_autopilot server) and the browser's. Use them to answer from the real state: runs, jobs, flags, the tracker.",
  "Start, pause or stop a run, or apply to a job, only when the user asks you to. Before a night's work, read the runbook with get_runbook and follow it.",
  "Answer briefly and plainly.",
  "",
  SERVER_INSTRUCTIONS,
].join("\n");

const MAX_TEXT = 20_000;
const MODEL_CACHE_MS = 10 * 60_000;

export class DashboardChat {
  readonly #cfg: ChatConfig;
  readonly #file: string;
  #saved: Saved;
  #turn: { stop: () => void; partial: UIMessage | null } | null = null;
  readonly #models = new Map<KeyProvider, { at: number; models: ChatModel[]; error: string | null }>();

  constructor(cfg: ChatConfig) {
    this.#cfg = cfg;
    this.#file = join(cfg.servicesDir, "chat.json");
    this.#saved = load(this.#file);
  }

  view(): ChatView {
    return {
      messages: this.#saved.messages,
      target: this.#saved.target ?? { via: "local", agent: this.#cfg.chosen(), model: null },
      busy: this.#turn !== null,
      partial: this.#turn?.partial ?? null,
    };
  }

  async options(): Promise<ChatOptions> {
    const local: ChatChoice[] = AGENT_KINDS.map((kind) => ({
      via: "local",
      id: kind,
      label: AGENT_INFO[kind].label,
      ready: this.#cfg.onPath(this.#cfg.command(kind) || AGENT_INFO[kind].command, this.#cfg.path),
      note: kind === "hermes" ? "On LISA with the job-autopilot profile." : `Your ${AGENT_INFO[kind].label} login on this Mac.`,
      models: [{ id: "", label: "Its default" }, ...LOCAL_MODELS[kind]],
    }));
    const lisa: ChatChoice = {
      via: "api",
      id: "lisa",
      label: "LISA",
      ready: this.#cfg.lisa.url !== null && this.#cfg.lisa.models.length > 0,
      note: this.#cfg.lisa.url ? "Through the stack's LISA proxy; no key needed." : "Start the stack to use LISA here.",
      models: this.#cfg.lisa.models.map((m) => ({ id: m, label: m })),
    };
    const keyed = await Promise.all(
      KEY_PROVIDERS.map(async (provider): Promise<ChatChoice> => {
        const key = this.#cfg.keys.get(provider);
        const listed = key ? await this.#listModels(provider, key) : null;
        return {
          via: "api",
          id: provider,
          label: PROVIDER_LABEL[provider],
          ready: key !== null,
          note: !key ? "Add an API key in Settings to use it." : listed?.error ? `Could not list the models: ${listed.error}` : "With your API key.",
          models: listed?.models ?? [],
        };
      }),
    );
    return { choices: [...local, lisa, ...keyed] };
  }

  /** The API keys: whether each is set, never the key. */
  keys(): { providers: { provider: KeyProvider; label: string; set: boolean }[] } {
    return { providers: KEY_PROVIDERS.map((p) => ({ provider: p, label: PROVIDER_LABEL[p], set: this.#cfg.keys.get(p) !== null })) };
  }

  setKey(provider: unknown, key: unknown): ReturnType<DashboardChat["keys"]> {
    if (!isKeyProvider(provider)) throw new ReviewError(400, `provider is one of ${KEY_PROVIDERS.join(", ")}.`);
    if (key === null) this.#cfg.keys.remove(provider);
    else if (typeof key === "string") this.#cfg.keys.set(provider, key.trim());
    else throw new ReviewError(400, "key is text, or null to remove it.");
    this.#models.delete(provider);
    return this.keys();
  }

  stop(): { stopped: boolean } {
    if (!this.#turn) return { stopped: false };
    this.#turn.stop();
    return { stopped: true };
  }

  reset(): ChatView {
    if (this.#turn) throw new ReviewError(409, "The chat is still answering; stop it first.");
    this.#saved = { messages: [], target: this.#saved.target, claude: null };
    this.#save();
    return this.view();
  }

  /** Runs one turn for `body` ({message, target}) and streams it to `res` as a UI message stream. */
  async send(body: Record<string, unknown>, res: ServerResponse): Promise<void> {
    if (this.#turn) throw new ReviewError(409, "The chat is still answering; stop it first.");
    const text = userText(body["message"]);
    const target = body["target"] === undefined ? this.view().target : parseTarget(body["target"]);
    this.#check(target);
    const incoming = body["message"] as { id?: unknown };
    const user: UIMessage = { id: typeof incoming.id === "string" && incoming.id.length <= 100 ? incoming.id : randomUUID(), role: "user", parts: [{ type: "text", text }] };
    const history = this.#saved.messages;
    const messages = [...history, user];
    this.#saved.target = target;
    this.#saved.messages = messages;
    this.#save();

    const abort = new AbortController();
    let session: string | null = null;
    const stream = createUIMessageStream({
      originalMessages: messages,
      execute: async ({ writer }) => {
        if (target.via === "api") await this.#api(writer, target, messages, abort.signal);
        else session = await this.#local(writer, target, history, text, abort.signal);
      },
      onError: (error) => (error instanceof Error ? error.message : String(error)),
    });
    const [toPage, toKeep] = stream.tee();
    const turn: { stop: () => void; partial: UIMessage | null } = { stop: () => abort.abort(), partial: null };
    this.#turn = turn;

    void (async () => {
      try {
        for await (const message of readUIMessageStream({ stream: toKeep, onError: () => {} })) turn.partial = message;
      } catch {
        // What arrived so far is kept below.
      } finally {
        const answer = turn.partial;
        this.#saved.messages = answer ? [...messages, answer] : messages;
        if (target.via === "local" && target.agent === "claude") {
          this.#saved.claude = session ? { session, upTo: this.#saved.messages.length } : null;
        }
        this.#save();
        this.#turn = null;
      }
    })();

    await pipeUIMessageStreamToResponse({ response: res, stream: toPage });
  }

  #check(target: ChatTarget): void {
    if (target.via === "local") {
      const command = this.#cfg.command(target.agent) || AGENT_INFO[target.agent].command;
      if (!this.#cfg.onPath(command, this.#cfg.path)) throw new ReviewError(409, `${AGENT_INFO[target.agent].label} is not installed on this Mac (${command} is not on PATH).`);
      return;
    }
    if (target.provider === "lisa") {
      if (!this.#cfg.lisa.url) throw new ReviewError(409, "LISA is reached through the stack's proxy; start the stack first.");
    } else if (this.#cfg.keys.get(target.provider) === null) {
      throw new ReviewError(409, `Add a ${PROVIDER_LABEL[target.provider]} API key in Settings first.`);
    }
  }

  async #api(writer: UIMessageStreamWriter, target: Extract<ChatTarget, { via: "api" }>, messages: UIMessage[], signal: AbortSignal): Promise<void> {
    const c = this.#cfg.connection();
    if (!c) throw new Error("The pipeline is not reachable from here; start the stack with scripts/autopilot.sh up first.");
    const clients: MCPClient[] = [];
    try {
      const pipeline = await createMCPClient({
        transport: { type: "http", url: c.pipelineUrl, headers: { Authorization: `Bearer ${c.token}` } },
        clientName: CHAT_CLIENT_NAME,
      });
      clients.push(pipeline);
      let tools: ToolSet = await pipeline.tools();
      let system = SYSTEM;
      try {
        const browser = await createMCPClient({ transport: { type: "http", url: c.browserUrl }, clientName: CHAT_CLIENT_NAME });
        clients.push(browser);
        tools = { ...tools, ...(await browser.tools()) };
      } catch {
        system += "\n\nThe browser is not reachable right now: you have only the pipeline's tools.";
      }
      const result = streamText({
        model: this.#model(target),
        system,
        messages: await convertToModelMessages(messages, { tools, ignoreIncompleteToolCalls: true }),
        tools,
        stopWhen: isStepCount(300),
        abortSignal: signal,
      });
      writer.merge(result.toUIMessageStream({ sendReasoning: true }));
      await result.consumeStream();
    } finally {
      await Promise.all(clients.map((client) => client.close().catch(() => {})));
    }
  }

  #model(target: Extract<ChatTarget, { via: "api" }>): LanguageModel {
    if (target.provider === "lisa") {
      return createOpenAICompatible({ name: "lisa", baseURL: this.#cfg.lisa.url ?? "" }).chatModel(target.model);
    }
    const apiKey = this.#cfg.keys.get(target.provider) ?? "";
    switch (target.provider) {
      case "anthropic":
        return createAnthropic({ apiKey })(target.model);
      case "openai":
        return createOpenAI({ apiKey })(target.model);
      case "google":
        return createGoogleGenerativeAI({ apiKey })(target.model);
    }
  }

  /** Runs the turn in the agent CLI; returns Claude Code's session id when it gave one. */
  async #local(writer: UIMessageStreamWriter, target: Extract<ChatTarget, { via: "local" }>, history: UIMessage[], text: string, signal: AbortSignal): Promise<string | null> {
    const kind = target.agent;
    const saved = this.#saved.claude;
    const resume = kind === "claude" && saved && saved.upTo === history.length ? saved.session : null;
    const prompt = resume || history.length === 0 ? text : transcript(history) + text;
    const launch = agentLaunch(
      {
        kind,
        command: this.#cfg.command(kind),
        hermesProfile: this.#cfg.hermesProfile,
        repo: this.#cfg.repo,
        dir: join(this.#cfg.servicesDir, "agents", kind),
        connection: this.#cfg.connection(),
      },
      prompt,
      { stream: true, resume, model: target.model },
    );
    const out = new ChunkWriter(writer);
    out.start();
    const child = spawn(launch.command, launch.args, { cwd: launch.cwd, env: { ...process.env, ...launch.env }, stdio: ["ignore", "pipe", "pipe"] });
    const stop = () => {
      child.kill("SIGTERM");
      setTimeout(() => child.kill("SIGKILL"), 5_000).unref();
    };
    signal.addEventListener("abort", stop, { once: true });
    let stderr = "";
    child.stderr.on("data", (chunk: Buffer) => {
      stderr = (stderr + chunk.toString("utf8")).slice(-2_000);
    });
    const format = outputFormat(kind);
    if (format === "text") child.stdout.on("data", (chunk: Buffer) => out.text(chunk.toString("utf8"), true));
    else createInterface({ input: child.stdout }).on("line", parser(format, out));
    const code = await new Promise<number | null>((resolve) => {
      child.on("error", (error) => {
        stderr += error.message;
        resolve(-1);
      });
      child.on("close", (exit) => resolve(exit));
    });
    signal.removeEventListener("abort", stop);
    out.close();
    if (signal.aborted) {
      writer.write({ type: "abort", reason: "Stopped from the dashboard." });
      return out.session;
    }
    if (code !== 0) {
      const tail = stderr.trim().split("\n").slice(-4).join("\n");
      writer.write({ type: "error", errorText: `${AGENT_INFO[kind].label} stopped (exit code ${code}).${tail ? ` ${tail}` : ""}` });
    }
    if (out.failure) writer.write({ type: "error", errorText: out.failure });
    writer.write({ type: "finish" });
    return out.session;
  }

  async #listModels(provider: KeyProvider, key: string): Promise<{ models: ChatModel[]; error: string | null }> {
    const cached = this.#models.get(provider);
    if (cached && Date.now() - cached.at < MODEL_CACHE_MS) return cached;
    const f = this.#cfg.fetch ?? fetch;
    let entry: { at: number; models: ChatModel[]; error: string | null };
    try {
      entry = { at: Date.now(), models: await listModels(f, provider, key), error: null };
    } catch (error) {
      entry = { at: Date.now(), models: [], error: error instanceof Error ? error.message : String(error) };
    }
    this.#models.set(provider, entry);
    return entry;
  }

  #save(): void {
    mkdirSync(dirname(this.#file), { recursive: true });
    writeFileSync(this.#file, JSON.stringify(this.#saved), { mode: 0o600 });
    chmodSync(this.#file, 0o600);
  }
}

/** Writes an agent's output as UI message chunks: text and reasoning blocks, tool calls and results. */
class ChunkWriter {
  readonly #writer: UIMessageStreamWriter;
  #open: { kind: "text" | "reasoning"; id: string } | null = null;
  #n = 0;
  session: string | null = null;
  failure: string | null = null;

  constructor(writer: UIMessageStreamWriter) {
    this.#writer = writer;
  }

  start(): void {
    this.#writer.write({ type: "start" });
  }

  /** `streaming` keeps the block open for more (plain text output arriving in pieces). */
  text(delta: string, streaming = false): void {
    this.#block("text", delta, streaming);
  }

  reasoning(delta: string): void {
    this.#block("reasoning", delta, false);
  }

  toolCall(id: string, name: string, input: unknown): void {
    this.close();
    this.#writer.write({ type: "tool-input-available", toolCallId: id, toolName: name, input: input ?? {}, dynamic: true });
  }

  toolResult(id: string, output: unknown, isError: boolean): void {
    this.close();
    if (isError) this.#writer.write({ type: "tool-output-error", toolCallId: id, errorText: clip(asText(output)), dynamic: true });
    else this.#writer.write({ type: "tool-output-available", toolCallId: id, output: clip(asText(output)), dynamic: true });
  }

  close(): void {
    const open = this.#open;
    if (!open) return;
    this.#writer.write(open.kind === "text" ? { type: "text-end", id: open.id } : { type: "reasoning-end", id: open.id });
    this.#open = null;
  }

  #block(kind: "text" | "reasoning", delta: string, streaming: boolean): void {
    if (delta === "") return;
    if (this.#open?.kind !== kind) {
      this.close();
      const id = `${kind}-${++this.#n}`;
      this.#writer.write(kind === "text" ? { type: "text-start", id } : { type: "reasoning-start", id });
      this.#open = { kind, id };
    }
    const id = this.#open.id;
    this.#writer.write(kind === "text" ? { type: "text-delta", id, delta } : { type: "reasoning-delta", id, delta });
    if (!streaming) this.close();
  }
}

type Json = Record<string, unknown>;

/** A line parser for a CLI's machine-readable output. */
function parser(format: OutputFormat, out: ChunkWriter): (line: string) => void {
  const handle = format === "claude-stream" ? claudeEvent : codexEvent;
  return (line) => {
    const trimmed = line.trim();
    if (!trimmed.startsWith("{")) return;
    let event: Json;
    try {
      event = JSON.parse(trimmed) as Json;
    } catch {
      return;
    }
    handle(event, out);
  };
}

/** Claude Code's --output-format stream-json: whole content blocks per assistant message. */
function claudeEvent(event: Json, out: ChunkWriter): void {
  if (typeof event["session_id"] === "string") out.session = event["session_id"];
  const type = event["type"];
  const content = ((event["message"] as Json | undefined)?.["content"] ?? []) as Json[];
  if (type === "assistant" && Array.isArray(content)) {
    for (const block of content) {
      if (block["type"] === "text") out.text(String(block["text"] ?? ""));
      else if (block["type"] === "thinking") out.reasoning(String(block["thinking"] ?? ""));
      else if (block["type"] === "tool_use") out.toolCall(String(block["id"]), toolName(String(block["name"] ?? "tool")), block["input"]);
    }
  } else if (type === "user" && Array.isArray(content)) {
    for (const block of content) {
      if (block["type"] === "tool_result") out.toolResult(String(block["tool_use_id"]), block["content"], block["is_error"] === true);
    }
  } else if (type === "result" && event["is_error"] === true) {
    out.failure = typeof event["result"] === "string" && event["result"] ? event["result"] : `Claude Code ended with ${String(event["subtype"] ?? "an error")}.`;
  }
}

/** Codex's exec --json: thread and item events. */
function codexEvent(event: Json, out: ChunkWriter): void {
  const type = event["type"];
  const item = (event["item"] ?? {}) as Json;
  const id = String(item["id"] ?? "");
  if (type === "item.started" && item["type"] === "mcp_tool_call") {
    out.toolCall(id, String(item["tool"] ?? "tool"), item["arguments"]);
  } else if (type === "item.started" && item["type"] === "command_execution") {
    out.toolCall(id, "shell", { command: item["command"] });
  } else if (type === "item.completed") {
    if (item["type"] === "agent_message") out.text(String(item["text"] ?? ""));
    else if (item["type"] === "reasoning") out.reasoning(String(item["text"] ?? ""));
    else if (item["type"] === "mcp_tool_call") out.toolResult(id, item["error"] ?? item["result"], item["status"] === "failed" || item["error"] != null);
    else if (item["type"] === "command_execution") out.toolResult(id, item["aggregated_output"], item["status"] === "failed");
  } else if (type === "turn.failed") {
    out.failure = String(((event["error"] ?? {}) as Json)["message"] ?? "Codex's turn failed.");
  } else if (type === "error") {
    out.failure = String(event["message"] ?? "Codex failed.");
  }
}

/** mcp__job_autopilot__start_run reads start_run. */
function toolName(name: string): string {
  const m = /^mcp__.+?__(.+)$/.exec(name);
  return m?.[1] ?? name;
}

function asText(value: unknown): string {
  if (typeof value === "string") return value;
  if (Array.isArray(value)) {
    return value
      .map((part) => (typeof part === "object" && part !== null && (part as Json)["type"] === "text" ? String((part as Json)["text"]) : typeof part === "string" ? part : "[image]"))
      .join("\n");
  }
  if (typeof value === "object" && value !== null && Array.isArray((value as Json)["content"])) return asText((value as Json)["content"]);
  return value === undefined || value === null ? "" : JSON.stringify(value);
}

function clip(text: string): string {
  return text.length > 6_000 ? `${text.slice(0, 6_000)}\n… (${text.length - 6_000} more characters)` : text;
}

/** The conversation so far, for an agent that cannot go on with its own session. */
function transcript(history: UIMessage[]): string {
  let lines = history.slice(-16).map((m) => `${m.role === "user" ? "User" : "You"}: ${messageText(m)}`);
  while (lines.join("\n\n").length > 12_000 && lines.length > 1) lines = lines.slice(1);
  return `This continues a conversation in the job-autopilot dashboard. Earlier in it:\n\n${lines.join("\n\n")}\n\nThe user's new message:\n`;
}

function messageText(m: UIMessage): string {
  return m.parts
    .map((p) => (p.type === "text" ? p.text : p.type === "dynamic-tool" ? `[used ${p.toolName}]` : ""))
    .filter(Boolean)
    .join("\n");
}

function userText(message: unknown): string {
  if (typeof message !== "object" || message === null) throw new ReviewError(400, "message is a chat message.");
  const parts = (message as Json)["parts"];
  if (!Array.isArray(parts)) throw new ReviewError(400, "message has parts.");
  const text = parts
    .filter((p): p is Json => typeof p === "object" && p !== null && (p as Json)["type"] === "text")
    .map((p) => String(p["text"] ?? ""))
    .join("\n")
    .trim();
  if (text === "") throw new ReviewError(400, "The message is empty.");
  if (text.length > MAX_TEXT) throw new ReviewError(400, `A message is at most ${MAX_TEXT} characters.`);
  return text;
}

export function parseTarget(value: unknown): ChatTarget {
  if (typeof value !== "object" || value === null) throw new ReviewError(400, "target is {via, agent|provider, model}.");
  const t = value as Json;
  const model = t["model"];
  if (model !== null && model !== undefined && model !== "" && (typeof model !== "string" || !/^[\w.:/@-]{1,200}$/.test(model))) {
    throw new ReviewError(400, "model is a model name.");
  }
  const name = typeof model === "string" && model !== "" ? model : null;
  if (t["via"] === "local") {
    if (!isAgentKind(t["agent"])) throw new ReviewError(400, `agent is one of ${AGENT_KINDS.join(", ")}.`);
    return { via: "local", agent: t["agent"], model: name };
  }
  if (t["via"] === "api") {
    const provider = t["provider"];
    if (typeof provider !== "string" || !(API_PROVIDERS as readonly string[]).includes(provider)) throw new ReviewError(400, `provider is one of ${API_PROVIDERS.join(", ")}.`);
    if (!name) throw new ReviewError(400, "An API model needs a model name.");
    return { via: "api", provider: provider as ApiProvider, model: name };
  }
  throw new ReviewError(400, "target.via is local or api.");
}

async function listModels(f: typeof fetch, provider: KeyProvider, key: string): Promise<ChatModel[]> {
  const get = async (url: string, headers: Record<string, string>): Promise<Json> => {
    const res = await f(url, { headers, signal: AbortSignal.timeout(10_000) });
    if (!res.ok) throw new Error(res.status === 401 || res.status === 403 ? "the key was refused" : `HTTP ${res.status}`);
    return (await res.json()) as Json;
  };
  switch (provider) {
    case "anthropic": {
      const body = await get("https://api.anthropic.com/v1/models?limit=100", { "x-api-key": key, "anthropic-version": "2023-06-01" });
      return ((body["data"] ?? []) as Json[]).map((m) => ({ id: String(m["id"]), label: String(m["display_name"] ?? m["id"]) }));
    }
    case "openai": {
      const body = await get("https://api.openai.com/v1/models", { authorization: `Bearer ${key}` });
      return ((body["data"] ?? []) as Json[])
        .map((m) => String(m["id"]))
        .filter((id) => /^(gpt-|o\d|chatgpt)/.test(id) && !/audio|realtime|tts|transcribe|image|search|embedding|moderation|instruct/.test(id))
        .sort()
        .reverse()
        .map((id) => ({ id, label: id }));
    }
    case "google": {
      const body = await get("https://generativelanguage.googleapis.com/v1beta/models?pageSize=200", { "x-goog-api-key": key });
      return ((body["models"] ?? []) as Json[])
        .filter((m) => Array.isArray(m["supportedGenerationMethods"]) && (m["supportedGenerationMethods"] as string[]).includes("generateContent"))
        .map((m) => {
          const id = String(m["name"]).replace(/^models\//, "");
          return { id, label: String(m["displayName"] ?? id) };
        });
    }
  }
}

function load(file: string): Saved {
  if (!existsSync(file)) return { messages: [], target: null, claude: null };
  try {
    const raw = JSON.parse(readFileSync(file, "utf8")) as Partial<Saved>;
    let target: ChatTarget | null = null;
    try {
      target = raw.target ? parseTarget(raw.target) : null;
    } catch {
      target = null;
    }
    return { messages: Array.isArray(raw.messages) ? raw.messages : [], target, claude: raw.claude ?? null };
  } catch {
    return { messages: [], target: null, claude: null };
  }
}
