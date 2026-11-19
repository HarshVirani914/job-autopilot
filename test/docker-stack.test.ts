// The Docker stack (issue #20) checked through its public seam, compose.yaml and the
// egress proxy's config: what each container mounts, which networks it joins, which
// hosts the proxy lets the agent reach, and which service receives the secrets. When
// Docker is installed, `docker compose config` must also accept and resolve the file.

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

import { parse } from "yaml";

const root = fileURLToPath(new URL("..", import.meta.url));

type Mount = { type: string; source: string; target: string; read_only?: boolean };
type Service = {
  networks?: string[] | Record<string, unknown>;
  volumes?: Mount[];
  environment?: Record<string, string | null>;
  ports?: (string | { host_ip?: string; published?: string; target: number })[];
  command?: string[];
};
type Compose = {
  networks: Record<string, { internal?: boolean } | null>;
  services: Record<string, Service>;
};

const compose = parse(readFileSync(join(root, "compose.yaml"), "utf8")) as Compose;
const service = (name: string): Service => {
  const s = compose.services[name];
  assert.ok(s, `service ${name} exists`);
  return s;
};
const networksOf = (s: Service): string[] =>
  (Array.isArray(s.networks) ? s.networks : Object.keys(s.networks ?? {})).slice().sort();

// Each secret and the one service that may receive it.
const SECRET_OWNER: Record<string, string> = {
  AUTOPILOT_LISA_KEY: "agent",
  MAILFLARE_MCP_KEY: "agent",
  AUTOPILOT_VAULT_KEY: "agent",
  HERMES_DASHBOARD_BASIC_AUTH_PASSWORD: "agent",
  HERMES_DASHBOARD_BASIC_AUTH_SECRET: "agent",
  VNC_PASSWORD: "browser",
};
const SECRETS = Object.keys(SECRET_OWNER);

// The spec's mount list: Resumes profile, stories, library, config and cv read-only;
// applications and library/provisional.yml read-write; documents read-only; and the
// Resumes apply skill read-only, which the Hermes job profile links in (#27).
const AGENT_BINDS = [
  // answers.yml, which the review UI saves Harsh's answers into (#25).
  { source: "./answers.yml", target: "/config/answers.yml", read_only: true },
  { source: "./documents", target: "/documents", read_only: true },
  { source: "${AUTOPILOT_RESUMES_DIR}/applications", target: "/resumes/applications", read_only: false },
  { source: "${AUTOPILOT_RESUMES_DIR}/config", target: "/resumes/config", read_only: true },
  { source: "${AUTOPILOT_RESUMES_DIR}/cv", target: "/resumes/cv", read_only: true },
  { source: "${AUTOPILOT_RESUMES_DIR}/library", target: "/resumes/library", read_only: true },
  { source: "${AUTOPILOT_RESUMES_DIR}/library/provisional.yml", target: "/resumes/library/provisional.yml", read_only: false },
  { source: "${AUTOPILOT_RESUMES_DIR}/profile", target: "/resumes/profile", read_only: true },
  { source: "${AUTOPILOT_RESUMES_DIR}/stories", target: "/resumes/stories", read_only: true },
  { source: "${AUTOPILOT_APPLY_SKILL:-${AUTOPILOT_RESUMES_DIR}/.claude/skills/apply}", target: "/skills/resumes/apply", read_only: true },
];

const binds = (s: Service): { source: string; target: string; read_only: boolean }[] =>
  (s.volumes ?? [])
    .filter((m) => m.type === "bind")
    .map((m) => ({
      // The first mount carries the `:?` error message; compare the plain variable.
      source: m.source.replace(/\$\{AUTOPILOT_RESUMES_DIR:\?[^}]*\}/, "${AUTOPILOT_RESUMES_DIR}"),
      target: m.target,
      read_only: m.read_only === true,
    }))
    .sort((a, b) => a.target.localeCompare(b.target));

test("the agent container bind-mounts exactly the spec's host folders, read-only where it says", () => {
  assert.deepEqual(binds(service("agent")), AGENT_BINDS);
  const volumes = (service("agent").volumes ?? []).filter((m) => m.type === "volume").map((m) => m.target).sort();
  assert.deepEqual(volumes, ["/data/state", "/data/vault", "/opt/data", "/staging"]);
});

