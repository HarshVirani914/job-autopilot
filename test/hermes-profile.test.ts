// The Hermes adapter (issue #27) checked through its public seam: the installer
// scripts/autopilot.sh runs at every `up` (`node src/hermes/main.ts install`), given the
// environment the launcher gives it. The tests read only what it writes into the Hermes
// home: the job profile and the skills.

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { fileURLToPath } from "node:url";

import { parse } from "yaml";

import { PIPELINE_EXCLUDED } from "../src/hermes/profile.ts";
import { PipelineHarness } from "./harness.ts";

const root = fileURLToPath(new URL("..", import.meta.url));
const INSTALLER = join(root, "src/hermes/main.ts");

type Config = Record<string, any>;

// What scripts/autopilot.sh `up` hands the installer (install_profile).
function launcherEnv(): Record<string, string> {
  return {
    AUTOPILOT_PIPELINE_MCP_URL: "http://127.0.0.1:8930/mcp",
    AUTOPILOT_PIPELINE_TOKEN: "fake-secret-AUTOPILOT_PIPELINE_TOKEN",
    PLAYWRIGHT_MCP_URL: "http://127.0.0.1:8932/mcp",
    AUTOPILOT_BROWSER_PROXY: "127.0.0.1:8932",
    AUTOPILOT_BROWSER_UPSTREAM: "http://127.0.0.1:8931",
    AUTOPILOT_LISA_PROXY: "127.0.0.1:4100",
    AUTOPILOT_LISA_MODELS: "lisa-pro,lisa-flash",
    AUTOPILOT_LISA_VISION_MODELS: "lisa-vision",
    AUTOPILOT_RUN_SKILLS: "/repo/runs/hermes-skills/run",
  };
}

// The launcher's own environment: the token is the one secret the installer gets.
const SECRETS = ["AUTOPILOT_PIPELINE_TOKEN"];
// The pipeline's secrets, which the launcher hands to the pipeline process only.
const PIPELINE_SECRETS = ["AUTOPILOT_LISA_KEY", "MAILFLARE_MCP_KEY", "AUTOPILOT_VAULT_KEY"];

function install(home: string, env: Record<string, string>, extra: string[] = []) {
  const out = spawnSync(process.execPath, [INSTALLER, "install", "--home", home, ...extra], {
    encoding: "utf8",
    env: { PATH: process.env["PATH"] ?? "/usr/bin:/bin", ...env },
  });
  return { status: out.status, output: out.stdout + out.stderr };
}

const files = (dir: string): string[] =>
  readdirSync(dir, { recursive: true, encoding: "utf8" }).map((f) => join(dir, f)).filter((f) => statSync(f).isFile());

let home: string;
let env: Record<string, string>;
let job: Config;
let installOutput: string;

before(() => {
  home = mkdtempSync(join(tmpdir(), "autopilot-hermes-"));
  env = launcherEnv();
  const run = install(home, env);
  installOutput = run.output;
  assert.equal(run.status, 0, run.output);
  job = parse(readFileSync(join(home, "profiles/job-autopilot/config.yaml"), "utf8")) as Config;
});

after(() => rmSync(home, { recursive: true, force: true }));

// Every Hermes Agent 0.23.1 toolset that drives a browser, the desktop or the Hermes.app
// window, runs commands or code, reads or writes files, reaches the web, keeps memory
// across runs, schedules work or talks to other services (docs/hermes.md lists them with
// their tools).
const HOST_ACTING = [
  "browser", "computer_use", "desktop_ui", "project", "catalog", "terminal", "file", "code_execution",
  "web", "search", "x_search", "vision", "video", "image_gen", "video_gen", "tts", "cronjob", "kanban",
  "connections", "memory", "session_search", "clarify", "discord", "discord_admin", "feishu_doc", "feishu_drive",
];
// Bundles that would bring the toolsets above back in.
const BUNDLES = ["all", "*", "hermes-cli", "hermes-api-server", "hermes-acp", "coding", "debugging", "safe"];

