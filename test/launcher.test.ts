// The Mac launcher (scripts/autopilot.sh, issue #20) driven as Harsh runs it, with
// stand-ins for `security`, `docker` and `caffeinate` on PATH: the stand-ins record what
// the launcher hands them, so the tests check that Keychain secrets reach `docker
// compose` as environment variables only, are never printed or put on a command line,
// and that the Mac is kept awake until the end of the run window.

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("..", import.meta.url));

const SECRETS: Record<string, string> = {
  "job-autopilot.lisa": "AUTOPILOT_LISA_KEY",
  "job-autopilot.mailflare": "MAILFLARE_MCP_KEY",
  "job-autopilot.vault": "AUTOPILOT_VAULT_KEY",
  "job-autopilot.gateway": "HERMES_DASHBOARD_BASIC_AUTH_PASSWORD",
  "job-autopilot.gateway-session": "HERMES_DASHBOARD_BASIC_AUTH_SECRET",
  "job-autopilot.vnc": "VNC_PASSWORD",
};
const fakeSecret = (service: string): string => `s3cret-${service.replace(/\W/g, "-")}-value`;

const STUBS: Record<string, string> = {
  // Prints a fake value for `-s <service> -w`, or fails for services in KEYCHAIN_MISSING.
  security: `#!/bin/bash
svc=""; while [ $# -gt 0 ]; do [ "$1" = -s ] && svc="$2"; shift; done
for m in $KEYCHAIN_MISSING; do [ "$m" = "$svc" ] && exit 44; done
printf 's3cret-%s-value\\n' "$(printf '%s' "$svc" | sed 's/[^A-Za-z0-9_]/-/g')"
`,
  // One JSON line per call: argv and the environment the launcher passed.
  docker: `#!/bin/bash
node -e 'const e=process.env; console.log(JSON.stringify({argv:process.argv.slice(1), env:Object.fromEntries(${JSON.stringify(
    [...Object.values(SECRETS), "AUTOPILOT_PIPELINE_TOKEN", "AUTOPILOT_RESUMES_DIR", "CV_PLAYWRIGHT_VERSION"],
  )}.map(k=>[k,e[k]??null]))}))' -- "$@" >> "$DOCKER_LOG"
# Answers for the stale-network check: compose's resolved config, and the project's agent
# network (DOCKER_AGENT_NETWORK: "name|attached containers|subnet"; unset means none).
case " $* " in
  *" config "*) printf 'networks:\\n  agent:\\n    ipam:\\n      config:\\n        - subnet: 10.252.52.0/28\\n          ip_range: 10.252.52.8/29\\n' ;;
  *" network ls "*) [ -n "$DOCKER_AGENT_NETWORK" ] && echo "\${DOCKER_AGENT_NETWORK%%|*}" ;;
  *" network inspect "*) r="\${DOCKER_AGENT_NETWORK#*|}"; echo "\${r%%|*} \${r#*|} " ;;
  *" network rm "*) [ -z "$DOCKER_NETWORK_RM_FAILS" ] || exit 1 ;;
esac
`,
  caffeinate: `#!/bin/bash
echo "$*" >> "$CAFFEINATE_LOG"
`,
};

type DockerCall = { argv: string[]; env: Record<string, string | null> };

type Setup = { repo: string; resumes: string; stubs: string; tmp: string };

function setup(): Setup {
  const tmp = realpathSync(mkdtempSync(join(tmpdir(), "autopilot-launcher-")));
  const repo = join(tmp, "job-autopilot");
  mkdirSync(join(repo, "scripts"), { recursive: true });
  copyFileSync(join(root, "scripts/autopilot.sh"), join(repo, "scripts/autopilot.sh"));
  const resumes = join(tmp, "Resumes");
  for (const dir of ["profile", "stories", "library", "config", "cv/node_modules/playwright", "applications"]) {
    mkdirSync(join(resumes, dir), { recursive: true });
  }
  writeFileSync(join(resumes, "library/provisional.yml"), "items: []\n");
  mkdirSync(join(resumes, ".claude/skills/apply"), { recursive: true });
  writeFileSync(join(resumes, ".claude/skills/apply/SKILL.md"), "---\nname: apply\n---\n");
  writeFileSync(join(resumes, "cv/node_modules/playwright/package.json"), '{\n  "name": "playwright",\n  "version": "1.2.3"\n}\n');
  const stubs = join(tmp, "bin");
  mkdirSync(stubs);
  for (const [name, body] of Object.entries(STUBS)) {
    writeFileSync(join(stubs, name), body);
    chmodSync(join(stubs, name), 0o755);
  }
  return { repo, resumes, stubs, tmp };
}