test("the review UI bind-mounts only what the morning review needs", () => {
  // The promote command (cv read-only, library read-write), the tracker file for the
  // history, and answers.yml to save answers into (#25). No profile, stories, documents or vault.
  assert.deepEqual(binds(service("review")), [
    { source: "./answers.yml", target: "/config/answers.yml", read_only: false },
    { source: "${AUTOPILOT_RESUMES_DIR}/applications/tracker.yml", target: "/resumes/applications/tracker.yml", read_only: true },
    { source: "${AUTOPILOT_RESUMES_DIR}/cv", target: "/resumes/cv", read_only: true },
    { source: "${AUTOPILOT_RESUMES_DIR}/library", target: "/resumes/library", read_only: false },
  ]);
  assert.equal(service("review").environment?.["AUTOPILOT_ANSWERS"], "/config/answers.yml");
  assert.equal(service("agent").environment?.["AUTOPILOT_ANSWERS"], "/config/answers.yml");
});

test("no other container mounts anything from the host", () => {
  for (const [name, s] of Object.entries(compose.services)) {
    if (name === "agent" || name === "review") continue;
    for (const m of s.volumes ?? []) assert.equal(m.type, "volume", `${name} mounts ${m.target} from a ${m.type}`);
  }
  // The browser keeps its profile, and sees the staged uploads read-only at the agent's
  // path, so the absolute paths the pipeline hands out resolve in both containers.
  const agentStaging = (service("agent").volumes ?? []).find((m) => m.source === "staging");
  assert.equal(agentStaging?.target, "/staging");
  assert.notEqual(agentStaging?.read_only, true);
  const browser = (service("browser").volumes ?? []).map((m) => `${m.source}:${m.target}:${m.read_only === true ? "ro" : "rw"}`);
  assert.deepEqual(browser.sort(), ["browser-profile:/home/browser/profile:rw", "staging:/staging:ro"]);
});

test("the agent is on the internal network only, and only the proxy joins it to the internet for it", () => {
  assert.equal(compose.networks["agent"]?.internal, true);
  for (const name of ["egress", "browser-internet", "ingress"]) {
    assert.notEqual(compose.networks[name]?.internal, true, `${name} has internet`);
  }
  assert.deepEqual(networksOf(service("agent")), ["agent"]);
  assert.deepEqual(networksOf(service("egress")), ["agent", "egress"]);
  assert.deepEqual(networksOf(service("browser")), ["agent", "browser-internet"]);
  assert.deepEqual(networksOf(service("ingress")), ["agent", "ingress"]);
  assert.deepEqual(networksOf(service("review")), ["agent"]);
  assert.deepEqual(networksOf(service("review-ingress")), ["agent", "ingress"]);
  // The ingress forwarders only ever connect to the gateway and the review UI.
  assert.deepEqual(service("ingress").command, ["TCP-LISTEN:9119,fork,reuseaddr", "TCP:agent:9119"]);
  assert.deepEqual(service("review-ingress").command, ["TCP-LISTEN:6090,fork,reuseaddr", "TCP:review:6090"]);
  // The agent's HTTP clients go through the proxy.
  const env = service("agent").environment ?? {};
  assert.equal(env["HTTPS_PROXY"], "http://egress:3128");
  assert.equal(env["NODE_USE_ENV_PROXY"], "1");
});

test("the egress proxy tunnels TLS to LISA and Mailflare only", () => {
  const allowlist = readFileSync(join(root, "docker/egress/allowlist.txt"), "utf8").split("\n").map((l) => l.trim()).filter(Boolean);
  assert.deepEqual(allowlist, ["chat-1.ki-awz.iisys.de", "mailflare.harshvirani-91.workers.dev"]);

  const conf = readFileSync(join(root, "docker/egress/squid.conf"), "utf8")
    .split("\n").map((l) => l.trim()).filter((l) => l && !l.startsWith("#"));
  const access = conf.filter((l) => l.startsWith("http_access"));
  assert.deepEqual(access, [
    "http_access deny !CONNECT",
    "http_access deny !tls_port",
    "http_access allow CONNECT allowlist",
    "http_access deny all",
  ]);
  assert.ok(conf.includes('acl allowlist dstdomain "/etc/squid/allowlist.txt"'));
  assert.ok(conf.includes("acl tls_port port 443"));
  // The TLS handshake must name an allowed host too, so a tunnel to a shared address
  // (Mailflare is on Cloudflare) cannot reach another site.
  assert.deepEqual(conf.filter((l) => l.startsWith("ssl_bump")), [
    "ssl_bump peek step1",
    "ssl_bump splice allowed_sni",
    "ssl_bump terminate all",
  ]);
  assert.ok(conf.includes('acl allowed_sni ssl::server_name "/etc/squid/allowlist.txt"'));
});

