// The Hermes adapter (issue #27) checked through its public seam: the installer the agent
// container runs at start (`node src/hermes/main.ts install`), given the container's own
// environment as compose.yaml and the agent Dockerfile set it. The tests read only what it
// writes into the Hermes home: the job profile, the inert default profile and the skills.

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { fileURLToPath } from "node:url";

import { parse } from "yaml";

import { PipelineHarness } from "./harness.ts";

const root = fileURLToPath(new URL("..", import.meta.url));
const INSTALLER = join(root, "src/hermes/main.ts");

type Config = Record<string, any>;

// The agent container's environment: the Dockerfile's ENV lines, then compose.yaml's agent
// environment, with a fake value for every secret the launcher passes through.
function containerEnv(): Record<string, string> {
  const env: Record<string, string> = {};
  const dockerfile = readFileSync(join(root, "docker/agent/Dockerfile"), "utf8").replace(/\\\n/g, " ");
  for (const line of dockerfile.split("\n").filter((l) => l.startsWith("ENV "))) {
    for (const m of line.slice(4).matchAll(/([A-Z_][A-Z0-9_]*)=(\S+)/g)) env[m[1] as string] = m[2] as string;
  }
  const compose = parse(readFileSync(join(root, "compose.yaml"), "utf8")) as Config;
  for (const [name, value] of Object.entries(compose["services"]["agent"]["environment"] as Record<string, string | null>)) {
    env[name] = value === null ? `fake-secret-${name}` : String(value).replace(/\$\{[A-Z_]+:-([^}]*)\}/g, "$1");
  }
  return env;
}

const SECRETS = ["AUTOPILOT_LISA_KEY", "MAILFLARE_MCP_KEY", "AUTOPILOT_VAULT_KEY", "HERMES_DASHBOARD_BASIC_AUTH_PASSWORD", "HERMES_DASHBOARD_BASIC_AUTH_SECRET"];