test("the job profile turns off every built-in browser, computer-use and host-acting toolset", () => {
  const disabled = job["agent"]["disabled_toolsets"] as string[];
  for (const name of HOST_ACTING) assert.ok(disabled.includes(name), `${name} is in agent.disabled_toolsets`);
  assert.equal(job["agent"]["reasoning_effort"], "high");
  assert.equal(job["delegation"]["max_iterations"], 1000);
  // While LISA is down a model call keeps being retried, with growing waits, instead of ending the agent's turn.
  assert.equal(job["agent"]["api_max_retries"], 3);
  assert.ok((job["agent"]["auto_recovery_cycles"] as number) >= 100);

  // Desktop sessions (Hermes.app) and cron take the `cli` row; it names its toolsets one
  // by one, so no default bundle or default MCP server is merged in.
  for (const platform of ["cli", "cron"]) {
    const enabled = job["platform_toolsets"][platform] as string[];
    assert.deepEqual([...enabled].sort(), ["delegation", "pipeline", "playwright", "skills", "todo"], platform);
    for (const name of [...HOST_ACTING, ...BUNDLES]) assert.ok(!enabled.includes(name), `${platform} enables ${name}`);
  }
  assert.equal(job["memory"]["memory_enabled"], false);
  assert.equal(job["memory"]["user_profile_enabled"], false);
  assert.equal(job["skills"]["creation_nudge_interval"], 0);
});

test("the job profile has no local terminal: a throwaway container backend with nothing mounted, and every command denied", () => {
  assert.equal(job["terminal"]["backend"], "docker");
  assert.equal(job["terminal"]["docker_mount_cwd_to_workspace"], false);
  assert.deepEqual(job["terminal"]["docker_forward_env"], []);

  // Unattended: nothing waits for an answer for long, nothing is approved by default.
  const approvals = job["approvals"];
  assert.equal(approvals["mode"], "manual");
  assert.ok(approvals["timeout"] <= 60);
  for (const key of ["cron_mode", "unattended_mode", "single_query_mode"]) assert.equal(approvals[key], "deny", key);
  assert.deepEqual(approvals["deny"], ["*"]);
});

test("MCP servers are the pipeline process over HTTP with the token, and Playwright, with a timeout that covers a cv command", () => {
  assert.deepEqual(Object.keys(job["mcp_servers"]).sort(), ["pipeline", "playwright"]);
  const pipeline = job["mcp_servers"]["pipeline"];
  // #52: the pipeline server is a process of its own (one state, one LISA proxy), not a subprocess of Hermes.
  assert.equal(pipeline["url"], "http://127.0.0.1:8930/mcp");
  assert.deepEqual(pipeline["headers"], { Authorization: "Bearer ${AUTOPILOT_PIPELINE_TOKEN}" });
  assert.equal(pipeline["command"], undefined);
  assert.equal(pipeline["env"], undefined);
  // A cv command may run 300 s (AUTOPILOT_CV_TIMEOUT_MS), under Hermes's 420 s tool deadline.
  assert.ok(pipeline["timeout"] > 300 && pipeline["timeout"] < 420, String(pipeline["timeout"]));
  for (const server of Object.values(job["mcp_servers"]) as Config[]) assert.notEqual(server["trust"], "untrusted");
});

test("Hermes reaches Playwright MCP only through the pipeline server's redacting proxy", () => {
  const playwright = job["mcp_servers"]["playwright"];
  assert.equal(playwright["url"], "http://127.0.0.1:8932/mcp");
  assert.equal(playwright["url"], env["PLAYWRIGHT_MCP_URL"]);
  assert.equal(new URL(playwright["url"]).host, env["AUTOPILOT_BROWSER_PROXY"]);
  assert.notEqual(new URL(playwright["url"]).host, new URL(env["AUTOPILOT_BROWSER_UPSTREAM"] as string).host);
  // The proxy cannot hide a password the page script reads back: those tools are left out.
  assert.deepEqual(playwright["tools"]["exclude"], ["browser_evaluate", "browser_run_code", "browser_run_code_unsafe", "browser_install"]);

  // Pointed at Playwright MCP directly, or at anything but the proxy on the pipeline's host,
  // the installer refuses and writes nothing, even when AUTOPILOT_BROWSER_PROXY is changed
  // to match.
  const bypasses: Record<string, string>[] = [
    ...["http://127.0.0.1:8931/mcp", "http://localhost:8932/mcp", "http://127.0.0.1:8942/mcp", "http://browser:8932/mcp"].map((url) => ({ PLAYWRIGHT_MCP_URL: url })),
    { PLAYWRIGHT_MCP_URL: "http://127.0.0.1:8931/mcp", AUTOPILOT_BROWSER_PROXY: "127.0.0.1:8931" },
    { PLAYWRIGHT_MCP_URL: "http://localhost:8932/mcp", AUTOPILOT_BROWSER_PROXY: "localhost:8932" },
  ];
  for (const bypass of bypasses) {
    const url = JSON.stringify(bypass);
    const other = mkdtempSync(join(tmpdir(), "autopilot-hermes-"));
    try {
      const run = install(other, { ...env, ...bypass });
      assert.notEqual(run.status, 0, url);
      assert.match(run.output, /browser proxy/);
      assert.ok(!existsSync(join(other, "profiles/job-autopilot/config.yaml")), url);
    } finally {
      rmSync(other, { recursive: true, force: true });
    }
  }
});