test("each secret reaches only the container that needs it, passed through from the launcher", () => {
  for (const [name, s] of Object.entries(compose.services)) {
    const env = s.environment ?? {};
    for (const secret of SECRETS) {
      if (SECRET_OWNER[secret] === name) {
        assert.ok(secret in env, `${name} receives ${secret}`);
        assert.equal(env[secret], null, `${secret} has no value in compose.yaml`);
      } else {
        assert.ok(!(secret in env), `${name} must not receive ${secret}`);
      }
    }
  }
});

test("the agent reaches Playwright MCP only through the pipeline's browser proxy, which forwards to the browser container", () => {
  const env = service("agent").environment ?? {};
  // The proxy removes vault passwords from what the agent reads (#23).
  assert.equal(env["PLAYWRIGHT_MCP_URL"], "http://127.0.0.1:8932/mcp");
  assert.equal(env["AUTOPILOT_BROWSER_PROXY"], "127.0.0.1:8932");
  assert.equal(env["AUTOPILOT_BROWSER_UPSTREAM"], "http://browser:8931");
});

test("published ports listen on the Mac's loopback only", () => {
  const published = Object.entries(compose.services).flatMap(([name, s]) => (s.ports ?? []).map((p) => ({ name, p })));
  assert.deepEqual(published.map((x) => x.name).sort(), ["browser", "ingress", "review-ingress"]);
  for (const { name, p } of published) {
    assert.equal(typeof p, "string");
    assert.match(String(p), /^127\.0\.0\.1:/, `${name} publishes ${String(p)}`);
  }
});

test("the review UI mounts only the state volume of the Docker volumes and gets no secrets", () => {
  const review = service("review");
  assert.deepEqual(
    (review.volumes ?? []).filter((m) => m.type === "volume"),
    [{ type: "volume", source: "state", target: "/data/state" }],
  );
  assert.equal(review.environment?.["AUTOPILOT_BROWSER_UPSTREAM"], "http://browser:8931");
  for (const secret of SECRETS) assert.ok(!(secret in (review.environment ?? {})));
});