function launch(s: Setup, args: string[], env: Record<string, string> = {}) {
  const out = spawnSync("bash", [join(s.repo, "scripts/autopilot.sh"), ...args], {
    encoding: "utf8",
    env: {
      PATH: `${s.stubs}:${process.env["PATH"] ?? "/usr/bin:/bin"}`,
      HOME: s.tmp,
      USER: "harsh",
      AUTOPILOT_RESUMES_DIR: s.resumes,
      DOCKER_LOG: join(s.tmp, "docker.log"),
      CAFFEINATE_LOG: join(s.tmp, "caffeinate.log"),
      KEYCHAIN_MISSING: "",
      ...env,
    },
  });
  const read = (f: string): string => (existsSync(join(s.tmp, f)) ? readFileSync(join(s.tmp, f), "utf8") : "");
  // caffeinate is started in the background; give it a moment to record its arguments.
  if (out.status === 0) {
    for (let i = 0; i < 40 && !read("caffeinate.log"); i++) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 50);
  }
  const docker = read("docker.log").split("\n").filter(Boolean).map((l) => JSON.parse(l) as DockerCall);
  return { status: out.status, output: out.stdout + out.stderr, docker, caffeinate: read("caffeinate.log").trim() };
}

test("up passes every Keychain secret to docker compose as an environment variable, never on a command line or in the output", () => {
  const s = setup();
  try {
    mkdirSync(join(s.repo, "runs/collected"), { recursive: true });
    writeFileSync(join(s.repo, "runs/collected/collected.json.gz"), "");
    const run = launch(s, ["up", "--no-fetch"], { AUTOPILOT_CLOCK: "21:30:00" });
    assert.equal(run.status, 0, run.output);

    const up = run.docker.find((c) => c.argv.includes("up"));
    assert.ok(up, "docker compose up was called");
    assert.deepEqual(up.argv.slice(-4), ["up", "--detach", "--build", "--wait"]);
    for (const [service, variable] of Object.entries(SECRETS)) assert.equal(up.env[variable], fakeSecret(service));
    assert.equal(up.env["AUTOPILOT_RESUMES_DIR"], s.resumes);
    assert.equal(up.env["CV_PLAYWRIGHT_VERSION"], "1.2.3");

    // The collected set is copied into the state volume after the stack is up, by a
    // call that no longer carries the secrets.
    const cp = run.docker.find((c) => c.argv.includes("cp"));
    assert.ok(cp, "the collected set is copied in");
    assert.equal(cp.argv.at(-1), "pipeline:/data/state/collected/collected.json.gz");
    for (const variable of Object.values(SECRETS)) assert.equal(cp.env[variable], null);
    assert.equal(cp.env["AUTOPILOT_PIPELINE_TOKEN"], null);

    // A fresh pipeline token for each `up` (#52), never printed or on a command line.
    const token = up.env["AUTOPILOT_PIPELINE_TOKEN"] ?? "";
    assert.match(token, /^[0-9a-f]{64}$/);
    assert.ok(!run.output.includes(token), "token printed");
    for (const call of run.docker) assert.ok(!call.argv.join(" ").includes(token), "token on a command line");
    const again = launch(s, ["up", "--no-fetch"], { AUTOPILOT_CLOCK: "21:30:00" });
    const next = again.docker.filter((c) => c.argv.includes("up")).at(-1)?.env["AUTOPILOT_PIPELINE_TOKEN"];
    assert.match(next ?? "", /^[0-9a-f]{64}$/);
    assert.notEqual(next, token);

    for (const service of Object.keys(SECRETS)) {
      assert.ok(!run.output.includes(fakeSecret(service)), `${service} printed`);
      for (const call of run.docker) assert.ok(!call.argv.join(" ").includes(fakeSecret(service)), `${service} on a command line`);
    }

    // 21:30 to 07:00 is 9.5 hours.
    assert.equal(run.caffeinate, "-i -m -s -t 34200");
    assert.ok(existsSync(join(s.repo, "documents")), "an empty documents/ folder is created for the read-only mount");
  } finally {
    rmSync(s.tmp, { recursive: true, force: true });
  }
});

