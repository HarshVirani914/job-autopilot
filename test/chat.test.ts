// The dashboard chat (v2): the user drives the autopilot from the dashboard, through an agent
// CLI on this Mac (a stub Claude Code printing stream-json here) or a model with an API key
// (a fake OpenAI-compatible LISA here, calling the real pipeline's tools). API keys are set
// and removed from Settings and never come back to the page; AUTOPILOT_KEYS_DIR stands in
// for the Keychain.

import assert from "node:assert/strict";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { createServer, type IncomingMessage } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { fileURLToPath } from "node:url";

import { PipelineHarness } from "./harness.ts";
import { startReviewUi, type ReviewClient } from "./review-kit.ts";

const root = fileURLToPath(new URL("..", import.meta.url));
const TOKEN = "c".repeat(64);
const KEY = "sk-test-0123456789abcdef";

interface Part {
  type: string;
  text?: string;
  toolName?: string;
  state?: string;
  output?: unknown;
  errorText?: string;
}
interface Message {
  id: string;
  role: string;
  parts: Part[];
}
interface ChatView {
  messages: Message[];
  target: Record<string, unknown>;
  busy: boolean;
}

function workspace(extra: Record<string, string> = {}) {
  const dir = mkdtempSync(join(tmpdir(), "autopilot-chat-"));
  const data = join(dir, "data");
  mkdirSync(data, { recursive: true });
  copyFileSync(join(root, "examples/user-data/pipeline.yml"), join(data, "pipeline.yml"));
  copyFileSync(join(root, "search.yml"), join(dir, "search.yml"));
  writeFileSync(join(dir, "autopilot.env"), "");
  return {
    dir,
    env: {
      HOME: dir,
      AUTOPILOT_STATE_DB: join(dir, "state.db"),
      AUTOPILOT_DATA: data,
      AUTOPILOT_SEARCH: join(dir, "search.yml"),
      AUTOPILOT_ENV_FILE: join(dir, "autopilot.env"),
      AUTOPILOT_LAUNCH_AGENTS: join(dir, "LaunchAgents"),
      AUTOPILOT_SERVICES_DIR: join(dir, "services"),
      AUTOPILOT_KEYS_DIR: join(dir, "keys"),
      ...extra,
    },
  };
}

/** Sends one chat turn the way the page does; returns the streamed body and the view once the turn is kept. */
async function turn(review: ReviewClient, text: string, target?: Record<string, unknown>): Promise<{ status: number; stream: string; view: ChatView }> {
  const res = await fetch(new URL("/api/chat", review.url), {
    method: "POST",
    headers: { "content-type": "application/json", origin: review.url.replace(/\/$/, "") },
    body: JSON.stringify({ message: { id: `u-${Date.now()}`, role: "user", parts: [{ type: "text", text }] }, ...(target ? { target } : {}) }),
  });
  const stream = await res.text();
  let view = await review.json<ChatView>("/api/chat");
  for (let i = 0; i < 100 && view.busy; i++) {
    await new Promise((r) => setTimeout(r, 50));
    view = await review.json<ChatView>("/api/chat");
  }
  return { status: res.status, stream, view };
}

test("API keys are set and removed from Settings, kept 0600, and never sent back", async (t) => {
  const w = workspace();
  const review = await startReviewUi(t, w.env);

  const before = await review.json<{ providers: { provider: string; set: boolean }[] }>("/api/keys");
  assert.deepEqual(before.providers.map((p) => [p.provider, p.set]), [["anthropic", false], ["openai", false], ["google", false]]);

  assert.equal((await review.post("/api/keys", { provider: "mistral", key: KEY })).status, 400);
  assert.equal((await review.post("/api/keys", { provider: "openai", key: "short" })).status, 400);
  const set = await review.post("/api/keys", { provider: "openai", key: KEY });
  assert.equal(set.status, 200, JSON.stringify(set.data));
  assert.ok(!JSON.stringify(set.data).includes(KEY), "the key is not sent back");
  const file = join(w.env.AUTOPILOT_KEYS_DIR, "openai");
  assert.equal(readFileSync(file, "utf8"), KEY);
  assert.equal((statSync(file).mode & 0o777).toString(8), "600");

  const options = await review.json<{ choices: { via: string; id: string; ready: boolean }[] }>("/api/chat/options");
  assert.deepEqual(
    options.choices.map((c) => `${c.via}:${c.id}`),
    ["local:hermes", "local:claude", "local:gemini", "local:codex", "api:lisa", "api:anthropic", "api:openai", "api:google"],
  );
  assert.equal(options.choices.find((c) => c.id === "openai")?.ready, true);
  assert.equal(options.choices.find((c) => c.id === "anthropic")?.ready, false);
  assert.ok(!JSON.stringify(options).includes(KEY));

  const refused = await turn(review, "Hello", { via: "api", provider: "anthropic", model: "claude-test" });
  assert.equal(refused.status, 409, "no Anthropic key yet");

  const removed = await review.post("/api/keys", { provider: "openai", key: null });
  assert.equal(removed.status, 200);
  assert.equal(existsSync(file), false);
});