test("noVNC needs a password and accepts WebSockets only from its own page", () => {
  const script = readFileSync(join(root, "docker/browser/start.sh"), "utf8")
    .split("\n").filter((l) => !l.trim().startsWith("#")).join("\n");
  assert.doesNotMatch(script, /-nopw/);
  assert.match(script, /x11vnc [^\n]*-localhost [^\n]*-passwdfile "rm:\$pwfile"/);
  assert.match(script, /unset VNC_PASSWORD/);
  assert.match(script, /--auth-plugin websockify\.auth_plugins\.ExpectOrigin --auth-source "\$NOVNC_ORIGINS"/);
  assert.match(script, /\[ -n "\$\{VNC_PASSWORD:-\}" \] \|\| \{/, "refuses to start without a password");
  const env = service("browser").environment ?? {};
  assert.equal(env["NOVNC_ORIGINS"], "http://127.0.0.1:${NOVNC_PORT:-6080} http://localhost:${NOVNC_PORT:-6080}");
  assert.deepEqual(service("browser").ports, ["127.0.0.1:${NOVNC_PORT:-6080}:6080"]);
});

test("Chrome keeps its own sandbox, through a seccomp profile that adds only namespace creation to Docker's default", () => {
  const script = readFileSync(join(root, "docker/browser/start.sh"), "utf8")
    .split("\n").filter((l) => !l.trim().startsWith("#")).join("\n");
  assert.doesNotMatch(script, /--no-sandbox/);
  assert.deepEqual((service("browser") as Service & { security_opt?: string[] }).security_opt, ["seccomp=docker/browser/seccomp.json"]);
  for (const [name, s] of Object.entries(compose.services)) {
    if (name !== "browser") assert.equal((s as Service & { security_opt?: string[] }).security_opt, undefined, `${name} keeps Docker's default profile`);
  }

  type Rule = { names: string[]; action: string; args?: unknown[]; includes?: unknown; excludes?: unknown };
  const profile = JSON.parse(readFileSync(join(root, "docker/browser/seccomp.json"), "utf8")) as { defaultAction: string; syscalls: Rule[] };
  assert.equal(profile.defaultAction, "SCMP_ACT_ERRNO");
  const added = profile.syscalls.at(-1);
  assert.ok(added);
  assert.deepEqual([added.names, added.action, added.args], [["clone", "unshare"], "SCMP_ACT_ALLOW", []]);
  assert.equal(added.includes, undefined);
  // Nothing else is unconditionally allowed that Docker's default keeps behind CAP_SYS_ADMIN.
  const unconditional = new Set(profile.syscalls.filter((r) => r.action === "SCMP_ACT_ALLOW" && r.includes === undefined && r.excludes === undefined && (r.args ?? []).length === 0).flatMap((r) => r.names));
  for (const name of ["mount", "setns", "bpf", "ptrace", "perf_event_open", "keyctl"]) assert.ok(!unconditional.has(name), `${name} is allowed`);
});

const dockerCompose = spawnSync("docker", ["compose", "version"], { encoding: "utf8" });
const hasCompose = dockerCompose.status === 0;

test("docker compose accepts the file and resolves the mounts and secrets", { skip: hasCompose ? false : "docker compose not installed" }, () => {
  const tmp = mkdtempSync(join(tmpdir(), "autopilot-compose-"));
  try {
    const resumes = join(tmp, "Resumes");
    for (const dir of ["profile", "stories", "library", "config", "cv", "applications"]) mkdirSync(join(resumes, dir), { recursive: true });
    writeFileSync(join(resumes, "library/provisional.yml"), "items: []\n");
    const env: NodeJS.ProcessEnv = { ...process.env, AUTOPILOT_RESUMES_DIR: resumes };
    delete env["AUTOPILOT_APPLY_SKILL"];
    for (const secret of SECRETS) env[secret] = `fake-${secret}`;
    const out = spawnSync("docker", ["compose", "-f", join(root, "compose.yaml"), "config", "--format", "json"], { encoding: "utf8", env });
    assert.equal(out.status, 0, out.stderr);
    const config = JSON.parse(out.stdout) as Compose;

    const agent = config.services["agent"];
    assert.ok(agent);
    const resolved = (agent.volumes ?? []).filter((m) => m.type === "bind").map((m) => `${m.source}:${m.target}:${m.read_only === true ? "ro" : "rw"}`).sort();
    assert.deepEqual(resolved, [
      `${join(root, "answers.yml")}:/config/answers.yml:ro`,
      `${join(root, "documents")}:/documents:ro`,
      `${resumes}/applications:/resumes/applications:rw`,
      `${resumes}/config:/resumes/config:ro`,
      `${resumes}/cv:/resumes/cv:ro`,
      `${resumes}/library/provisional.yml:/resumes/library/provisional.yml:rw`,
      `${resumes}/library:/resumes/library:ro`,
      `${resumes}/profile:/resumes/profile:ro`,
      `${resumes}/stories:/resumes/stories:ro`,
      `${resumes}/.claude/skills/apply:/skills/resumes/apply:ro`,
    ].sort());
    for (const [name, s] of Object.entries(config.services)) {
      for (const secret of SECRETS) {
        if (SECRET_OWNER[secret] === name) assert.equal(s.environment?.[secret], `fake-${secret}`);
        else assert.equal(s.environment?.[secret], undefined, `${name} must not receive ${secret}`);
      }
    }
    assert.equal(config.networks["agent"]?.internal, true);

    // Without AUTOPILOT_RESUMES_DIR compose refuses rather than mounting a guessed path.
    const bare: NodeJS.ProcessEnv = { ...process.env };
    delete bare["AUTOPILOT_RESUMES_DIR"];
    const refused = spawnSync("docker", ["compose", "-f", join(root, "compose.yaml"), "config", "--quiet"], { encoding: "utf8", env: bare });
    assert.notEqual(refused.status, 0);
    assert.match(refused.stderr, /AUTOPILOT_RESUMES_DIR/);
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});