// Stand-ins for the repository's own fetch script and collect CLI, recording their calls.
function fakeCollection(s: Setup): void {
  writeFileSync(join(s.repo, "scripts/fetch-collection.sh"), `#!/bin/bash\necho fetch >> "$COLLECT_LOG"\n`);
  chmodSync(join(s.repo, "scripts/fetch-collection.sh"), 0o755);
  mkdirSync(join(s.repo, "src/collect"), { recursive: true });
  writeFileSync(join(s.repo, "src/collect/main.ts"), `import { appendFileSync, writeFileSync } from "node:fs";
const args = process.argv.slice(2);
appendFileSync(process.env.COLLECT_LOG, args.join(" ") + "\\n");
if (args[0] === "fresh") process.exit(process.env.SET_FRESH === "1" ? 0 : 1);
if (args[0] === "collect") writeFileSync(args[args.indexOf("--out") + 1], "set");
`);
}

test("up collects the public boards on the Mac when the fetched set is missing or stale, completes a fresh one, and copies it in", () => {
  const s = setup();
  try {
    fakeCollection(s);
    const log = join(s.tmp, "collect.log");
    const set = join(s.repo, "runs/collected/collected.json.gz");
    const run = launch(s, ["up"], { COLLECT_LOG: log, SET_FRESH: "0" });
    assert.equal(run.status, 0, run.output);
    assert.deepEqual(readFileSync(log, "utf8").trim().split("\n"), [
      "fetch",
      `fresh ${set}`,
      `collect --out ${set}.new --previous ${set}`,
    ]);
    assert.equal(readFileSync(set, "utf8"), "set");
    assert.ok(run.docker.some((c) => c.argv.includes("cp")), "the collected set is copied in");

    // A fresh set is completed on the Mac: the sources it skipped or could not read are
    // read here, with the set the Mac had before as the previous one.
    const prev = join(s.repo, "runs/collected/previous.json.gz");
    rmSync(log);
    const again = launch(s, ["up"], { COLLECT_LOG: log, SET_FRESH: "1" });
    assert.equal(again.status, 0, again.output);
    assert.deepEqual(readFileSync(log, "utf8").trim().split("\n"), ["fetch", `fresh ${set}`, `complete ${set} --previous ${prev}`]);
    assert.equal(readFileSync(prev, "utf8"), "set");

    // When the set is stale, the local collection starts from the Mac's previous set.
    rmSync(log);
    const stale = launch(s, ["up"], { COLLECT_LOG: log, SET_FRESH: "0" });
    assert.equal(stale.status, 0, stale.output);
    assert.deepEqual(readFileSync(log, "utf8").trim().split("\n"), ["fetch", `fresh ${set}`, `collect --out ${set}.new --previous ${prev}`]);
  } finally {
    rmSync(s.tmp, { recursive: true, force: true });
  }
});

test("up keeps the Mac awake until --until, rolling over to the next day", () => {
  const s = setup();
  try {
    const run = launch(s, ["up", "--no-fetch", "--until", "23:00"], { AUTOPILOT_CLOCK: "23:30:00" });
    assert.equal(run.status, 0, run.output);
    assert.equal(run.caffeinate, "-i -m -s -t 84600");
    const bad = launch(s, ["up", "--no-fetch", "--until", "7am"]);
    assert.notEqual(bad.status, 0);
  } finally {
    rmSync(s.tmp, { recursive: true, force: true });
  }
});