test("a chat turn runs in Claude Code on this Mac, shows its text and tool calls, and the next turn resumes its session", async (t) => {
  const w = workspace();
  const record = join(w.dir, "record");
  const stub = join(w.dir, "claude");
  const lines = [
    { type: "system", subtype: "init", session_id: "sess-1" },
    { type: "assistant", session_id: "sess-1", message: { content: [{ type: "thinking", thinking: "Check the runs." }, { type: "tool_use", id: "tu-1", name: "mcp__job_autopilot__list_runs", input: { limit: 1 } }] } },
    { type: "user", session_id: "sess-1", message: { content: [{ type: "tool_result", tool_use_id: "tu-1", content: [{ type: "text", text: "No runs yet." }] }] } },
    { type: "assistant", session_id: "sess-1", message: { content: [{ type: "text", text: "There are no runs yet." }] } },
    { type: "result", subtype: "success", is_error: false, result: "There are no runs yet.", session_id: "sess-1" },
  ];
  const out = join(w.dir, "out.jsonl");
  writeFileSync(out, lines.map((l) => JSON.stringify(l)).join("\n") + "\n");
  writeFileSync(stub, `#!/bin/sh\nprintf -- '---\\n' >> '${record}'\nfor a in "$@"; do printf 'arg %s\\n' "$a" >> '${record}'; done\ncat '${out}'\n`, { mode: 0o755 });
  writeFileSync(w.env.AUTOPILOT_ENV_FILE, `AUTOPILOT_AGENT=claude\nAUTOPILOT_AGENT_COMMAND=${stub}\n`);
  const review = await startReviewUi(t, {
    ...w.env,
    AUTOPILOT_PIPELINE_MCP_URL: "http://127.0.0.1:18930/mcp",
    PLAYWRIGHT_MCP_URL: "http://127.0.0.1:18932/mcp",
    AUTOPILOT_PIPELINE_TOKEN: TOKEN,
  });

  const fresh = await review.json<ChatView>("/api/chat");
  assert.deepEqual(fresh.target, { via: "local", agent: "claude", model: null }, "a new chat starts in the agent Settings chose");

  const first = await turn(review, "How did last night go?");
  assert.equal(first.status, 200, first.stream);
  assert.match(first.stream, /"type":"tool-input-available"/);
  assert.equal(first.view.messages.length, 2);
  const answer = first.view.messages[1] as Message;
  assert.equal(answer.role, "assistant");
  assert.deepEqual(
    answer.parts.filter((p) => p.type !== "step-start").map((p) => p.type),
    ["reasoning", "dynamic-tool", "text"],
  );
  const tool = answer.parts.find((p) => p.type === "dynamic-tool") as Part;
  assert.equal(tool.toolName, "list_runs");
  assert.equal(tool.state, "output-available");
  assert.equal(tool.output, "No runs yet.");
  assert.equal(answer.parts.find((p) => p.type === "text")?.text, "There are no runs yet.");

  const second = await turn(review, "And tonight?", { via: "local", agent: "claude", model: "sonnet" });
  assert.equal(second.status, 200);
  const calls = readFileSync(record, "utf8").split("---\n").filter(Boolean).map((c) => c.trim().split("\n").map((l) => l.slice(4)));
  assert.equal(calls.length, 2);
  const [one, two] = calls as [string[], string[]];
  assert.equal(one[1], "How did last night go?", "the user's own words, no runbook note");
  assert.ok(one.includes("stream-json"));
  assert.ok(!one.includes("--resume"));
  assert.equal(two[1], "And tonight?", "the session already has the conversation");
  assert.equal(two[two.indexOf("--resume") + 1], "sess-1");
  assert.equal(two[two.indexOf("--model") + 1], "sonnet");
  assert.ok(!calls.flat().some((a) => a.includes(TOKEN)), "the token is never in argv");
  assert.equal(second.view.messages.length, 4);

  const kept = JSON.parse(readFileSync(join(w.env.AUTOPILOT_SERVICES_DIR, "chat.json"), "utf8")) as { messages: Message[] };
  assert.equal(kept.messages.length, 4, "the conversation is kept for the next visit");
  assert.equal((statSync(join(w.env.AUTOPILOT_SERVICES_DIR, "chat.json")).mode & 0o777).toString(8), "600");

  const reset = await review.post("/api/chat/new");
  assert.equal(reset.status, 200);
  assert.equal((reset.data["messages"] as unknown[]).length, 0);
});