test("the model is LISA through the pipeline's LISA proxy: lisa-pro, falling back to lisa-vision, 300 s per call", () => {
  assert.equal(job["model"]["provider"], "lisa");
  assert.equal(job["model"]["default"], "lisa-pro");
  const lisa = job["providers"]["lisa"];
  assert.equal(lisa["base_url"], "http://127.0.0.1:4100/v1");
  assert.equal(lisa["request_timeout_seconds"], 300);
  assert.equal(lisa["key_env"], undefined);
  assert.deepEqual(job["fallback_providers"], [{ provider: "lisa", model: "lisa-vision" }]);
  const models = (job["providers"] as Record<string, { models?: unknown }>)["lisa"]?.models;
  assert.deepEqual(models, { "lisa-pro": { supports_vision: true }, "lisa-vision": { supports_vision: true } }, "Hermes passes screenshots on as images");
  assert.deepEqual(job["tool_budget"], { mcp_result_size_chars: 100000 }, "a page is not moved into a file the agent cannot read");
  assert.deepEqual(Object.keys(job["providers"]), ["lisa"]);

  // Pointed at LISA itself (which would need the key in Hermes), refused.
  const other = mkdtempSync(join(tmpdir(), "autopilot-hermes-"));
  try {
    const run = install(other, { ...env, AUTOPILOT_MODEL_URL: "https://chat-1.ki-awz.iisys.de/api/v1" });
    assert.notEqual(run.status, 0);
    assert.match(run.output, /LISA proxy on the pipeline's host/);
  } finally {
    rmSync(other, { recursive: true, force: true });
  }
});

test("the profile's .env holds the variables the profile references, from the launcher's env, readable only by its owner", () => {
  const path = join(home, "profiles/job-autopilot/.env");
  assert.equal(statSync(path).mode & 0o777, 0o600);
  // Exactly the ${NAME} references of mcp_servers, no other variable.
  assert.equal(readFileSync(path, "utf8"), `AUTOPILOT_PIPELINE_TOKEN=${env["AUTOPILOT_PIPELINE_TOKEN"]}\n`);
  assert.ok(!installOutput.includes(env["AUTOPILOT_PIPELINE_TOKEN"] as string));
  assert.equal(existsSync(join(home, ".env")), false, "the default profile gets no .env");
  assert.equal(existsSync(join(home, "config.yaml")), false, "The user's own default profile is left alone");

  // The token changes on every `up`: the next start rewrites the file, and the mode stays.
  const rotated = { ...env, AUTOPILOT_PIPELINE_TOKEN: "rotated token with spaces" };
  const run = install(home, rotated);
  assert.equal(run.status, 0, run.output);
  assert.equal(readFileSync(path, "utf8"), 'AUTOPILOT_PIPELINE_TOKEN="rotated token with spaces"\n');
  assert.equal(statSync(path).mode & 0o777, 0o600);
  assert.ok(!run.output.includes("rotated token"));
  assert.equal(install(home, env).status, 0);
});

test("delegation: up to 8 children, depth 1, children auto-approve (the approvals deny rules still bind them)", () => {
  const d = job["delegation"];
  assert.equal(d["max_concurrent_children"], 8);
  assert.equal(d["oneshot_max_children"], 20, "a headless `hermes chat -q` run may spawn 20 children, not Hermes's default of 2");
  assert.equal(d["max_spawn_depth"], 1);
  assert.equal(d["orchestrator_enabled"], false);
  assert.equal(d["subagent_auto_approve"], true);
});

test("Hermes gets no LISA, Mailflare or vault secret; the token is written only as a reference", () => {
  for (const secret of PIPELINE_SECRETS) assert.ok(!(secret in env), `the installer receives ${secret}`);
  assert.equal(job["mcp_servers"]["pipeline"]["headers"]["Authorization"], "Bearer ${AUTOPILOT_PIPELINE_TOKEN}");
  for (const file of files(home).filter((f) => !f.endsWith("/.env"))) {
    const text = readFileSync(file, "utf8");
    for (const secret of SECRETS) assert.ok(!text.includes(`fake-secret-${secret}`), `${secret} written to ${file}`);
  }
  for (const secret of SECRETS) assert.ok(!installOutput.includes(`fake-secret-${secret}`), `${secret} printed`);

  // Without the token the pipeline would refuse every call: the installer refuses first.
  const other = mkdtempSync(join(tmpdir(), "autopilot-hermes-"));
  try {
    const noToken = { ...env };
    delete noToken["AUTOPILOT_PIPELINE_TOKEN"];
    const run = install(other, noToken);
    assert.notEqual(run.status, 0);
    assert.match(run.output, /AUTOPILOT_PIPELINE_TOKEN/);
    assert.ok(!existsSync(join(other, "profiles/job-autopilot/config.yaml")));
  } finally {
    rmSync(other, { recursive: true, force: true });
  }
});

test("skills: the launcher's read-only copy of hermes/skills (orchestration and apply), nothing in the profile", () => {
  assert.deepEqual(job["skills"]["external_dirs"], ["/repo/runs/hermes-skills/run"]);
  assert.ok(!existsSync(join(home, "profiles/job-autopilot/skills/apply")), "the apply skill is not copied into the profile");
  assert.ok(existsSync(join(root, "hermes/skills/job-autopilot-run/SKILL.md")));
  assert.ok(existsSync(join(home, "profiles/job-autopilot/SOUL.md")));
});

test("the installer writes only its own profile, by name, and rewrites it the same way at every up", () => {
  const before = readFileSync(join(home, "profiles/job-autopilot/config.yaml"), "utf8");
  assert.equal(install(home, env).status, 0);
  assert.equal(readFileSync(join(home, "profiles/job-autopilot/config.yaml"), "utf8"), before);
  // The acceptance run gets a profile of its own next to the real one.
  const other = mkdtempSync(join(tmpdir(), "autopilot-hermes-"));
  try {
    const run = install(other, env, ["--profile", "job-autopilot-acceptance"]);
    assert.equal(run.status, 0, run.output);
    assert.deepEqual(readdirSync(other).sort(), ["profiles"]);
    assert.deepEqual(readdirSync(join(other, "profiles")), ["job-autopilot-acceptance"]);
    assert.notEqual(install(other, env, ["--profile", "../escape"]).status, 0);
  } finally {
    rmSync(other, { recursive: true, force: true });
  }
});

test("without AUTOPILOT_PIPELINE_MCP_URL (development) the pipeline server is a stdio subprocess, its settings passed as references", () => {
  const other = mkdtempSync(join(tmpdir(), "autopilot-hermes-"));
  try {
    const local: Record<string, string> = {
      AUTOPILOT_APP: "/opt/autopilot",
      PLAYWRIGHT_MCP_URL: "http://127.0.0.1:8932/mcp",
      AUTOPILOT_BROWSER_UPSTREAM: "http://127.0.0.1:8931",
      AUTOPILOT_LISA_KEY: "fake-secret-lisa",
      HTTPS_PROXY: "http://proxy.example:3128",
    };
    const run = install(other, local);
    assert.equal(run.status, 0, run.output);
    const config = parse(readFileSync(join(other, "profiles/job-autopilot/config.yaml"), "utf8")) as Config;
    const pipeline = config["mcp_servers"]["pipeline"];
    assert.equal(pipeline["command"], "node");
    assert.deepEqual(pipeline["args"], ["/opt/autopilot/src/pipeline/main.ts"]);
    assert.deepEqual(pipeline["env"], { AUTOPILOT_APP: "${AUTOPILOT_APP}", AUTOPILOT_BROWSER_UPSTREAM: "${AUTOPILOT_BROWSER_UPSTREAM}", AUTOPILOT_LISA_KEY: "${AUTOPILOT_LISA_KEY}", HTTPS_PROXY: "${HTTPS_PROXY}" });
    assert.equal(config["providers"]["lisa"]["base_url"], "http://127.0.0.1:4100/v1");
    // The values live only in the profile's .env (0600), where Hermes resolves the references.
    for (const file of files(other).filter((f) => !f.endsWith("/.env"))) assert.ok(!readFileSync(file, "utf8").includes("fake-secret-lisa"));
    const dotenv = join(other, "profiles/job-autopilot/.env");
    assert.equal(statSync(dotenv).mode & 0o777, 0o600);
    assert.match(readFileSync(dotenv, "utf8"), /^AUTOPILOT_LISA_KEY=fake-secret-lisa$/m);
    assert.ok(!run.output.includes("fake-secret-lisa"));
  } finally {
    rmSync(other, { recursive: true, force: true });
  }
});

test("the orchestration skill drives the run only through pipeline tools", async () => {
  const skill = readFileSync(join(root, "hermes/skills/job-autopilot-run/SKILL.md"), "utf8");
  const pipeline = new PipelineHarness();
  try {
    await pipeline.start();
    const tools = await pipeline.listToolSchemas();
    const names = new Set(tools.map((t) => t.name));
    const args = new Set(tools.flatMap((t) => t.args));
    const named = [...skill.matchAll(/`([a-z][a-z0-9]*(?:_[a-z0-9]+)+)`/g)].map((m) => m[1] as string);
    assert.ok(named.length > 20, "the skill names the tools it uses");
    for (const name of named) {
      // A pipeline tool, one of its arguments, or a Playwright page tool through the proxy.
      const ok = names.has(name) || args.has(name) || (name.startsWith("browser_") && !["browser_evaluate", "browser_run_code", "browser_run_code_unsafe", "browser_install"].includes(name));
      assert.ok(ok, `the skill names ${name}, which is not a pipeline tool or argument`);
    }
    for (const tool of ["start_run", "resume_run", "next_job", "gate_jobs", "next_application", "complete_phase", "flag_job"]) {
      assert.ok(named.includes(tool), `the skill uses ${tool}`);
    }
    // No built-in Hermes tool that reaches the host is ever named.
    assert.doesNotMatch(skill, /`(terminal|read_file|write_file|patch|execute_code|browser_exec|browser_cdp|computer_use|web_search|web_extract)`/);
  } finally {
    await pipeline.dispose();
  }
});

test("the pipeline tools left out of the job profile are tools no agent instruction names", async () => {
  assert.deepEqual(job["mcp_servers"]["pipeline"]["tools"]["exclude"], [...PIPELINE_EXCLUDED]);
  const pipeline = new PipelineHarness();
  try {
    await pipeline.start();
    const names = new Set(await pipeline.listTools());
    for (const tool of PIPELINE_EXCLUDED) assert.ok(names.has(tool), `${tool} is a pipeline tool`);
  } finally {
    await pipeline.dispose();
  }
  const files = [
    join(root, "hermes/SOUL.md"),
    ...readdirSync(join(root, "runbooks")).map((f) => join(root, "runbooks", f)),
    ...readdirSync(join(root, "hermes/skills"), { recursive: true, withFileTypes: true })
      .filter((d) => d.isFile() && d.name.endsWith(".md"))
      .map((d) => join(d.parentPath, d.name)),
  ];
  for (const file of files) {
    const text = readFileSync(file, "utf8");
    for (const tool of PIPELINE_EXCLUDED) assert.doesNotMatch(text, new RegExp(`\\b${tool}\\b`), `${file} names ${tool}, which the agents do not get`);
  }
});

test("no instruction the agents get forbids signing in on company portals: only job boards are never logged into", () => {
  for (const file of ["../hermes/SOUL.md", "../hermes/skills/job-autopilot-run/SKILL.md", "../runbooks/generic.yml"]) {
    const text = readFileSync(new URL(file, import.meta.url), "utf8");
    assert.doesNotMatch(text, /never log in anywhere/i, file);
  }
  const skill = readFileSync(new URL("../hermes/skills/job-autopilot-run/SKILL.md", import.meta.url), "utf8");
  const brief = skill.slice(skill.indexOf("Applying brief"), skill.indexOf("Tailoring brief:")).replace(/\s*\n>?\s*/g, " ");
  assert.match(brief, /company portal/i, "the applying brief, which is what the browser agent reads, says so itself");
  assert.match(brief, /get_account/);
});