function install(home: string, env: Record<string, string>) {
  const out = spawnSync(process.execPath, [INSTALLER, "install", "--home", home], {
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
let inert: Config;
let installOutput: string;

before(() => {
  home = mkdtempSync(join(tmpdir(), "autopilot-hermes-"));
  env = containerEnv();
  const run = install(home, env);
  installOutput = run.output;
  assert.equal(run.status, 0, run.output);
  job = parse(readFileSync(join(home, "profiles/job-autopilot/config.yaml"), "utf8")) as Config;
  inert = parse(readFileSync(join(home, "config.yaml"), "utf8")) as Config;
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

test("the job profile has no local terminal: the Docker backend without a socket, and every command denied", () => {
  assert.equal(job["terminal"]["backend"], "docker");
  assert.equal(job["terminal"]["docker_mount_cwd_to_workspace"], false);
  assert.deepEqual(job["terminal"]["docker_forward_env"], []);
  // The agent container has no Docker socket, so even a re-enabled terminal could not run.
  const compose = parse(readFileSync(join(root, "compose.yaml"), "utf8")) as Config;
  for (const m of compose["services"]["agent"]["volumes"] as { source: string }[]) assert.doesNotMatch(m.source, /docker\.sock/);

  // Unattended: nothing waits for an answer for long, nothing is approved by default.
  const approvals = job["approvals"];
  assert.equal(approvals["mode"], "manual");
  assert.ok(approvals["timeout"] <= 60);
  for (const key of ["cron_mode", "unattended_mode", "single_query_mode"]) assert.equal(approvals[key], "deny", key);
  assert.deepEqual(approvals["deny"], ["*"]);
});

test("MCP servers are the pipeline server and Playwright only, with a timeout that covers a cv command", () => {
  assert.deepEqual(Object.keys(job["mcp_servers"]).sort(), ["pipeline", "playwright"]);
  const pipeline = job["mcp_servers"]["pipeline"];
  assert.equal(pipeline["command"], "node");
  assert.deepEqual(pipeline["args"], ["/opt/autopilot/src/pipeline/main.ts"]);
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
  assert.deepEqual(playwright["tools"]["exclude"], ["browser_evaluate", "browser_run_code", "browser_install"]);

  // Pointed at the browser container directly, the installer refuses and writes nothing.
  for (const url of ["http://browser:8931/mcp", "http://browser:8932/mcp", "http://127.0.0.1:8931/mcp"]) {
    const other = mkdtempSync(join(tmpdir(), "autopilot-hermes-"));
    try {
      const run = install(other, { ...env, PLAYWRIGHT_MCP_URL: url });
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
  assert.deepEqual(Object.keys(job["providers"]), ["lisa"]);
});

test("delegation: up to 8 children, depth 1, a child's approval prompt is denied", () => {
  const d = job["delegation"];
  assert.equal(d["max_concurrent_children"], 8);
  assert.equal(d["max_spawn_depth"], 1);
  assert.equal(d["orchestrator_enabled"], false);
  assert.equal(d["subagent_auto_approve"], false);
});

test("secrets reach the pipeline server as references to the container environment, never as values in a file", () => {
  const forwarded = job["mcp_servers"]["pipeline"]["env"] as Record<string, string>;
  for (const [name, value] of Object.entries(forwarded)) assert.equal(value, `\${${name}}`, name);
  // Every pipeline setting the container has, the three pipeline secrets among them, and
  // the egress proxy for the pipeline's own calls to LISA and Mailflare.
  for (const name of Object.keys(env).filter((n) => n.startsWith("AUTOPILOT_") || n.startsWith("MAILFLARE_"))) {
    assert.ok(name in forwarded, `${name} is forwarded to the pipeline server`);
  }
  // (PLAYWRIGHT_BROWSERS_PATH, from the Hermes base image, goes too when it is set.)
  for (const name of ["HTTPS_PROXY", "NO_PROXY", "NODE_USE_ENV_PROXY"]) assert.ok(name in forwarded, name);
  // Hermes's own sign-in secrets are not the pipeline's.
  assert.ok(!("HERMES_DASHBOARD_BASIC_AUTH_PASSWORD" in forwarded));

  for (const file of files(home)) {
    const text = readFileSync(file, "utf8");
    for (const secret of SECRETS) assert.ok(!text.includes(`fake-secret-${secret}`), `${secret} written to ${file}`);
  }
  for (const secret of SECRETS) assert.ok(!installOutput.includes(`fake-secret-${secret}`), `${secret} printed`);
});

test("skills: the orchestration skill and the Resumes apply skill are linked read-only, never copied", () => {
  assert.deepEqual(job["skills"]["external_dirs"], ["/opt/autopilot/hermes/skills", "/skills/resumes"]);
  const compose = parse(readFileSync(join(root, "compose.yaml"), "utf8")) as Config;
  const mount = (compose["services"]["agent"]["volumes"] as { source: string; target: string; read_only?: boolean }[])
    .find((m) => m.target === "/skills/resumes/apply");
  assert.ok(mount, "the apply skill is mounted");
  assert.equal(mount.read_only, true);
  assert.equal(mount.source, "${AUTOPILOT_APPLY_SKILL:-${AUTOPILOT_RESUMES_DIR}/.claude/skills/apply}");
  assert.ok(!existsSync(join(home, "profiles/job-autopilot/skills/apply")), "the apply skill is not copied");
  assert.ok(existsSync(join(root, "hermes/skills/job-autopilot-run/SKILL.md")));
  assert.ok(existsSync(join(home, "profiles/job-autopilot/SOUL.md")));
});

test("the default profile of the container is inert: no model, no tools, no MCP servers", () => {
  assert.deepEqual(inert["platform_toolsets"]["cli"], []);
  assert.deepEqual(inert["platform_toolsets"]["cron"], []);
  assert.deepEqual(inert["mcp_servers"], {});
  for (const name of HOST_ACTING) assert.ok((inert["agent"]["disabled_toolsets"] as string[]).includes(name), name);
  assert.equal(inert["terminal"]["backend"], "docker");
  assert.deepEqual(inert["approvals"]["deny"], ["*"]);
  assert.equal(inert["model"], undefined);
});

test("the gateway serves the job profile, which the container writes at every start", () => {
  const compose = parse(readFileSync(join(root, "compose.yaml"), "utf8")) as Config;
  assert.deepEqual((compose["services"]["agent"]["command"] as string[]).slice(0, 3), ["-p", "job-autopilot", "serve"]);
  const dockerfile = readFileSync(join(root, "docker/agent/Dockerfile"), "utf8");
  assert.match(dockerfile, /COPY docker\/agent\/hermes-profile\.sh \/etc\/cont-init\.d\/03-job-autopilot-profile/);
  const hook = readFileSync(join(root, "docker/agent/hermes-profile.sh"), "utf8");
  assert.match(hook, /s6-setuidgid hermes node \/opt\/autopilot\/src\/hermes\/main\.ts install/);
  // Installing again replaces the profile with the same content.
  const before = readFileSync(join(home, "profiles/job-autopilot/config.yaml"), "utf8");
  assert.equal(install(home, env).status, 0);
  assert.equal(readFileSync(join(home, "profiles/job-autopilot/config.yaml"), "utf8"), before);
});

test("the pipeline server can move to its own container (#52): an HTTP MCP endpoint with a token reference", () => {
  const other = mkdtempSync(join(tmpdir(), "autopilot-hermes-"));
  try {
    const run = install(other, {
      ...env,
      AUTOPILOT_PIPELINE_MCP_URL: "http://pipeline:8930/mcp",
      AUTOPILOT_MODEL_URL: "http://pipeline:4100/v1",
      PLAYWRIGHT_MCP_URL: "http://pipeline:8932/mcp",
      AUTOPILOT_BROWSER_PROXY: "pipeline:8932",
    });
    assert.equal(run.status, 0, run.output);
    const config = parse(readFileSync(join(other, "profiles/job-autopilot/config.yaml"), "utf8")) as Config;
    assert.deepEqual(config["mcp_servers"]["pipeline"]["url"], "http://pipeline:8930/mcp");
    assert.deepEqual(config["mcp_servers"]["pipeline"]["headers"], { Authorization: "Bearer ${AUTOPILOT_PIPELINE_TOKEN}" });
    assert.equal(config["mcp_servers"]["pipeline"]["env"], undefined);
    assert.equal(config["providers"]["lisa"]["base_url"], "http://pipeline:4100/v1");
    assert.equal(config["mcp_servers"]["playwright"]["url"], "http://pipeline:8932/mcp");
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
      const ok = names.has(name) || args.has(name) || (name.startsWith("browser_") && !["browser_evaluate", "browser_run_code", "browser_install"].includes(name));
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