test("up refuses to start when a Keychain entry is missing, and names it", () => {
  const s = setup();
  try {
    const run = launch(s, ["up", "--no-fetch"], { KEYCHAIN_MISSING: "job-autopilot.mailflare job-autopilot.gateway" });
    assert.equal(run.status, 1);
    assert.match(run.output, /job-autopilot\.mailflare job-autopilot\.gateway/);
    assert.equal(run.docker.length, 0);
    assert.equal(run.caffeinate, "");
  } finally {
    rmSync(s.tmp, { recursive: true, force: true });
  }
});

test("up refuses to start when a mount source is missing, rather than letting Docker create it", () => {
  const s = setup();
  try {
    rmSync(join(s.resumes, "library/provisional.yml"));
    const run = launch(s, ["up", "--no-fetch"]);
    assert.equal(run.status, 1);
    assert.match(run.output, /provisional\.yml/);
    assert.equal(run.docker.length, 0);

    // The apply skill the Hermes job profile links in (#27) is checked the same way.
    writeFileSync(join(s.resumes, "library/provisional.yml"), "items: []\n");
    rmSync(join(s.resumes, ".claude/skills/apply"), { recursive: true });
    const noSkill = launch(s, ["up", "--no-fetch"]);
    assert.equal(noSkill.status, 1);
    assert.match(noSkill.output, /no apply skill at .*\.claude\/skills\/apply/);
    assert.equal(noSkill.docker.length, 0);
  } finally {
    rmSync(s.tmp, { recursive: true, force: true });
  }
});

test("stop halts the run inside the pipeline container, without reading the Keychain or stopping the stack", () => {
  const s = setup();
  try {
    const run = launch(s, ["stop"], { KEYCHAIN_MISSING: Object.keys(SECRETS).join(" ") });
    assert.equal(run.status, 0, run.output);
    assert.equal(run.docker.length, 1);
    const argv = run.docker[0]?.argv ?? [];
    assert.deepEqual(argv.slice(argv.indexOf("exec")), ["exec", "-T", "pipeline", "node", "/opt/autopilot/src/review/stop.ts"]);
    assert.equal(run.caffeinate, "");
  } finally {
    rmSync(s.tmp, { recursive: true, force: true });
  }
});

test("up removes an old agent network whose subnet differs from compose's, when nothing is attached to it", () => {
  const s = setup();
  try {
    const run = launch(s, ["up", "--no-fetch"], { DOCKER_AGENT_NETWORK: "job-autopilot_agent|0|172.19.0.0/16" });
    assert.equal(run.status, 0, run.output);
    assert.match(run.output, /Removing the stale network job-autopilot_agent/);
    const calls = run.docker.map((c) => c.argv.join(" "));
    const rm = calls.findIndex((c) => c.endsWith("network rm job-autopilot_agent"));
    const up = calls.findIndex((c) => / up --detach/.test(c));
    assert.ok(rm >= 0, `the network was removed: ${calls.join(" | ")}`);
    assert.ok(rm < up, "before docker compose up");
  } finally {
    rmSync(s.tmp, { recursive: true, force: true });
  }
});

test("up refuses, naming `down`, when an old agent network still has containers attached", () => {
  const s = setup();
  try {
    const run = launch(s, ["up", "--no-fetch"], { DOCKER_AGENT_NETWORK: "job-autopilot_agent|2|172.19.0.0/16" });
    assert.equal(run.status, 1);
    assert.match(run.output, /job-autopilot_agent.*172\.19\.0\.0\/16.*10\.252\.52\.0\/28.*scripts\/autopilot\.sh down/s);
    assert.ok(!run.docker.some((c) => c.argv.includes("rm") || c.argv.includes("up")), "nothing removed or started");
  } finally {
    rmSync(s.tmp, { recursive: true, force: true });
  }
});