test("a chat turn with a model over the API calls the pipeline's tools and answers", async (t) => {
  const pipeline = new PipelineHarness({}, { transport: "http" });
  await pipeline.start();
  t.after(() => pipeline.stop());
  const lisa = await fakeModel(t);
  const w = workspace();
  const review = await startReviewUi(t, {
    ...w.env,
    AUTOPILOT_STATE_DB: pipeline.dbPath,
    AUTOPILOT_PIPELINE_MCP_URL: pipeline.url ?? "",
    PLAYWRIGHT_MCP_URL: "http://127.0.0.1:9/mcp",
    AUTOPILOT_PIPELINE_TOKEN: pipeline.token,
    AUTOPILOT_LISA_PROXY: lisa.host,
    AUTOPILOT_LISA_MODELS: "lisa-pro,lisa-flash",
  });

  const options = await review.json<{ choices: { id: string; ready: boolean; models: { id: string }[] }[] }>("/api/chat/options");
  const choice = options.choices.find((c) => c.id === "lisa");
  assert.equal(choice?.ready, true);
  assert.deepEqual(choice?.models.map((m) => m.id), ["lisa-pro", "lisa-flash"]);

  const result = await turn(review, "What should an agent read first?", { via: "api", provider: "lisa", model: "lisa-pro" });
  assert.equal(result.status, 200, result.stream);
  const answer = result.view.messages[1] as Message;
  const tool = answer.parts.find((p) => p.type === "dynamic-tool") as Part;
  assert.equal(tool.toolName, "get_runbook");
  assert.equal(tool.state, "output-available");
  assert.match(JSON.stringify(tool.output), /Job Autopilot run/, "the real pipeline answered");
  assert.equal(answer.parts.filter((p) => p.type === "text").map((p) => p.text).join(""), "Read the runbook first.");
  assert.equal(lisa.requests.length, 2);
  assert.equal(lisa.requests[0]?.model, "lisa-pro");
  assert.match(JSON.stringify(lisa.requests[0]?.system), /get_runbook/, "the system prompt carries the server's instructions");
});

/** An OpenAI-compatible endpoint that streams a get_runbook call, then a text answer once it has the result. */
async function fakeModel(t: TestContext): Promise<{ host: string; requests: { model: string; system: unknown }[] }> {
  const requests: { model: string; system: unknown }[] = [];
  const server = createServer(async (req: IncomingMessage, res) => {
    let raw = "";
    for await (const chunk of req) raw += String(chunk);
    const body = JSON.parse(raw || "{}") as { model: string; messages: { role: string; content: unknown }[] };
    requests.push({ model: body.model, system: body.messages.find((m) => m.role === "system")?.content });
    const chunk = (delta: unknown, finish: string | null = null) =>
      `data: ${JSON.stringify({ id: "c1", object: "chat.completion.chunk", created: 0, model: body.model, choices: [{ index: 0, delta, finish_reason: finish }] })}\n\n`;
    res.writeHead(200, { "content-type": "text/event-stream" });
    if (!body.messages.some((m) => m.role === "tool")) {
      res.write(chunk({ role: "assistant", tool_calls: [{ index: 0, id: "call-1", type: "function", function: { name: "get_runbook", arguments: '{"skill":"run"}' } }] }));
      res.write(chunk({}, "tool_calls"));
    } else {
      res.write(chunk({ role: "assistant", content: "Read the runbook " }));
      res.write(chunk({ content: "first." }));
      res.write(chunk({}, "stop"));
    }
    res.end("data: [DONE]\n\n");
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => {
    server.closeAllConnections();
    server.close();
  });
  return { host: `127.0.0.1:${(server.address() as AddressInfo).port}`, requests };
}
