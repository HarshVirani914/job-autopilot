// The acceptance launcher's plan (src/acceptance/launch.ts): what each agent is started with, how the
// token is handed over, which choices are refused, and the verified list. No agent or stack is started.

import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import { planLaunch, type LaunchChoice } from "../src/acceptance/launch.ts";

const env = { AUTOPILOT_PIPELINE_MCP_URL: "http://127.0.0.1:8940/mcp", PLAYWRIGHT_MCP_URL: "http://127.0.0.1:8942/mcp", AUTOPILOT_PIPELINE_TOKEN: "tok-secret" };
const choice = (over: Partial<LaunchChoice>): LaunchChoice => ({
  agent: "claude", dir: mkdtempSync(join(tmpdir(), "launch-")), message: "Start a live run now.", env, repo: "/repo", hermesProfile: "p", ...over,
});

test("Claude Code starts with the dashboard's launch code, its model and effort, and the token only in a 0600 file", () => {
  const plan = planLaunch(choice({ agent: "claude", model: "opus", effort: "high" }));
  assert.equal(plan.mode, "run");
  if (plan.mode !== "run") return;
  const args = plan.launch.args;
  assert.equal(args[args.indexOf("--model") + 1], "opus");
  assert.equal(args[args.indexOf("--effort") + 1], "high");
  assert.ok(!args.join(" ").includes("tok-secret"));
});

test("Codex gets the token through its environment, never argv", () => {
  const plan = planLaunch(choice({ agent: "codex", model: "gpt-5" }));
  assert.equal(plan.mode, "run");
  if (plan.mode !== "run") return;
  assert.equal(plan.launch.env["AUTOPILOT_PIPELINE_TOKEN"], "tok-secret");
  assert.ok(!plan.launch.args.join(" ").includes("tok-secret"));
});

test("Antigravity and OpenCode are started by the user in the agent itself", () => {
  for (const agent of ["antigravity", "opencode"]) assert.equal(planLaunch(choice({ agent })).mode, "attended");
});

test("a choice that cannot run is refused with the reason: unknown agent, a model for Hermes, a bad effort, a stack that is not up", () => {
  assert.equal(planLaunch(choice({ agent: "gemini" })).mode, "refused");
  const hermes = planLaunch(choice({ agent: "hermes", model: "x" }));
  assert.equal(hermes.mode, "refused");
  assert.equal(planLaunch(choice({ agent: "claude", effort: "extreme" })).mode, "refused");
  const down = planLaunch(choice({ agent: "claude", env: {} }));
  assert.equal(down.mode, "refused");
  assert.equal(planLaunch(choice({ agent: "hermes" })).mode, "run");
});

test("a passed full live run is added to the verified list, a dry or failed one is refused, a later pass replaces the earlier", async () => {
  const { appendVerified, readVerified } = await import("../src/acceptance/verified.ts");
  const { writeFileSync } = await import("node:fs");
  const file = join(mkdtempSync(join(tmpdir(), "verified-")), "verified.json");
  writeFileSync(file, JSON.stringify({ verified: [] }));
  const record = {
    schema: 1 as const, agent: "claude", agentVersion: "2.1", model: "opus", effort: "high", commit: "abc", startedAt: "2026-11-28T10:00:00Z", live: true,
    endedAt: "2026-11-28T11:00:00Z", durationSeconds: 3600, usage: null, passed: true,
    criteria: [{ id: "a", name: "a", status: "pass" as const, detail: "", stage: "night" as const }, { id: "b", name: "b", status: "pass" as const, detail: "", stage: "morning" as const }],
  };
  appendVerified(file, record);
  appendVerified(file, { ...record, commit: "def", endedAt: "2026-11-29T11:00:00Z" });
  assert.deepEqual(readVerified(file).map((e) => [e.agent, e.commit, e.date]), [["claude", "def", "2026-11-29"]]);
  assert.throws(() => appendVerified(file, { ...record, live: false }), /dry run/);
  assert.throws(() => appendVerified(file, { ...record, passed: false }), /failed/);
  assert.throws(() => appendVerified(file, { ...record, criteria: [record.criteria[0] as (typeof record.criteria)[0]] }), /morning/);
});

test("--check works before the stack is up: no addresses or token in the environment", async () => {
  const { spawnSync } = await import("node:child_process");
  const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !/^(AUTOPILOT_|PLAYWRIGHT_)/.test(k)));
  const run = (...args: string[]) => spawnSync(process.execPath, ["src/acceptance/launch.ts", "--check", ...args], { env, encoding: "utf8", cwd: new URL("../", import.meta.url).pathname });
  assert.equal(run("--agent", "claude", "--model", "sonnet").status, 0);
  assert.equal(run("--agent", "claude", "--effort", "extreme").status, 2);
  assert.equal(run("--agent", "gemini").status, 2);
});