test("up leaves an agent network that already has compose's subnet, and starts when there is none", () => {
  const s = setup();
  try {
    const same = launch(s, ["up", "--no-fetch"], { DOCKER_AGENT_NETWORK: "job-autopilot_agent|3|10.252.52.0/28" });
    assert.equal(same.status, 0, same.output);
    assert.ok(!same.docker.some((c) => c.argv.includes("rm")));
    assert.ok(same.docker.some((c) => c.argv.includes("up")));
    const none = launch(s, ["up", "--no-fetch"]);
    assert.equal(none.status, 0, none.output);
    assert.ok(!none.docker.some((c) => c.argv.includes("rm")));
  } finally {
    rmSync(s.tmp, { recursive: true, force: true });
  }
});

test("acceptance runs its own compose project on scratch copies, without the Mailflare key, then starts Hermes and the checker", () => {
  const s = setup();
  try {
    writeFileSync(join(s.resumes, "applications/tracker.yml"), "- company: Real\n");
    writeFileSync(join(s.resumes, "library/provisional.yml"), "items: [real]\n");
    // The acceptance stack never needs the real Mailflare key.
    const run = launch(s, ["acceptance"], { KEYCHAIN_MISSING: "job-autopilot.mailflare" });
    assert.equal(run.status, 0, run.output);

    // Every compose call names the acceptance project and the override file.
    const compose = run.docker.filter((c) => c.argv[0] === "compose");
    for (const c of compose) {
      assert.equal(c.argv[c.argv.indexOf("-p") + 1], "job-autopilot-acceptance");
      assert.ok(c.argv.some((a) => a.endsWith("/compose.acceptance.yaml")));
    }
    const verbs = compose.map((c) => c.argv.find((a) => ["down", "up", "exec"].includes(a)));
    assert.deepEqual(verbs, ["down", "up", "exec", "exec", "exec"], "a fresh stack, the profile wait, Hermes, then the checker");
    const wait = compose[2]?.argv ?? [];
    assert.deepEqual(wait.slice(wait.indexOf("exec")), [
      "exec", "-T", "agent", "test", "-f", "/opt/data/profiles/job-autopilot/config.yaml", "-a", "-f", "/opt/data/profiles/job-autopilot/.env",
    ]);
    assert.ok(compose[0]?.argv.includes("--volumes"), "the acceptance project's volumes only");
    const up = compose[1];
    assert.equal(up?.env["MAILFLARE_MCP_KEY"], null);
    assert.equal(up?.env["AUTOPILOT_LISA_KEY"], fakeSecret("job-autopilot.lisa"));

    const hermes = compose[3]?.argv ?? [];
    assert.deepEqual(hermes.slice(hermes.indexOf("exec"), hermes.indexOf("-q")), [
      "exec", "-T", "-u", "hermes", "-e", "HOME=/opt/data", "agent", "hermes", "-p", "job-autopilot", "chat", "-Q", "-s", "job-autopilot-run",
    ]);
    assert.match(hermes.at(-1) ?? "", /^Start a dry run now\./);
    const check = compose[4]?.argv ?? [];
    assert.deepEqual(check.slice(check.indexOf("exec")), ["exec", "-T", "review", "node", "/opt/autopilot/src/acceptance/check-main.ts"]);

    // Scratch copies; the real files are left alone.
    const scratch = join(s.repo, "runs/acceptance");
    assert.equal(readFileSync(join(scratch, "applications/tracker.yml"), "utf8"), "- company: Real\n");
    assert.equal(readFileSync(join(scratch, "library/provisional.yml"), "utf8"), "items: [real]\n");
    assert.ok(existsSync(join(scratch, "applications/tracker.md")));

    const live = launch(s, ["acceptance", "--live"]);
    assert.equal(live.status, 0, live.output);
    assert.match(live.docker.filter((c) => c.argv.includes("hermes")).at(-1)?.argv.at(-1) ?? "", /^Start a live run now\./);
  } finally {
    rmSync(s.tmp, { recursive: true, force: true });
  }
});
