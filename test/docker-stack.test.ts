// The Docker stack (issue #20, the pipeline in its own container since #52) checked through
// its public seam, compose.yaml and the egress proxy's config: what each container mounts,
// which networks it joins, which hosts the proxy lets the pipeline reach, and which service
// receives the secrets. When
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
  networks?: string[] | Record<string, { ipv4_address?: string } | null>;
  healthcheck?: { test: string[] };
  depends_on?: string[] | Record<string, { condition?: string }>;
  volumes?: Mount[];
  environment?: Record<string, string | null>;
  ports?: (string | { host_ip?: string; published?: string; target: number })[];
  command?: string[];
};
type Compose = {
  networks: Record<string, { internal?: boolean; ipam?: { config?: { subnet?: string; ip_range?: string }[] } } | null>;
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

// Each secret and the services that may receive it. LISA, Mailflare and the vault are the
// pipeline's alone (#52); the pipeline token, which the launcher generates for each `up`,
// is shared by the pipeline and the agent that calls it.
const SECRET_OWNERS: Record<string, string[]> = {
  AUTOPILOT_LISA_KEY: ["pipeline"],
  MAILFLARE_MCP_KEY: ["pipeline"],
  AUTOPILOT_VAULT_KEY: ["pipeline"],
  AUTOPILOT_PIPELINE_TOKEN: ["agent", "pipeline"],
  HERMES_DASHBOARD_BASIC_AUTH_PASSWORD: ["agent"],
  HERMES_DASHBOARD_BASIC_AUTH_SECRET: ["agent"],
  VNC_PASSWORD: ["browser"],
};
const SECRETS = Object.keys(SECRET_OWNERS);
const PIPELINE_SECRETS = ["AUTOPILOT_LISA_KEY", "MAILFLARE_MCP_KEY", "AUTOPILOT_VAULT_KEY"];
/** The pipeline's fixed address on the `agent` network, the only one it listens on. */
const PIPELINE_IP = "10.252.52.2";

// The spec's mount list, all in the pipeline container: Resumes profile, stories, library,
// config and cv read-only; applications and library/provisional.yml read-write; documents
// and answers.yml read-only (the review UI writes answers.yml, #25). The agent container
// mounts only the Resumes apply skill read-only, which the Hermes job profile links in (#27).
const PIPELINE_BINDS = [
  { source: "./answers.yml", target: "/config/answers.yml", read_only: true },
  { source: "./documents", target: "/documents", read_only: true },
  { source: "${AUTOPILOT_RESUMES_DIR}/applications", target: "/resumes/applications", read_only: false },
  { source: "${AUTOPILOT_RESUMES_DIR}/config", target: "/resumes/config", read_only: true },
  { source: "${AUTOPILOT_RESUMES_DIR}/cv", target: "/resumes/cv", read_only: true },
  { source: "${AUTOPILOT_RESUMES_DIR}/library", target: "/resumes/library", read_only: true },
  { source: "${AUTOPILOT_RESUMES_DIR}/library/provisional.yml", target: "/resumes/library/provisional.yml", read_only: false },
  { source: "${AUTOPILOT_RESUMES_DIR}/profile", target: "/resumes/profile", read_only: true },
  { source: "${AUTOPILOT_RESUMES_DIR}/stories", target: "/resumes/stories", read_only: true },
];
const AGENT_BINDS = [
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

const volumesOf = (s: Service): string[] =>
  (s.volumes ?? []).filter((m) => m.type === "volume").map((m) => `${m.source}:${m.target}`).sort();

test("the pipeline container bind-mounts exactly the spec's host folders, read-only where it says, and holds the run's volumes", () => {
  assert.deepEqual(binds(service("pipeline")), PIPELINE_BINDS);
  assert.deepEqual(volumesOf(service("pipeline")), ["staging:/staging", "state:/data/state", "vault:/data/vault"]);
});

test("the agent container keeps only Hermes data and the apply skill", () => {
  assert.deepEqual(binds(service("agent")), AGENT_BINDS);
  assert.deepEqual(volumesOf(service("agent")), ["hermes-data:/opt/data"]);
  // The cv toolchain, the run state and the pipeline code are not in the agent image.
  const dockerfile = readFileSync(join(root, "docker/agent/Dockerfile"), "utf8").split("\n").filter((l) => !l.trim().startsWith("#")).join("\n");
  assert.doesNotMatch(dockerfile, /playwright|poppler|COPY src \.\/src|\/data\/state|\/data\/vault|\/staging/);
  assert.match(dockerfile, /COPY src\/hermes \.\/src\/hermes/);
  const pipeline = readFileSync(join(root, "docker/pipeline/Dockerfile"), "utf8");
  assert.match(pipeline, /playwright@\$\{CV_PLAYWRIGHT_VERSION\}" install --with-deps chromium/);
  assert.match(pipeline, /poppler-utils/);
  assert.match(pipeline, /ENTRYPOINT \["node", "\/opt\/autopilot\/src\/pipeline\/main\.ts"\]/);
});

test("the review UI bind-mounts only what the morning review needs", () => {
  // The promote command (cv read-only, library read-write), the tracker file for the
  // history, and answers.yml to save answers into (#25). No profile, stories, documents or vault.
  assert.deepEqual(binds(service("review")), [
    { source: "./answers.yml", target: "/config/answers.yml", read_only: false },
    { source: "${AUTOPILOT_RESUMES_DIR}/applications/tracker.md", target: "/resumes/applications/tracker.md", read_only: false },
    { source: "${AUTOPILOT_RESUMES_DIR}/applications/tracker.yml", target: "/resumes/applications/tracker.yml", read_only: false },
    { source: "${AUTOPILOT_RESUMES_DIR}/cv", target: "/resumes/cv", read_only: true },
    { source: "${AUTOPILOT_RESUMES_DIR}/library", target: "/resumes/library", read_only: false },
  ]);
  assert.equal(service("review").environment?.["AUTOPILOT_ANSWERS"], "/config/answers.yml");
  // The pipeline reads answers.yml; the agent container never sees it (#52).
  assert.equal(service("pipeline").environment?.["AUTOPILOT_ANSWERS"], "/config/answers.yml");
  assert.ok(!("AUTOPILOT_ANSWERS" in (service("agent").environment ?? {})));
  // Run summaries (#25) are written by the pipeline, the review UI and `autopilot.sh stop`
  // (in the pipeline container), all from the pipeline image, into the state volume.
  assert.equal((service("review") as Service & { image?: string }).image, "job-autopilot-pipeline");
  const dockerfile = readFileSync(join(root, "docker/pipeline/Dockerfile"), "utf8");
  assert.match(dockerfile, /AUTOPILOT_SUMMARY_DIR=\/data\/state\/summaries/);
  assert.match(readFileSync(join(root, "scripts/autopilot.sh"), "utf8"), /compose exec -T pipeline node \/opt\/autopilot\/src\/review\/stop\.ts/);
  assert.match(readFileSync(join(root, "scripts/autopilot.sh"), "utf8"), /compose exec -T pipeline cat \/data\/vault\/vault\.age/);
});

test("no container but the agent, the pipeline and the review UI mounts anything from the host", () => {
  for (const [name, s] of Object.entries(compose.services)) {
    if (name === "agent" || name === "pipeline" || name === "review") continue;
    for (const m of s.volumes ?? []) assert.equal(m.type, "volume", `${name} mounts ${m.target} from a ${m.type}`);
  }
  // The browser keeps its profile, and sees the staged uploads read-only at the pipeline's
  // path, so the absolute paths the pipeline hands out resolve in both containers.
  const pipelineStaging = (service("pipeline").volumes ?? []).find((m) => m.source === "staging");
  assert.equal(pipelineStaging?.target, "/staging");
  assert.notEqual(pipelineStaging?.read_only, true);
  const browser = (service("browser").volumes ?? []).map((m) => `${m.source}:${m.target}:${m.read_only === true ? "ro" : "rw"}`);
  assert.deepEqual(browser.sort(), ["browser-profile:/home/browser/profile:rw", "staging:/staging:ro"]);
});

test("networks: the agent reaches only the pipeline, only the pipeline reaches the egress proxy, and the browser never reaches the agent", () => {
  for (const name of ["agent", "gateway", "outbound", "browser", "review"]) assert.equal(compose.networks[name]?.internal, true, `${name} is internal`);
  for (const name of ["egress", "browser-internet", "ingress"]) {
    assert.notEqual(compose.networks[name]?.internal, true, `${name} has internet`);
  }
  assert.deepEqual(networksOf(service("agent")), ["agent", "gateway"]);
  assert.deepEqual(networksOf(service("pipeline")), ["agent", "browser", "outbound"]);
  assert.deepEqual(networksOf(service("egress")), ["egress", "outbound"]);
  assert.deepEqual(networksOf(service("browser")), ["browser", "browser-internet"]);
  assert.deepEqual(networksOf(service("review")), ["browser", "review"]);
  assert.deepEqual(networksOf(service("ingress")), ["gateway", "ingress"]);
  assert.deepEqual(networksOf(service("review-ingress")), ["ingress", "review"]);

  // Who shares a network with whom: the agent only with the pipeline and the gateway
  // forwarder; the egress proxy only with the pipeline; the browser never with the agent.
  const peers = (name: string): string[] => {
    const mine = new Set(networksOf(service(name)));
    return Object.entries(compose.services).filter(([other, s]) => other !== name && networksOf(s).some((n) => mine.has(n))).map(([other]) => other).sort();
  };
  assert.deepEqual(peers("agent"), ["ingress", "pipeline"]);
  assert.deepEqual(peers("egress"), ["pipeline"]);
  assert.ok(!peers("browser").includes("agent"));

  // The ingress forwarders only ever connect to the gateway and the review UI.
  assert.deepEqual(service("ingress").command, ["TCP-LISTEN:9119,fork,reuseaddr", "TCP:agent:9119"]);
  assert.deepEqual(service("review-ingress").command, ["TCP-LISTEN:6090,fork,reuseaddr", "TCP:review:6090"]);
  // The pipeline's HTTP clients go through the proxy; the agent has no proxy, no way out.
  const env = service("pipeline").environment ?? {};
  assert.equal(env["HTTPS_PROXY"], "http://egress:3128");
  assert.equal(env["NODE_USE_ENV_PROXY"], "1");
  for (const name of ["HTTP_PROXY", "HTTPS_PROXY", "http_proxy", "https_proxy"]) assert.ok(!(name in (service("agent").environment ?? {})), name);
});

test("the pipeline listens only on its fixed address on the agent network, so the browser and review containers cannot call it", () => {
  const agentNet = compose.networks["agent"]?.ipam?.config?.[0];
  assert.deepEqual(agentNet, { subnet: "10.252.52.0/28", ip_range: "10.252.52.8/29" });
  const nets = service("pipeline").networks as Record<string, { ipv4_address?: string } | null>;
  assert.equal(nets["agent"]?.ipv4_address, PIPELINE_IP);
  const env = service("pipeline").environment ?? {};
  assert.equal(env["AUTOPILOT_PIPELINE_LISTEN"], `${PIPELINE_IP}:8930`);
  assert.equal(env["AUTOPILOT_LISA_PROXY"], `${PIPELINE_IP}:4100`);
  assert.equal(env["AUTOPILOT_BROWSER_PROXY"], `${PIPELINE_IP}:8932`);
  // Healthy once the MCP endpoint refuses a call without the token; the agent waits for it.
  const health = service("pipeline").healthcheck?.test.join(" ") ?? "";
  assert.ok(health.includes(`http://${PIPELINE_IP}:8930/mcp`), health);
  assert.ok(health.includes("401"), health);
  assert.deepEqual(service("agent").depends_on, { pipeline: { condition: "service_healthy" } });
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

test("each secret reaches only the containers that need it, passed through from the launcher", () => {
  for (const [name, s] of Object.entries(compose.services)) {
    const env = s.environment ?? {};
    for (const secret of SECRETS) {
      if (SECRET_OWNERS[secret]?.includes(name)) {
        assert.ok(secret in env, `${name} receives ${secret}`);
        assert.equal(env[secret], null, `${secret} has no value in compose.yaml`);
      } else {
        assert.ok(!(secret in env), `${name} must not receive ${secret}`);
      }
    }
  }
  for (const secret of PIPELINE_SECRETS) assert.ok(!(secret in (service("agent").environment ?? {})), `agent receives ${secret}`);
});

test("the agent reaches the pipeline over HTTP, and Playwright MCP only through the pipeline's browser proxy", () => {
  const env = service("agent").environment ?? {};
  assert.equal(env["AUTOPILOT_PIPELINE_MCP_URL"], "http://pipeline:8930/mcp");
  assert.equal(env["AUTOPILOT_MODEL_URL"], "http://pipeline:4100/v1");
  // The proxy removes vault passwords from what the agent reads (#23).
  assert.equal(env["PLAYWRIGHT_MCP_URL"], "http://pipeline:8932/mcp");
  assert.equal(env["AUTOPILOT_BROWSER_PROXY"], "pipeline:8932");
  assert.equal(env["AUTOPILOT_BROWSER_UPSTREAM"], "http://browser:8931");
  assert.equal(service("pipeline").environment?.["AUTOPILOT_BROWSER_UPSTREAM"], "http://browser:8931");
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
  assert.equal((review as Service & { image?: string }).image, "job-autopilot-pipeline");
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

    const pipeline = config.services["pipeline"];
    assert.ok(pipeline);
    const resolved = (pipeline.volumes ?? []).filter((m) => m.type === "bind").map((m) => `${m.source}:${m.target}:${m.read_only === true ? "ro" : "rw"}`).sort();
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
    ].sort());
    const agentBinds = (config.services["agent"]?.volumes ?? []).filter((m) => m.type === "bind").map((m) => `${m.source}:${m.target}`);
    assert.deepEqual(agentBinds, [`${resumes}/.claude/skills/apply:/skills/resumes/apply`]);
    for (const [name, s] of Object.entries(config.services)) {
      for (const secret of SECRETS) {
        if (SECRET_OWNERS[secret]?.includes(name)) assert.equal(s.environment?.[secret], `fake-${secret}`);
        else assert.equal(s.environment?.[secret], undefined, `${name} must not receive ${secret}`);
      }
    }
    assert.equal(config.networks["agent"]?.internal, true);
    // What `docker inspect` of the agent container would show: no LISA, Mailflare or vault value.
    const agentEnv = JSON.stringify(config.services["agent"]?.environment ?? {});
    for (const secret of PIPELINE_SECRETS) assert.ok(!agentEnv.includes(`fake-${secret}`), `agent gets ${secret}`);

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

test("the acceptance override: its own project and volumes, the mock site and fake Mailflare inside, scratch Resumes writes", { skip: hasCompose ? false : "docker compose not installed" }, () => {
  const tmp = mkdtempSync(join(tmpdir(), "autopilot-acceptance-"));
  try {
    const resumes = join(tmp, "Resumes");
    const scratch = join(tmp, "scratch");
    for (const dir of ["profile", "stories", "library", "config", "cv", "applications"]) mkdirSync(join(resumes, dir), { recursive: true });
    writeFileSync(join(resumes, "library/provisional.yml"), "items: []\n");
    const env: NodeJS.ProcessEnv = { ...process.env, AUTOPILOT_RESUMES_DIR: resumes, AUTOPILOT_ACCEPTANCE_DIR: scratch };
    delete env["AUTOPILOT_APPLY_SKILL"];
    for (const secret of SECRETS) env[secret] = `fake-${secret}`;
    const out = spawnSync(
      "docker",
      ["compose", "-p", "job-autopilot-acceptance", "-f", join(root, "compose.yaml"), "-f", join(root, "compose.acceptance.yaml"), "config", "--format", "json"],
      { encoding: "utf8", env },
    );
    assert.equal(out.status, 0, out.stderr);
    const config = JSON.parse(out.stdout) as Compose & { name: string; volumes: Record<string, { name: string }> };
    assert.equal(config.name, "job-autopilot-acceptance");
    for (const volume of ["state", "vault", "staging", "browser-profile", "hermes-data"]) {
      assert.equal(config.volumes[volume]?.name, `job-autopilot-acceptance_${volume}`, `${volume} is the acceptance stack's own`);
    }

    // The pipeline writes applications and provisional.yml to the scratch copies only.
    const pipeline = config.services["pipeline"];
    assert.ok(pipeline);
    const writable = (pipeline.volumes ?? []).filter((m) => m.type === "bind" && m.read_only !== true).map((m) => `${m.source}:${m.target}`).sort();
    assert.deepEqual(writable, [`${scratch}/applications:/resumes/applications`, `${scratch}/library/provisional.yml:/resumes/library/provisional.yml`]);
    const review = config.services["review"];
    const reviewWritable = (review?.volumes ?? []).filter((m) => m.type === "bind" && m.read_only !== true).map((m) => m.source).sort();
    assert.deepEqual(reviewWritable, [`${scratch}/applications/tracker.md`, `${scratch}/applications/tracker.yml`]);

    // The fake Mailflare's key, never the real one; every origin on the mock site.
    const e = pipeline.environment ?? {};
    assert.equal(e["MAILFLARE_MCP_KEY"], "acceptance-mailflare-key");
    assert.equal(e["MAILFLARE_MCP_URL"], "http://mailflare:4320/mcp");
    for (const [name, value] of Object.entries(e)) {
      if (/^AUTOPILOT_[A-Z]+_(BOARDS|API)$/.test(name) && name !== "AUTOPILOT_LISA_API") assert.match(value ?? "", /^http:\/\/mock-site:8080\//, name);
    }
    // Its own subnet, with every listener on the pipeline's address there.
    assert.deepEqual(config.networks["agent"]?.ipam?.config, [{ subnet: "10.252.53.0/28", ip_range: "10.252.53.8/29" }]);
    const ip = (pipeline.networks as Record<string, { ipv4_address?: string }>)["agent"]?.ipv4_address;
    assert.equal(ip, "10.252.53.2");
    for (const name of ["AUTOPILOT_PIPELINE_LISTEN", "AUTOPILOT_BROWSER_PROXY", "AUTOPILOT_LISA_PROXY"]) assert.match(e[name] ?? "", /^10\.252\.53\.2:/);
    assert.match(pipeline.healthcheck?.test.join(" ") ?? "", /10\.252\.53\.2:8930/);
    assert.match(e["NO_PROXY"] ?? "", /mock-site/);

    // The mock services have no way out: internal networks only, no mounts, no secrets.
    for (const name of ["mock-site", "mailflare"]) {
      const s = config.services[name];
      assert.ok(s, `${name} exists`);
      for (const n of networksOf(s)) assert.equal(config.networks[n]?.internal, true, `${name} on ${n}`);
      assert.deepEqual(s.volumes ?? [], [], `${name} mounts nothing`);
      for (const secret of SECRETS) assert.equal(s.environment?.[secret], undefined);
    }
    assert.deepEqual(networksOf(config.services["mock-site"] as Service), ["browser", "mock"]);
    assert.deepEqual(networksOf(config.services["mailflare"] as Service), ["mock"]);
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});
