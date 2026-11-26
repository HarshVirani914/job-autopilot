// The free check of init and doctor (issue #110, section 7): is the chosen agent wired to
// the stack, with no model call. The agent is a stub that fails the test on anything but
// a listing, so a prompt sent to it cannot pass unnoticed; the network is a fake that records
// every request, so a call to a model endpoint other than its model list shows up too.

import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, test } from "node:test";

import { agentChecks } from "../src/cli/agent-check.ts";
import type { Check } from "../src/cli/checks.ts";
import { loadContext } from "../src/cli/context.ts";
import type { System } from "../src/cli/system.ts";

const HERMES_LIST = "  pipeline    http://127.0.0.1:8930/mcp   all   ✓ enabled\n  playwright  http://127.0.0.1:8932/mcp   -4 excluded  ✓ enabled\n";
const HERMES_SKILLS = "│ job-autopilot-run │ external │ local │ enabled │\n";

interface Rig {
  commands: string[];
  requests: string[];
  root: string;
}

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

function rig(o: {
  env?: Record<string, string>;
  missing?: string[];
  lists?: Record<string, { code?: number; stdout: string }>;
  pipeline?: number | "down";
  token?: string | null;
  verified?: unknown;
  models?: string[];
} = {}) {
  const root = mkdtempSync(join(tmpdir(), "agent-check-"));
  dirs.push(root);
  mkdirSync(join(root, "runs/services"), { recursive: true });
  if (o.token !== null) writeFileSync(join(root, "runs/services/pipeline.token"), `${o.token ?? "t".repeat(64)}\n`);
  if (o.verified !== undefined) writeFileSync(join(root, "verified.json"), JSON.stringify(o.verified));
  const state: Rig = { commands: [], requests: [], root };
  const lists = o.lists ?? { "hermes -p job-autopilot mcp list": { stdout: HERMES_LIST }, "hermes -p job-autopilot skills list": { stdout: HERMES_SKILLS } };
  const system: System = {
    which: (c) => ((o.missing ?? []).includes(c) ? null : `/usr/local/bin/${c}`),
    run: async (c, args) => {
      const line = [c, ...args].join(" ");
      if (c === "cat") return { code: 0, stdout: `${o.token ?? "t".repeat(64)}\n`, stderr: "" };
      state.commands.push(line);
      // The stub agent: it answers a listing and fails the test on anything else, a prompt above all.
      const allowed = args.includes("list") && (args.includes("mcp") || args.includes("skills"));
      assert.ok(allowed, `the free check ran a command that is not a listing: ${line}`);
      const found = lists[line];
      return found ? { code: found.code ?? 0, stdout: found.stdout, stderr: "" } : { code: 0, stdout: "", stderr: "" };
    },
    interactive: async () => 0,
    exists: (p) => p.startsWith(root) && (p.endsWith("pipeline.token") ? o.token !== null : false),
    keychain: { has: async () => true, get: async () => "model-key", set: async () => {} },
    fetch: (async (url: string | URL, init?: RequestInit) => {
      const u = String(url);
      state.requests.push(`${init?.method ?? "GET"} ${u}`);
      if (u.includes("8930") || u.includes("pipeline")) {
        if (o.pipeline === "down") throw new Error("ECONNREFUSED");
        const auth = new Headers(init?.headers).get("authorization");
        if (o.pipeline !== undefined && o.pipeline !== 200) return new Response("no", { status: o.pipeline });
        return auth ? new Response("{}", { status: 200 }) : new Response("no", { status: 401 });
      }
      if (u.includes("8932")) {
        if (o.pipeline === "down") throw new Error("ECONNREFUSED");
        return new Response("", { status: 405 });
      }
      if (u.endsWith("/models")) return Response.json({ data: (o.models ?? ["lisa-pro", "lisa-flash"]).map((id) => ({ id })) });
      throw new Error(`unexpected request ${u}`);
    }) as typeof fetch,
    mailSource: () => null,
    home: root,
    user: "tester",
  };
  const env = { AUTOPILOT_LISA_API: "https://lisa.example/api", AUTOPILOT_LISA_MODELS: "lisa-pro,lisa-flash", ...(o.env ?? {}) };
  return { ctx: loadContext(root, system, env), state };
}

const by = (checks: Check[], label: string): Check => {
  const c = checks.find((x) => x.label === label);
  assert.ok(c, `a check labelled ${label}: ${checks.map((x) => x.label).join(", ")}`);
  return c;
};
const statuses = (checks: Check[]) => Object.fromEntries(checks.map((c) => [c.label, c.status]));

