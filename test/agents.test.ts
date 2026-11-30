// Any agent harness can run a night: the pipeline server hands every MCP client its runbook and notes
// which client calls its tools, the dashboard shows that agent on the night, and Start runs in the agent
// chosen on Settings (Hermes, Claude Code, Antigravity CLI or Codex), each headless with only the
// pipeline and the browser connected. The agent CLIs are stubs that record their arguments,
// environment and working directory.

import assert from "node:assert/strict";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

import { RunStore } from "../src/pipeline/store.ts";
import { PipelineHarness } from "./harness.ts";
import { startReviewUi } from "./review-kit.ts";

const root = fileURLToPath(new URL("..", import.meta.url));
const TOKEN = "t".repeat(64);

test("the pipeline tells any MCP client to read its runbook, hands it out, and notes the client on the run", async (t) => {
  const pipeline = new PipelineHarness();
  await pipeline.start();
  t.after(() => pipeline.stop());

  assert.match(pipeline.instructions ?? "", /call get_runbook \(skill run\)/);

  const run = await pipeline.call("get_runbook", { skill: "run" });
  assert.equal(run.isError, false);
  assert.match(run.text, /Read this first if you are not Hermes/);
  assert.match(run.text, /# Otium run/);
  assert.doesNotMatch(run.text, /References of this skill/, "the run skill has no references");

  const apply = await pipeline.call("get_runbook", { skill: "apply" });
  assert.match(apply.text, /References of this skill \(get_runbook with skill apply and reference\): company, cover-letter, job-posting, library\./);
  const ref = await pipeline.call("get_runbook", { skill: "apply", reference: "job-posting" });
  assert.equal(ref.isError, false);
  assert.ok(ref.text.length > 100);
  const missing = await pipeline.call("get_runbook", { skill: "apply", reference: "nothing" });
  assert.equal(missing.isError, true);
  assert.match(missing.text, /No reference nothing in skill apply/);

  const started = await pipeline.call("start_run", { dry_run: true });
  assert.equal(started.isError, false, started.text);
  await pipeline.call("get_status");

  const store = new RunStore(pipeline.dbPath);
  const runId = store.latestRun()?.id ?? "";
  const agents = store.usage.agents(runId);
  store.close();
  assert.equal(agents.length, 1);
  assert.equal(agents[0]?.name, "pipeline-test", "the MCP client's own name");
  assert.equal(agents[0]?.calls, 2, "start_run and get_status; get_runbook came before any run");

  // The dashboard shows the agent on Tonight and in History, whoever started it.
  const review = await startReviewUi(t, dashboardEnv(mkdtempSync(join(tmpdir(), "autopilot-agents-")), pipeline.dbPath));
  const tonight = await review.json<{ run: { agents: { name: string; label: string; calls: number }[] } }>("/api/tonight");
  assert.deepEqual(tonight.run.agents.map((a) => [a.name, a.label, a.calls]), [["pipeline-test", "pipeline-test", 2]]);
  const runs = await review.json<{ runs: { agents: { label: string }[] }[] }>("/api/runs");
  assert.deepEqual(runs.runs[0]?.agents.map((a) => a.label), ["pipeline-test"]);
});

function dashboardEnv(dir: string, db: string): Record<string, string> {
  const data = join(dir, "data");
  mkdirSync(data, { recursive: true });
  copyFileSync(join(root, "examples/user-data/pipeline.yml"), join(data, "pipeline.yml"));
  copyFileSync(join(root, "search.yml"), join(dir, "search.yml"));
  if (!existsSync(join(dir, "autopilot.env"))) writeFileSync(join(dir, "autopilot.env"), "");
  return {
    HOME: dir,
    AUTOPILOT_STATE_DB: db,
    AUTOPILOT_DATA: data,
    AUTOPILOT_SEARCH: join(dir, "search.yml"),
    AUTOPILOT_ENV_FILE: join(dir, "autopilot.env"),
    AUTOPILOT_LAUNCH_AGENTS: join(dir, "LaunchAgents"),
    AUTOPILOT_SERVICES_DIR: join(dir, "services"),
  };
}

/** A workspace whose agent command is a stub recording argv, the token variable and its working directory. */
function agentWorkspace() {
  const dir = mkdtempSync(join(tmpdir(), "autopilot-agent-start-"));
  const record = join(dir, "record");
  const stub = join(dir, "agent");
  writeFileSync(
    stub,
    `#!/bin/sh\nfor a in "$@"; do printf 'arg %s\\n' "$a" >> '${record}'; done\nprintf 'token %s\\n' "\${AUTOPILOT_PIPELINE_TOKEN:-none}" >> '${record}'\nprintf 'cwd %s\\n' "$PWD" >> '${record}'\nsleep 5\n`,
    { mode: 0o755 },
  );
  const env = {
    ...dashboardEnv(dir, join(dir, "state.db")),
    AUTOPILOT_AGENT_COMMAND: stub,
    AUTOPILOT_HERMES_COMMAND: stub,
    AUTOPILOT_PIPELINE_MCP_URL: "http://127.0.0.1:18930/mcp",
    PLAYWRIGHT_MCP_URL: "http://127.0.0.1:18932/mcp",
    AUTOPILOT_PIPELINE_TOKEN: TOKEN,
  };
  return { dir, record, env, envFile: join(dir, "autopilot.env") };
}

async function recorded(path: string): Promise<string[]> {
  for (let i = 0; i < 100 && !existsSync(path); i++) await new Promise((r) => setTimeout(r, 50));
  await new Promise((r) => setTimeout(r, 100));
  return readFileSync(path, "utf8").trim().split("\n");
}

/** What the fake agent recorded, or nothing if it never started. */
async function recordedOrNone(path: string): Promise<string[]> {
  await new Promise((r) => setTimeout(r, 500));
  return existsSync(path) ? readFileSync(path, "utf8").trim().split("\n") : [];
}

const argsOf = (lines: string[]) => lines.filter((l) => l.startsWith("arg ")).map((l) => l.slice(4));

test("Settings picks the agent; Start runs Claude Code headless with only the pipeline and the browser, the token never in argv", async (t) => {
  const w = agentWorkspace();
  const review = await startReviewUi(t, w.env);

  const settings = await review.json<{ agent: { kind: string; choices: { kind: string }[]; connected: boolean } }>("/api/settings");
  assert.equal(settings.agent.kind, "hermes", "Hermes unless chosen");
  assert.deepEqual(settings.agent.choices.map((c) => c.kind), ["hermes", "claude", "antigravity", "codex"]);
  assert.equal(settings.agent.connected, true);

  const bad = await review.post("/api/settings", { agent: "someone" });
  assert.equal(bad.status, 400);
  const saved = await review.post("/api/settings", { agent: "claude" });
  assert.equal(saved.status, 200, JSON.stringify(saved.data));
  assert.equal((await review.json<{ agent: { kind: string } }>("/api/settings")).agent.kind, "claude", "the choice is kept in the settings");
  const tonight = await review.json<{ agent: { kind: string; label: string } }>("/api/tonight");
  assert.deepEqual(tonight.agent, { kind: "claude", label: "Claude Code" });

  const start = await review.post("/api/run/start", { mode: "dry" });
  assert.equal(start.status, 200, JSON.stringify(start.data));
  const lines = await recorded(w.record);
  const args = argsOf(lines);
  assert.equal(args[0], "-p");
  assert.match(args[1] ?? "", /^Start a dry run now\. Read the runbook first: call get_runbook/);
  const config = args[args.indexOf("--mcp-config") + 1] ?? "";
  assert.ok(args.includes("--strict-mcp-config"));
  assert.equal(args[args.indexOf("--permission-mode") + 1], "dontAsk");
  assert.equal(args[args.indexOf("--allowedTools") + 1], "mcp__otium,mcp__browser,Task,TodoWrite");
  assert.match(args[args.indexOf("--disallowedTools") + 1] ?? "", /^Bash,Edit,Write/);
  assert.ok(!lines.some((l) => l.includes(TOKEN) && l.startsWith("arg ")), "the token is not in argv");
  assert.ok(lines.includes("token none"), "nor in Claude's environment");
  assert.equal((statSync(config).mode & 0o777).toString(8), "600");
  const mcp = JSON.parse(readFileSync(config, "utf8")) as { mcpServers: Record<string, { url: string; headers?: Record<string, string> }> };
  assert.deepEqual(Object.keys(mcp.mcpServers), ["otium", "browser"]);
  assert.equal(mcp.mcpServers["otium"]?.headers?.["Authorization"], `Bearer ${TOKEN}`);
  assert.equal(mcp.mcpServers["browser"]?.url, "http://127.0.0.1:18932/mcp");

  const again = await review.post("/api/run/start", { mode: "dry" });
  assert.equal(again.status, 409, "one agent at a time");
  assert.equal(again.data["error"], "Claude Code is already working on a run.");
});

test("Antigravity CLI is not started headless from the dashboard (it would approve every tool); Codex gets them as -c settings and the token in its environment", async (t) => {
  const g = agentWorkspace();
  writeFileSync(g.envFile, "AUTOPILOT_AGENT=antigravity\n");
  const agy = await startReviewUi(t, g.env);
  const refused = await agy.post("/api/run/start", { mode: "live" });
  assert.notEqual(refused.status, 200);
  assert.match(String(refused.data["error"]), /cannot start a night from the dashboard/);
  assert.deepEqual(await recordedOrNone(g.record), [], "no process was started");

  const c = agentWorkspace();
  writeFileSync(c.envFile, "AUTOPILOT_AGENT=codex\n");
  const codex = await startReviewUi(t, c.env);
  assert.equal((await codex.post("/api/run/start", { mode: "dry" })).status, 200);
  const cl = await recorded(c.record);
  const cArgs = argsOf(cl);
  assert.deepEqual(cArgs.slice(0, 4), ["exec", "--skip-git-repo-check", "--sandbox", "read-only"]);
  assert.ok(cArgs.includes('mcp_servers.otium.url="http://127.0.0.1:18930/mcp"'));
  assert.ok(cArgs.includes('mcp_servers.otium.bearer_token_env_var="AUTOPILOT_PIPELINE_TOKEN"'));
  assert.ok(!cArgs.some((a) => a.includes(TOKEN)));
  assert.ok(cl.includes(`token ${TOKEN}`), "Codex reads the token from its environment");
});

test("Hermes stays the default: Start runs it with the run skill, as before", async (t) => {
  const w = agentWorkspace();
  const review = await startReviewUi(t, w.env);
  assert.equal((await review.post("/api/run/start", { mode: "dry" })).status, 200);
  const lines = await recorded(w.record);
  assert.deepEqual(argsOf(lines), ["-p", "otium", "chat", "-Q", "-s", "otium-run", "-q", "Start a dry run now."]);
  assert.ok(lines.includes("token none"), "the review server keeps the token out of Hermes's environment too");
});

test("model and effort: Settings saves them for Claude Code and Codex only, refuses bad ones, and a start passes them as flags", async (t) => {
  const w = agentWorkspace();
  writeFileSync(w.envFile, "AUTOPILOT_AGENT=claude\n");
  const review = await startReviewUi(t, w.env);
  const view = await review.json<{ agent: { model: string; effort: string; options: { models: string[]; efforts: string[] } | null } }>("/api/settings");
  assert.deepEqual([view.agent.model, view.agent.effort], ["", ""]);
  assert.deepEqual(view.agent.options?.efforts, ["low", "medium", "high", "xhigh", "max"]);
  assert.equal((await review.post("/api/settings", { agentEffort: "ludicrous" })).status, 400);
  assert.equal((await review.post("/api/settings", { agentModel: "opus; rm -rf" })).status, 400);
  assert.equal((await review.post("/api/settings", { agentModel: "sonnet", agentEffort: "high" })).status, 200);
  assert.equal((await review.json<{ agent: { model: string } }>("/api/settings")).agent.model, "sonnet");
  assert.equal((await review.post("/api/run/start", { mode: "dry" })).status, 200);
  const args = argsOf(await recorded(w.record));
  assert.equal(args[args.indexOf("--model") + 1], "sonnet");
  assert.equal(args[args.indexOf("--effort") + 1], "high");

  const c = agentWorkspace();
  writeFileSync(c.envFile, "AUTOPILOT_AGENT=codex\nAUTOPILOT_AGENT_MODEL=gpt-5-codex\nAUTOPILOT_AGENT_EFFORT=xhigh\n");
  const codex = await startReviewUi(t, c.env);
  assert.equal((await codex.post("/api/run/start", { mode: "dry" })).status, 200);
  const cArgs = argsOf(await recorded(c.record));
  assert.equal(cArgs[cArgs.indexOf("-m") + 1], "gpt-5-codex");
  assert.ok(cArgs.includes('model_reasoning_effort="xhigh"'));

  const h = agentWorkspace();
  const hermes = await startReviewUi(t, h.env);
  assert.equal((await hermes.post("/api/settings", { agentModel: "opus" })).status, 400, "Hermes takes its model from the endpoint");
});

test("a run started from the dashboard first refreshes the collected set, then starts the agent", async (t) => {
  const w = agentWorkspace();
  const launcher = join(w.dir, "launcher.sh");
  writeFileSync(launcher, `#!/bin/sh\nprintf 'launcher %s\\n' "$1" >> '${w.record}'\n[ -e '${join(w.dir, "services", "preparing")}' ] && printf 'marker present\\n' >> '${w.record}'\n`, { mode: 0o755 });
  const review = await startReviewUi(t, { ...w.env, AUTOPILOT_REFRESH_COLLECTION: "1", AUTOPILOT_LAUNCHER: launcher });
  assert.equal((await review.post("/api/run/start", { mode: "live" })).status, 200);
  await recorded(w.record);
  await new Promise((r) => setTimeout(r, 800));
  const lines = readFileSync(w.record, "utf8").trim().split("\n");
  assert.equal(lines[0], "launcher refresh-collection", "the set is read before the agent starts");
  assert.ok(lines.includes("marker present"), "Tonight can say the run is fetching while it reads");
  assert.ok(lines.some((l) => l.startsWith("arg ") && l.includes("Start a live run now.")), "then the agent");
  assert.ok(!existsSync(join(w.dir, "services", "preparing")), "and the marker is gone once the agent starts");
});