describe("the free check of the agent", () => {
  test("a wired Hermes passes everything, runs only listings and calls no model", async () => {
    const { ctx, state } = rig();
    const checks = await agentChecks(ctx, { online: true });
    assert.deepEqual(statuses(checks), { Hermes: "ok", Pipeline: "ok", "Browser proxy": "ok", "MCP servers": "ok", Skill: "ok", Model: "ok", Verified: "ok" });
    assert.match(by(checks, "Pipeline").detail ?? "", /token accepted/);
    assert.deepEqual(state.commands, ["hermes -p job-autopilot mcp list", "hermes -p job-autopilot skills list"]);
    assert.ok(state.requests.every((r) => !r.includes("chat/completions")), state.requests.join("; "));
    assert.ok(state.requests.some((r) => r.endsWith("/models")), "only the model list is read");
    for (const c of checks) assert.ok(!/t{20}|model-key/.test(`${c.detail ?? ""}${c.fix ?? ""}`), "no secret is printed");
  });

  test("the pipeline refusing the token fails and says to restart; without a token to try it only says it answers", async () => {
    const refused = await agentChecks(rig({ pipeline: 401 }).ctx, { online: false });
    assert.equal(by(refused, "Pipeline").status, "fail");
    assert.match(by(refused, "Pipeline").fix ?? "", /down, then up/);
    const noToken = await agentChecks(rig({ token: null }).ctx, { online: false });
    assert.equal(by(noToken, "Pipeline").status, "ok");
    assert.match(by(noToken, "Pipeline").detail ?? "", /not readable here/);
  });

  test("a stack that is not running is a warning with the command that starts it, not a failure", async () => {
    const checks = await agentChecks(rig({ pipeline: "down" }).ctx, { online: false });
    assert.equal(by(checks, "Pipeline").status, "warn");
    assert.equal(by(checks, "Browser proxy").status, "warn");
    assert.match(by(checks, "Pipeline").fix ?? "", /autopilot\.sh up/);
  });

  test("Hermes's profile lacking a server, with one disabled, or without the skill fails", async () => {
    const lacking = await agentChecks(rig({ lists: { "hermes -p job-autopilot mcp list": { stdout: "  pipeline  http://x  all  ✓ enabled\n" }, "hermes -p job-autopilot skills list": { stdout: HERMES_SKILLS } } }).ctx, { online: false });
    assert.match(by(lacking, "MCP servers").detail ?? "", /lacks playwright/);
    const off = await agentChecks(rig({ lists: { "hermes -p job-autopilot mcp list": { stdout: HERMES_LIST.replace("✓ enabled", "✗ disabled") }, "hermes -p job-autopilot skills list": { stdout: HERMES_SKILLS } } }).ctx, { online: false });
    assert.match(by(off, "MCP servers").detail ?? "", /not enabled/);
    const noSkill = await agentChecks(rig({ lists: { "hermes -p job-autopilot mcp list": { stdout: HERMES_LIST }, "hermes -p job-autopilot skills list": { stdout: "" } } }).ctx, { online: false });
    assert.equal(by(noSkill, "Skill").status, "fail");
    const disabled = await agentChecks(rig({ lists: { "hermes -p job-autopilot mcp list": { stdout: HERMES_LIST }, "hermes -p job-autopilot skills list": { stdout: HERMES_SKILLS.replace("enabled", "disabled") } } }).ctx, { online: false });
    assert.equal(by(disabled, "Skill").status, "fail");
  });

  test("an agent that is not installed fails and nothing is run for it", async () => {
    const { ctx, state } = rig({ missing: ["hermes"] });
    const checks = await agentChecks(ctx, { online: false });
    assert.equal(by(checks, "Hermes").status, "fail");
    assert.deepEqual(state.commands, []);
    assert.equal(checks.find((c) => c.label === "MCP servers"), undefined);
  });

  test("Claude Code: our server connected passes, listed but failed fails, not listed means the dashboard supplies it", async () => {
    const env = { AUTOPILOT_AGENT: "claude" };
    const ok = await agentChecks(rig({ env, lists: { "claude mcp list": { stdout: "job_autopilot: http://127.0.0.1:8930/mcp - ✔ Connected\n" } } }).ctx, { online: false });
    assert.equal(by(ok, "MCP servers").status, "ok");
    assert.match(by(ok, "MCP servers").detail ?? "", /connected in Claude Code/);
    const bad = await agentChecks(rig({ env, lists: { "claude mcp list": { stdout: "job_autopilot: http://127.0.0.1:8930/mcp - ✗ Failed to connect\n" } } }).ctx, { online: false });
    assert.equal(by(bad, "MCP servers").status, "fail");
    const none = await agentChecks(rig({ env, lists: { "claude mcp list": { stdout: "claude.ai Figma: https://mcp.figma.com/mcp - ✔ Connected\n" } } }).ctx, { online: false });
    assert.equal(by(none, "MCP servers").status, "ok");
    assert.match(by(none, "MCP servers").detail ?? "", /at each start from the dashboard/);
    assert.equal(by(none, "Runbook").status, "ok");
  });

  test("the model must be one the endpoint lists; offline it is not looked up", async () => {
    const unknown = await agentChecks(rig({ models: ["lisa-pro"] }).ctx, { online: true });
    assert.equal(by(unknown, "Model").status, "warn");
    assert.match(by(unknown, "Model").detail ?? "", /does not list lisa-flash/);
    const offline = rig();
    const checks = await agentChecks(offline.ctx, { online: false });
    assert.match(by(checks, "Model").detail ?? "", /not looked up offline/);
    assert.ok(!offline.state.requests.some((r) => r.endsWith("/models")));
  });

  test("the verified list: a pass for this agent and model shows its date, none says it has not been through the run", async () => {
    const entry = { agent: "hermes", agentVersion: "0.23.1", model: "lisa-pro", effort: null, commit: "abc1234", date: "2026-11-30", durationSeconds: 1500 };
    const yes = await agentChecks(rig({ verified: { verified: [entry] } }).ctx, { online: false });
    assert.match(by(yes, "Verified").detail ?? "", /Hermes with lisa-pro passed the acceptance run on 2026-11-30 \(0\.23\.1\)/);
    const other = await agentChecks(rig({ verified: { verified: [{ ...entry, model: "lisa-flash" }] } }).ctx, { online: false });
    assert.match(by(other, "Verified").detail ?? "", /has not been through the acceptance run yet/);
    const none = await agentChecks(rig().ctx, { online: false });
    assert.equal(by(none, "Verified").status, "ok", "a note, never a warning or a block");
  });
});
