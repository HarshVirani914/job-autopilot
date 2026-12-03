// The Mac launcher (scripts/otium.sh) driven as the user runs it, with stand-ins for
// `security`, `node`, `hermes`, `curl` and `caffeinate` on PATH. The `node` stand-in
// records each process the launcher starts (its arguments and its AUTOPILOT_*, MAILFLARE_*,
// MOCK_* and PLAYWRIGHT_* environment) and then stays up like a server, so the tests check
// which process gets which Keychain secret, that no secret is printed or put on a command
// line, and that the Mac is kept awake while a run runs.

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, copyFileSync, cpSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("..", import.meta.url));

const SECRETS: Record<string, string> = {
  "otium.model": "AUTOPILOT_MODEL_KEY",
  "otium.mailflare": "MAILFLARE_MCP_KEY",
  "otium.vault": "AUTOPILOT_VAULT_KEY",
};
const fakeSecret = (service: string): string => `s3cret-${service.replace(/\W/g, "-")}-value`;
/** What the stand-in Keychain holds as the pipeline token: 64 hex characters, as `otium secrets ensure` makes it. */
const KEYCHAIN_TOKEN = "7a".repeat(32);

const STUBS: Record<string, string> = {
  // Prints a fake value for `-s <service> -w`, or fails for services in KEYCHAIN_MISSING.
  security: `#!/bin/bash
svc=""; while [ $# -gt 0 ]; do [ "$1" = -s ] && svc="$2"; shift; done
for m in $KEYCHAIN_MISSING; do [ "$m" = "$svc" ] && exit 44; done
[ "$svc" = otium.pipeline-token ] && { echo ${"7a".repeat(32)}; exit 0; }
printf 's3cret-%s-value\\n' "$(printf '%s' "$svc" | sed 's/[^A-Za-z0-9_]/-/g')"
`,
  // The version check, the collect CLI and the settings read (run for real: the test repository has a stand-in or none),
  // and every other script: one JSON line, then a server stays up, a one-shot command exits.
  node: `#!/bin/bash
[ "$1" = -p ] && { echo 26; exit 0; }
# The secrets ensure command makes the pipeline token in the Keychain; the stand-in Keychain already has one.
[ "$1" = src/cli/main.ts ] && [ "$2" = secrets ] && exit 0
case "$1" in */collect/main.ts|src/collect/main.ts|src/cli/main.ts) exec "$REAL_NODE" "$@" ;; esac
"$REAL_NODE" -e 'const e=process.env; console.log(JSON.stringify({argv:process.argv.slice(1), cwd:process.cwd(), env:Object.fromEntries(Object.entries(e).filter(([k])=>/^(AUTOPILOT_|MAILFLARE_|MOCK_|PLAYWRIGHT_)/.test(k)))}))' -- "$@" >> "$NODE_LOG"
case "$1" in
  */pipeline/main.ts|*/acceptance/pipeline.ts|*/review/main.ts|*/cli.js|*/mock-site/main.ts|*/mailflare-main.ts) exec sleep 30 ;;
  */acceptance/check-main.ts) [ -n "$FAIL_CHECK" ] && exit 1 ;;
esac
exit 0
`,
  claude: `#!/bin/bash
exit 0
`,
  hermes: `#!/bin/bash
"$REAL_NODE" -e 'console.log(JSON.stringify({argv:process.argv.slice(1)}))' -- "$@" >> "$HERMES_LOG"
`,
  curl: `#!/bin/bash
printf 401
`,
  caffeinate: `#!/bin/bash
echo "$*" >> "$CAFFEINATE_LOG"
`,
};

type Call = { argv: string[]; cwd: string; env: Record<string, string> };

type Setup = { repo: string; data: string; stubs: string; tmp: string };

function setup(): Setup {
  const tmp = realpathSync(mkdtempSync(join(tmpdir(), "autopilot-launcher-")));
  const repo = join(tmp, "otium");
  mkdirSync(join(repo, "scripts"), { recursive: true });
  copyFileSync(join(root, "scripts/otium.sh"), join(repo, "scripts/otium.sh"));
  cpSync(join(root, "hermes/skills"), join(repo, "hermes/skills"), { recursive: true });
  mkdirSync(join(repo, "node_modules/@playwright/mcp"), { recursive: true });
  writeFileSync(join(repo, "node_modules/@playwright/mcp/cli.js"), "");
  mkdirSync(join(repo, "web/dist"), { recursive: true });
  writeFileSync(join(repo, "web/dist/index.html"), "");
  // The acceptance run's inputs: the fictional user, never the real data below.
  cpSync(join(root, "examples/user-data"), join(repo, "examples/user-data"), { recursive: true });
  mkdirSync(join(tmp, "Applications/Google Chrome.app"), { recursive: true });
  const data = join(tmp, "user-data");
  for (const dir of ["profile", "stories", "library", "config", "applications"]) {
    mkdirSync(join(data, dir), { recursive: true });
  }
  writeFileSync(join(data, "library/provisional.yml"), "items: []\n");
  const stubs = join(tmp, "bin");
  mkdirSync(stubs);
  for (const [name, body] of Object.entries(STUBS)) {
    writeFileSync(join(stubs, name), body);
    chmodSync(join(stubs, name), 0o755);
  }
  return { repo, data, stubs, tmp };
}

function launch(s: Setup, args: string[], env: Record<string, string> = {}) {
  const read = (f: string): string => (existsSync(join(s.tmp, f)) ? readFileSync(join(s.tmp, f), "utf8") : "");
  for (const f of ["node.log", "hermes.log", "caffeinate.log"]) rmSync(join(s.tmp, f), { force: true });
  const out = spawnSync("bash", [join(s.repo, "scripts/otium.sh"), ...args], {
    encoding: "utf8",
    env: {
      PATH: `${s.stubs}:${process.env["PATH"] ?? "/usr/bin:/bin"}`,
      HOME: s.tmp,
      USER: "alex",
      REAL_NODE: process.execPath,
      AUTOPILOT_DATA: s.data,
      NODE_LOG: join(s.tmp, "node.log"),
      HERMES_LOG: join(s.tmp, "hermes.log"),
      CAFFEINATE_LOG: join(s.tmp, "caffeinate.log"),
      KEYCHAIN_MISSING: "",
      ...env,
    },
  });
  // caffeinate is started in the background; give it a moment to record its arguments.
  if (out.status === 0 && args[0] === "up") {
    for (let i = 0; i < 40 && !read("caffeinate.log"); i++) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 50);
    // The services start in the background too, the review UI last; on a slow CI runner its
    // stub may not have logged yet when the script returns.
    for (let i = 0; i < 100 && !read("node.log").includes("src/review/main.ts"); i++) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 50);
  }
  const lines = (f: string) => read(f).split("\n").filter(Boolean).map((l) => JSON.parse(l));
  return {
    status: out.status,
    output: out.stdout + out.stderr,
    node: lines("node.log") as Call[],
    hermes: (lines("hermes.log") as { argv: string[] }[]).map((c) => c.argv),
    caffeinate: read("caffeinate.log").trim(),
  };
}

const script = (c: Call): string => c.argv[0] ?? "";
const started = (calls: Call[], suffix: string): Call => {
  const call = calls.find((c) => script(c).endsWith(suffix));
  assert.ok(call, `${suffix} was started: ${calls.map(script).join(", ")}`);
  return call;
};

function cleanup(s: Setup): void {
  launch(s, ["down"]);
  launch(s, ["acceptance-down"]);
  spawnSync("chmod", ["-R", "u+w", s.tmp]);
  rmSync(s.tmp, { recursive: true, force: true });
}

test("up starts the browser, the pipeline and the review UI as processes; only the pipeline gets the Keychain secrets", () => {
  const s = setup();
  try {
    const run = launch(s, ["up", "--no-fetch"], { AUTOPILOT_CLOCK: "21:30:00", MAILFLARE_MCP_URL: "https://mail.example.test/mcp" });
    assert.equal(run.status, 0, run.output);

    const browser = started(run.node, "/node_modules/@playwright/mcp/cli.js");
    assert.ok(browser.argv.includes("--browser") && browser.argv.includes("chrome"), "the Mac's own Chrome");
    assert.equal(browser.argv[browser.argv.indexOf("--host") + 1], "127.0.0.1");
    assert.equal(browser.argv[browser.argv.indexOf("--port") + 1], "8931");
    assert.equal(browser.argv[browser.argv.indexOf("--user-data-dir") + 1], join(s.repo, "runs/browser-profile"));
    assert.equal(browser.cwd, join(s.repo, "runs/staging"), "uploads come from the staging folder");
    const flag = (name: string): string | undefined => browser.argv[browser.argv.indexOf(name) + 1];
    assert.equal(flag("--snapshot-mode"), "none", "no page snapshot, passwords included, is written to disk");
    assert.equal(flag("--codegen"), "none");
    assert.equal(flag("--console-level"), "error", "what pages log is not kept on disk, errors aside");
    assert.ok(browser.argv.includes("--no-webmcp"), "a page adds no tools and no text of its own ahead of its snapshot");
    assert.equal(flag("--timeout-action"), "10000");
    assert.equal(flag("--timeout-settle"), "1000");
    const config = JSON.parse(readFileSync(new URL("../scripts/playwright-mcp.json", import.meta.url), "utf8")) as unknown;
    assert.deepEqual(config, { browser: { contextOptions: { locateOnlyVisible: true } } }, "a hidden duplicate button is never the target");
    assert.equal(flag("--config"), join(s.repo, "scripts/playwright-mcp.json"));

    const pipeline = started(run.node, "src/pipeline/main.ts");
    for (const [service, variable] of Object.entries(SECRETS)) assert.equal(pipeline.env[variable], fakeSecret(service));
    assert.equal(pipeline.env["AUTOPILOT_IMAP_PASSWORD"], undefined, "only the configured mailbox's secret is read");
    assert.equal(pipeline.env["AUTOPILOT_PIPELINE_LISTEN"], "127.0.0.1:8930");
    assert.equal(pipeline.env["AUTOPILOT_BROWSER_PROXY"], "127.0.0.1:8932");
    assert.equal(pipeline.env["AUTOPILOT_BROWSER_UPSTREAM"], "http://127.0.0.1:8931");
    assert.equal(pipeline.env["AUTOPILOT_MODEL_PROXY"], "127.0.0.1:4100");
    assert.equal(pipeline.env["AUTOPILOT_MODEL_API"], "", "no built-in model endpoint: the user chooses one");
    assert.equal(pipeline.env["AUTOPILOT_MODEL_MODELS"], "");
    assert.equal(pipeline.env["AUTOPILOT_DATA"], s.data);
    assert.equal(pipeline.env["AUTOPILOT_RESUMES"], undefined);
    assert.equal(pipeline.env["AUTOPILOT_STATE_DB"], join(s.repo, "runs/state.db"));
    assert.equal(pipeline.env["AUTOPILOT_VAULT"], join(s.repo, "runs/vault.age"));

    // One pipeline token for the live stack, kept in the Keychain: to the pipeline and the Hermes profile only.
    const token = pipeline.env["AUTOPILOT_PIPELINE_TOKEN"] ?? "";
    assert.equal(token, KEYCHAIN_TOKEN);
    const profile = started(run.node, "src/hermes/main.ts");
    assert.deepEqual(profile.argv.slice(1), ["install", "--home", join(s.tmp, ".hermes"), "--profile", "otium"]);
    assert.equal(profile.env["AUTOPILOT_PIPELINE_TOKEN"], token);
    assert.equal(profile.env["AUTOPILOT_PIPELINE_MCP_URL"], "http://127.0.0.1:8930/mcp");
    assert.equal(profile.env["PLAYWRIGHT_MCP_URL"], "http://127.0.0.1:8932/mcp", "Hermes reaches Playwright only through the browser proxy");
    // A read-only copy of hermes/skills, so Hermes's skill_manage cannot change them.
    assert.equal(profile.env["AUTOPILOT_RUN_SKILLS"], join(s.repo, "runs/hermes-skills/run"));
    const applyCopy = join(s.repo, "runs/hermes-skills/run/apply/SKILL.md");
    assert.match(readFileSync(applyCopy, "utf8"), /^---\nname: apply\n/);
    assert.ok(!lstatSync(join(s.repo, "runs/hermes-skills/run")).isSymbolicLink());
    assert.equal(statSync(applyCopy).mode & 0o222, 0, "the apply skill copy is read-only");
    assert.equal(statSync(join(s.repo, "runs/hermes-skills/run/otium-run/SKILL.md")).mode & 0o222, 0);

    // Every other process gets no secret at all.
    for (const call of run.node.filter((c) => c !== pipeline)) {
      for (const variable of Object.values(SECRETS)) assert.equal(call.env[variable], undefined, `${script(call)} gets ${variable}`);
      if (call !== profile) assert.equal(call.env["AUTOPILOT_PIPELINE_TOKEN"], undefined, `${script(call)} gets the token`);
    }
    const review = started(run.node, "src/review/main.ts");
    assert.equal(review.env["AUTOPILOT_REVIEW_LISTEN"], "127.0.0.1:6090");
    assert.equal(review.env["AUTOPILOT_STATE_DB"], join(s.repo, "runs/state.db"));
    assert.equal(review.env["AUTOPILOT_NOVNC_URL"], "");
    // The Vault page reads the key from the Keychain when the user opens it; the review never gets it at start.
    assert.equal(review.env["AUTOPILOT_VAULT"], join(s.repo, "runs/vault.age"));
    assert.equal(review.env["AUTOPILOT_VAULT_KEYCHAIN"], "1");
    assert.equal(review.env["AUTOPILOT_VAULT_KEY"], undefined);

    // Never printed, never on a command line.
    for (const secret of [token, ...Object.keys(SECRETS).map(fakeSecret)]) {
      assert.ok(!run.output.includes(secret), "a secret was printed");
      for (const call of run.node) assert.ok(!call.argv.join(" ").includes(secret), `a secret on ${script(call)}'s command line`);
    }

    // A second `up` refuses while the processes run; after `down` it starts with the same token, so a Hermes gateway that outlives the stack is not refused.
    const twice = launch(s, ["up", "--no-fetch"]);
    assert.equal(twice.status, 1);
    assert.match(twice.output, /already running.*otium stop first/);
    const down = launch(s, ["down"]);
    assert.equal(down.status, 0, down.output);
    for (const name of ["pipeline", "browser", "review"]) assert.ok(!existsSync(join(s.repo, `runs/services/${name}.pid`)), name);
    const again = launch(s, ["up", "--no-fetch"]);
    assert.equal(again.status, 0, again.output);
    const next = started(again.node, "src/pipeline/main.ts").env["AUTOPILOT_PIPELINE_TOKEN"];
    assert.match(next ?? "", /^[0-9a-f]{64}$/);
    assert.equal(next, token);
    assert.ok(!existsSync(join(s.repo, "runs/services/pipeline.token")), "no copy of the token is left in a file");

    // The pipeline keeps the Mac awake for as long as a run runs, at any hour; up itself holds nothing.
    assert.equal(started(run.node, "src/pipeline/main.ts").env["AUTOPILOT_KEEP_AWAKE"], "1");
    assert.equal(run.caffeinate, "");
    assert.ok(existsSync(join(s.data, "documents")), "an empty documents/ folder is created in the user data directory");
  } finally {
    cleanup(s);
  }
});

test("run starts tonight's run through Hermes in the otium profile, live or dry", () => {
  const s = setup();
  try {
    const before = launch(s, ["run", "live"]);
    assert.equal(before.status, 1);
    assert.match(before.output, /otium start first/);

    assert.equal(launch(s, ["up", "--no-fetch"]).status, 0);
    const run = launch(s, ["run", "live"]);
    assert.equal(run.status, 0, run.output);
    // Hermes runs in the background: wait for its whole line.
    const logged = (): boolean => existsSync(join(s.tmp, "hermes.log")) && readFileSync(join(s.tmp, "hermes.log"), "utf8").endsWith("\n");
    for (let i = 0; i < 80 && !logged(); i++) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 50);
    const hermes = readFileSync(join(s.tmp, "hermes.log"), "utf8").trim().split("\n").map((l) => JSON.parse(l).argv as string[]);
    assert.deepEqual(hermes.at(-1), ["-p", "otium", "chat", "-Q", "-s", "otium-run", "-q", "Start a live run now."]);
    assert.equal(launch(s, ["run", "tonight"]).status, 2);
  } finally {
    cleanup(s);
  }
});

test("run --core starts the run on the new core, in a Hermes profile of its own that reaches the core's tools", () => {
  const s = setup();
  try {
    assert.equal(launch(s, ["up", "--no-fetch"]).status, 0);
    const run = launch(s, ["run", "dry", "--core"]);
    assert.equal(run.status, 0, run.output);
    const profile = started(run.node, "src/hermes/main.ts");
    assert.deepEqual(profile.argv.slice(1), ["install", "--home", join(s.tmp, ".hermes"), "--profile", "otium-core"]);
    assert.equal(profile.env["AUTOPILOT_PIPELINE_MCP_URL"], "http://127.0.0.1:8930/core/mcp");
    assert.equal(profile.env["PLAYWRIGHT_MCP_URL"], "http://127.0.0.1:8932/mcp");
    assert.equal(profile.env["AUTOPILOT_PIPELINE_TOKEN"], KEYCHAIN_TOKEN);
    assert.ok(!run.output.includes(KEYCHAIN_TOKEN), "a secret was printed");
    assert.ok(existsSync(join(s.repo, "runs/hermes-skills/run/otium-core/SKILL.md")));
    const logged = (): boolean => existsSync(join(s.tmp, "hermes.log")) && readFileSync(join(s.tmp, "hermes.log"), "utf8").endsWith("\n");
    for (let i = 0; i < 80 && !logged(); i++) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 50);
    const hermes = readFileSync(join(s.tmp, "hermes.log"), "utf8").trim().split("\n").map((l) => JSON.parse(l).argv as string[]);
    assert.deepEqual(hermes.at(-1), ["-p", "otium-core", "chat", "-Q", "-s", "otium-core", "-q", "Start a dry run now."]);
    assert.equal(launch(s, ["run", "dry", "--kern"]).status, 2);
  } finally {
    cleanup(s);
  }
});

test("schedule installs a daily launchd job that starts a night with nightly; nightly starts the stack first when it is down", () => {
  const s = setup();
  const agents = join(s.tmp, "LaunchAgents");
  const launchctlLog = join(s.tmp, "launchctl.log");
  writeFileSync(join(s.stubs, "launchctl"), `#!/bin/bash\necho "$*" >> '${launchctlLog}'\n`);
  chmodSync(join(s.stubs, "launchctl"), 0o755);
  const env = { AUTOPILOT_LAUNCH_AGENTS: agents, AUTOPILOT_CLOCK: "22:30:00" };
  const plistPath = join(agents, "dev.otium.nightly.plist");
  try {
    assert.match(launch(s, ["schedule", "status"], env).output, /No scheduled run/);
    assert.equal(launch(s, ["schedule", "25:00", "live"], env).status, 1);
    assert.equal(launch(s, ["schedule", "22:30", "live", "someday"], env).status, 1);
    assert.equal(launch(s, ["schedule", "22:30", "tonight"], env).status, 1);
    assert.ok(!existsSync(plistPath), "nothing installed on a refused time or mode");

    const set = launch(s, ["schedule", "07:05", "dry"], env);
    assert.equal(set.status, 0, set.output);
    const plist = readFileSync(plistPath, "utf8");
    assert.match(plist, /<key>Hour<\/key><integer>7<\/integer><key>Minute<\/key><integer>5<\/integer>/);
    assert.ok(plist.includes(`<string>${join(s.repo, "scripts/otium.sh")}</string><string>nightly</string><string>dry</string>`));
    assert.match(launch(s, ["schedule", "status"], env).output, /A dry run every day at 07:05\./);
    assert.match(readFileSync(launchctlLog, "utf8"), /^bootstrap gui\/\d+ .*dev\.otium\.nightly\.plist$/m);

    // Named days: one calendar entry per weekday (launchd: 1 is Monday), read back in the same words.
    const days = launch(s, ["schedule", "15:20", "live", "mon,wed,fri"], env);
    assert.equal(days.status, 0, days.output);
    const weekly = readFileSync(plistPath, "utf8");
    assert.deepEqual([...weekly.matchAll(/<key>Weekday<\/key><integer>(\d)<\/integer><key>Hour<\/key><integer>15<\/integer><key>Minute<\/key><integer>20<\/integer>/g)].map((m) => m[1]), ["1", "3", "5"]);
    assert.match(launch(s, ["schedule", "status"], env).output, /A live run on mon, wed, fri at 15:20\./);
    assert.equal(launch(s, ["schedule", "weekends", "live"], env).status, 1, "days come after the mode");
    const weekdays = launch(s, ["schedule", "09:00", "dry", "weekdays"], env);
    assert.equal(weekdays.status, 0, weekdays.output);
    assert.equal([...readFileSync(plistPath, "utf8").matchAll(/<key>Weekday<\/key>/g)].length, 5);
    launch(s, ["schedule", "07:05", "dry"], env);
    assert.ok(!readFileSync(plistPath, "utf8").includes("Weekday"), "every day is one calendar entry without a weekday");

    // The schedule's job: the stack is down, so nightly starts it, then the run.
    fakeCollection(s);
    const night = launch(s, ["nightly", "live"], { ...env, AUTOPILOT_CLOCK: "07:05:00", COLLECT_LOG: join(s.tmp, "collect.log"), SET_FRESH: "1" });
    assert.equal(night.status, 0, night.output);
    started(night.node, "src/pipeline/main.ts");
    const logged = (): boolean => existsSync(join(s.tmp, "hermes.log")) && readFileSync(join(s.tmp, "hermes.log"), "utf8").endsWith("\n");
    for (let i = 0; i < 80 && !logged(); i++) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 50);
    const hermes = readFileSync(join(s.tmp, "hermes.log"), "utf8").trim().split("\n").map((l) => JSON.parse(l).argv as string[]);
    assert.equal(hermes.at(-1)?.at(-1), "Start a live run now.");

    const off = launch(s, ["schedule", "off"], env);
    assert.equal(off.status, 0, off.output);
    assert.ok(!existsSync(plistPath));
    assert.match(readFileSync(launchctlLog, "utf8"), /^bootout gui\/\d+\/dev\.otium\.nightly$/m);
  } finally {
    cleanup(s);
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

test("up collects the public boards on the Mac when the fetched set is missing or stale, and completes a fresh one", () => {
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
    launch(s, ["down"]);

    // A fresh set is completed on the Mac: the sources it skipped or could not read are
    // read here, with the set the Mac had before as the previous one.
    const prev = join(s.repo, "runs/collected/previous.json.gz");
    rmSync(log);
    const again = launch(s, ["up"], { COLLECT_LOG: log, SET_FRESH: "1" });
    assert.equal(again.status, 0, again.output);
    assert.deepEqual(readFileSync(log, "utf8").trim().split("\n"), ["fetch", `fresh ${set}`, `complete ${set} --previous ${prev}`]);
    assert.equal(readFileSync(prev, "utf8"), "set");
    launch(s, ["down"]);

    // When the set is stale, the local collection starts from the Mac's previous set.
    rmSync(log);
    const stale = launch(s, ["up"], { COLLECT_LOG: log, SET_FRESH: "0" });
    assert.equal(stale.status, 0, stale.output);
    assert.deepEqual(readFileSync(log, "utf8").trim().split("\n"), ["fetch", `fresh ${set}`, `collect --out ${set}.new --previous ${prev}`]);
  } finally {
    cleanup(s);
  }
});

test("up keeps the Mac awake until --until, rolling over to the next day", () => {
  const s = setup();
  try {
    const run = launch(s, ["up", "--no-fetch", "--until", "23:00"], { AUTOPILOT_CLOCK: "23:30:00" });
    assert.equal(run.status, 0, run.output);
    assert.equal(run.caffeinate, "-i -m -s -t 84600");
    launch(s, ["down"]);
    const bad = launch(s, ["up", "--no-fetch", "--until", "7am"]);
    assert.notEqual(bad.status, 0);
  } finally {
    cleanup(s);
  }
});

test("autopilot.env supplies the settings the environment leaves unset, and the environment wins", () => {
  const s = setup();
  try {
    writeFileSync(
      join(s.repo, "autopilot.env"),
      `# settings\n\nAUTOPILOT_DATA=${s.data}\nMAILFLARE_MCP_URL=https://mail.example.test/mcp\nAUTOPILOT_LISA_API=https://llm.example.test/api\n`,
    );
    const fromFile = launch(s, ["up", "--no-fetch"], { AUTOPILOT_DATA: "", AUTOPILOT_CLOCK: "21:30:00" });
    assert.equal(fromFile.status, 0, fromFile.output);
    let pipeline = started(fromFile.node, "src/pipeline/main.ts");
    assert.equal(pipeline.env["AUTOPILOT_DATA"], s.data);
    assert.equal(pipeline.env["MAILFLARE_MCP_URL"], "https://mail.example.test/mcp");
    assert.equal(pipeline.env["AUTOPILOT_MODEL_API"], "https://llm.example.test/api", "the older AUTOPILOT_LISA_API name is read");
    launch(s, ["down"]);

    const set = launch(s, ["up", "--no-fetch"], { AUTOPILOT_CLOCK: "21:30:00", MAILFLARE_MCP_URL: "https://other.example.test/mcp" });
    assert.equal(set.status, 0, set.output);
    pipeline = started(set.node, "src/pipeline/main.ts");
    assert.equal(pipeline.env["MAILFLARE_MCP_URL"], "https://other.example.test/mcp", "the environment wins");
    launch(s, ["down"]);

    writeFileSync(join(s.repo, "autopilot.env"), "export AUTOPILOT_DATA=/x\n");
    const bad = launch(s, ["status"]);
    assert.equal(bad.status, 1);
    assert.match(bad.output, /autopilot\.env: not a KEY=VALUE line/);
  } finally {
    cleanup(s);
  }
});

test("the IMAP mailbox gets its password from the Keychain; without a mailbox no mail secret is needed", () => {
  const s = setup();
  try {
    const imap = launch(s, ["up", "--no-fetch"], {
      AUTOPILOT_CLOCK: "21:30:00",
      AUTOPILOT_IMAP_HOST: "imap.gmail.com",
      AUTOPILOT_IMAP_USER: "alex@gmail.com",
      MAILFLARE_MCP_URL: "https://mail.example.test/mcp",
      KEYCHAIN_MISSING: "otium.mailflare",
    });
    assert.equal(imap.status, 0, imap.output);
    let pipeline = started(imap.node, "src/pipeline/main.ts");
    assert.equal(pipeline.env["AUTOPILOT_IMAP_PASSWORD"], fakeSecret("otium.imap"));
    assert.equal(pipeline.env["AUTOPILOT_IMAP_HOST"], "imap.gmail.com");
    assert.equal(pipeline.env["MAILFLARE_MCP_KEY"], undefined);
    for (const call of imap.node.filter((c) => c !== pipeline)) assert.equal(call.env["AUTOPILOT_IMAP_PASSWORD"], undefined, script(call));
    assert.doesNotMatch(imap.output, /s3cret/);
    launch(s, ["down"]);

    const none = launch(s, ["up", "--no-fetch"], { AUTOPILOT_CLOCK: "21:30:00", KEYCHAIN_MISSING: "otium.mailflare otium.imap" });
    assert.equal(none.status, 0, none.output);
    pipeline = started(none.node, "src/pipeline/main.ts");
    assert.equal(pipeline.env["MAILFLARE_MCP_KEY"], undefined);
    assert.equal(pipeline.env["AUTOPILOT_IMAP_PASSWORD"], undefined);
    launch(s, ["down"]);

    const missing = launch(s, ["up", "--no-fetch"], { AUTOPILOT_IMAP_HOST: "imap.gmail.com", KEYCHAIN_MISSING: "otium.imap" });
    assert.equal(missing.status, 1);
    assert.match(missing.output, /missing from the login Keychain: otium\.imap/);

    const bad = launch(s, ["up", "--no-fetch"], { AUTOPILOT_MAIL: "gmail" });
    assert.equal(bad.status, 1);
    assert.match(bad.output, /AUTOPILOT_MAIL must be imap, mailflare or none/);
  } finally {
    cleanup(s);
  }
});

test("up refuses to start when a Keychain entry is missing, and names it", () => {
  const s = setup();
  try {
    const run = launch(s, ["up", "--no-fetch"], {
      MAILFLARE_MCP_URL: "https://mail.example.test/mcp",
      KEYCHAIN_MISSING: "otium.mailflare otium.vault",
    });
    assert.equal(run.status, 1);
    assert.match(run.output, /otium\.mailflare otium\.vault/);
    assert.equal(run.node.length, 0, "nothing started");
    assert.equal(run.caffeinate, "");
  } finally {
    cleanup(s);
  }
});

test("up refuses to start when a user data folder or Chrome is missing", () => {
  const s = setup();
  try {
    rmSync(join(s.data, "library/provisional.yml"));
    const run = launch(s, ["up", "--no-fetch"]);
    assert.equal(run.status, 1);
    assert.match(run.output, /provisional\.yml/);
    assert.equal(run.node.length, 0);

    writeFileSync(join(s.data, "library/provisional.yml"), "items: []\n");
    rmSync(join(s.data, "stories"), { recursive: true });
    const noStories = launch(s, ["up", "--no-fetch"]);
    assert.equal(noStories.status, 1);
    assert.match(noStories.output, /missing .*\/stories/);
    assert.equal(noStories.node.length, 0);

    mkdirSync(join(s.data, "stories"));
    rmSync(s.data, { recursive: true });
    const noData = launch(s, ["up", "--no-fetch"]);
    assert.match(noData.output, /user data directory not found .*copy examples\/user-data/);
    for (const dir of ["profile", "stories", "library", "config", "applications"]) mkdirSync(join(s.data, dir), { recursive: true });
    writeFileSync(join(s.data, "library/provisional.yml"), "items: []\n");
    rmSync(join(s.tmp, "Applications"), { recursive: true });
    if (!existsSync("/Applications/Google Chrome.app")) {
      const noChrome = launch(s, ["up", "--no-fetch"]);
      assert.equal(noChrome.status, 1);
      assert.match(noChrome.output, /Google Chrome not found/);
    }
  } finally {
    cleanup(s);
  }
});

test("stop halts the run from the state database, without reading the Keychain or stopping the processes", () => {
  const s = setup();
  try {
    const run = launch(s, ["stop"], { KEYCHAIN_MISSING: Object.keys(SECRETS).join(" ") });
    assert.equal(run.status, 0, run.output);
    assert.equal(run.node.length, 1);
    assert.deepEqual(run.node[0]?.argv, ["src/review/stop.ts"]);
    assert.equal(run.node[0]?.env["AUTOPILOT_STATE_DB"], join(s.repo, "runs/state.db"));
    assert.equal(run.caffeinate, "");
  } finally {
    cleanup(s);
  }
});

test("acceptance --agent claude starts the night with the dashboard's launch code and the same agent for the apply-only run", () => {
  const s = setup();
  try {
    const run = launch(s, ["acceptance", "--agent", "claude", "--model", "opus", "--effort", "high"], { AUTOPILOT_ACCEPTANCE_KEEP: "1" });
    assert.equal(run.status, 0, run.output);
    const launched = started(run.node, "src/acceptance/launch.ts");
    assert.equal(launched.argv[launched.argv.indexOf("--agent") + 1], "claude");
    assert.equal(launched.argv[launched.argv.indexOf("--model") + 1], "opus");
    assert.equal(launched.argv[launched.argv.indexOf("--effort") + 1], "high");
    assert.ok(!launched.argv.some((a) => /^a{64}$/.test(a)), "the token is never an argument");
    assert.equal(run.hermes.find((h) => h.includes("chat")), undefined, "Hermes is not started");
    const review = started(run.node, "src/review/main.ts");
    assert.equal(review.env["AUTOPILOT_AGENT"], "claude");
    assert.equal(review.env["AUTOPILOT_AGENT_MODEL"], "opus");
    const check = started(run.node, "src/acceptance/check-main.ts");
    assert.equal(check.argv[check.argv.indexOf("--agent") + 1], "claude");
    assert.equal(check.argv[check.argv.indexOf("--model") + 1], "opus");
    assert.equal(check.argv[check.argv.indexOf("--effort") + 1], "high");
  } finally {
    cleanup(s);
  }
});

test("acceptance runs its own processes on other ports on a scratch copy of the user data, without the Mailflare key, then Hermes and the checker", () => {
  const s = setup();
  try {
    writeFileSync(join(s.data, "applications/tracker.yml"), "- company: Real\n");
    writeFileSync(join(s.data, "library/provisional.yml"), "items: [real]\n");
    // The acceptance run never needs the real Mailflare key.
    const run = launch(s, ["acceptance"], { KEYCHAIN_MISSING: "otium.mailflare", AUTOPILOT_ACCEPTANCE_KEEP: "1", AUTOPILOT_MODEL_MODELS: "main-model,fast-model" });
    assert.equal(run.status, 0, run.output);
    const scratch = join(s.repo, "runs/acceptance");

    const pipeline = started(run.node, "src/acceptance/pipeline.ts");
    assert.equal(pipeline.env["AUTOPILOT_PIPELINE_LISTEN"], "127.0.0.1:8940");
    assert.equal(pipeline.env["AUTOPILOT_BROWSER_PROXY"], "127.0.0.1:8942");
    assert.equal(pipeline.env["AUTOPILOT_MODEL_KEY"], fakeSecret("otium.model"));
    assert.equal(pipeline.env["MAILFLARE_MCP_KEY"], "acceptance-mailflare-key");
    // No notification reaches the user's Mac during the run, from either process.
    assert.equal(pipeline.env["AUTOPILOT_NOTIFY"], "off");
    assert.equal(started(run.node, "src/review/main.ts").env["AUTOPILOT_NOTIFY"], "off");
    assert.equal(pipeline.env["MAILFLARE_MCP_URL"], "http://127.0.0.1:4320/mcp");
    assert.equal(pipeline.env["AUTOPILOT_GREENHOUSE_BOARDS"], "http://127.0.0.1:4319/greenhouse");
    assert.equal(pipeline.env["AUTOPILOT_DATA"], join(scratch, "data"));
    assert.equal(pipeline.env["AUTOPILOT_STATE_DB"], join(scratch, "state.db"));
    assert.equal(pipeline.env["AUTOPILOT_ANSWERS"], join(scratch, "answers.yml"));
    assert.equal(started(run.node, "src/mock-site/main.ts").env["MOCK_SITE_LOCAL_LINKS"], "1");
    assert.equal(started(run.node, "src/mock-site/main.ts").env["MOCK_SITE_ONLY"], "scenario", "the night lists only the scenario's postings");
    started(run.node, "src/mock-site/mailflare-main.ts");
    const browser = started(run.node, "/cli.js");
    assert.equal(browser.argv[browser.argv.indexOf("--user-data-dir") + 1], join(scratch, "browser-profile"));
    assert.equal(started(run.node, "src/review/main.ts").env["AUTOPILOT_REVIEW_LISTEN"], "127.0.0.1:6091");
    const profile = started(run.node, "src/hermes/main.ts");
    assert.equal(profile.argv.at(-1), "otium-acceptance");
    assert.equal(profile.env["AUTOPILOT_PIPELINE_MCP_URL"], "http://127.0.0.1:8940/core/mcp");
    assert.deepEqual(Object.keys(JSON.parse(readFileSync(join(scratch, "board-sessions.json"), "utf8"))), ["linkedin", "xing", "stepstone", "indeed"], "the mock boards ask for no login");

    const hermes = run.hermes.find((h) => h.includes("chat")) ?? [];
    assert.deepEqual(hermes.slice(0, hermes.indexOf("-q")), ["-p", "otium-acceptance", "chat", "-Q", "-s", "otium-core"]);
    assert.match(hermes.at(-1) ?? "", /^Start a dry run now\./);
    const check = started(run.node, "src/acceptance/check-main.ts");
    assert.deepEqual(check.argv.slice(1), [
      "--site", "http://127.0.0.1:4319", "--data", join(scratch, "data"), "--pipeline", join(scratch, "config/pipeline.yml"),
      "--review", "http://127.0.0.1:6091/", "--morning", join(scratch, "morning.json"), "--result", join(scratch, "result.json"),
      "--agent", "hermes", "--started", check.argv[check.argv.indexOf("--started") + 1] ?? "", "--model", "main-model",
      "--keep-dir", join(s.repo, "runs/acceptance-results"), "--answer", check.argv[check.argv.indexOf("--answer") + 1] ?? "",
    ]);
    assert.match(check.argv[check.argv.indexOf("--started") + 1] ?? "", /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ$/);
    assert.ok(!run.node.some((c) => script(c).endsWith("src/acceptance/morning.ts")), "a dry run flags nothing, so it has no morning");

    // The run reads the fictional example user, never the real data, which is left alone.
    assert.ok(!existsSync(join(scratch, "data/applications/tracker.yml")), "the scratch tracker starts empty, with no tracker file");
    assert.equal(readFileSync(join(scratch, "data/library/provisional.yml"), "utf8"), readFileSync(join(root, "examples/user-data/library/provisional.yml"), "utf8"));
    assert.match(readFileSync(join(scratch, "data/profile/personal_profile.yml"), "utf8"), /Alex/);
    assert.match(readFileSync(join(scratch, "answers.yml"), "utf8"), /acc-work-authorization/);
    assert.equal(pipeline.env["AUTOPILOT_DOCUMENTS_CONFIG"], join(scratch, "data/documents.yml"));
    assert.equal(pipeline.env["AUTOPILOT_DOCUMENTS"], join(scratch, "data/documents"));
    assert.equal(readFileSync(join(s.data, "applications/tracker.yml"), "utf8"), "- company: Real\n");
    assert.equal(readFileSync(join(s.data, "library/provisional.yml"), "utf8"), "items: [real]\n");

    const live = launch(s, ["acceptance", "--live"], { AUTOPILOT_ACCEPTANCE_KEEP: "1" });
    assert.equal(live.status, 0, live.output);
    assert.match(live.output, /about 30 to 60 minutes and uses your agent's quota or paid tokens/, "the command states time and cost before it starts");
    // The acceptance token is a constant, so a Hermes gateway that outlived the first run and
    // kept its token is still accepted by the next run's pipeline.
    assert.equal(pipeline.env["AUTOPILOT_PIPELINE_TOKEN"], "ac".repeat(32));
    assert.equal(started(live.node, "src/acceptance/pipeline.ts").env["AUTOPILOT_PIPELINE_TOKEN"], "ac".repeat(32));
    assert.match(live.hermes.find((h) => h.includes("chat"))?.at(-1) ?? "", /^Start a live run now\./);
    // A live run goes on with the user's morning, then checks again for that stage.
    const morning = started(live.node, "src/acceptance/morning.ts");
    assert.deepEqual(morning.argv.slice(1), ["--site", "http://127.0.0.1:4319", "--review", "http://127.0.0.1:6091/", "--data", join(scratch, "data"), "--out", join(scratch, "morning.json")]);
    const chats = live.hermes.filter((h) => h.includes("chat"));
    assert.equal(chats.length, 2, "the same agent is started again after the morning");
    assert.match(chats[1]?.at(-1) ?? "", /handed back/);
    const checks = live.node.filter((c) => script(c).endsWith("src/acceptance/check-main.ts"));
    assert.deepEqual(checks.map((c) => c.argv.includes("--stage") ? c.argv[c.argv.indexOf("--stage") + 1] : "night"), ["night", "morning"]);
  } finally {
    cleanup(s);
  }
});

/** Files under the real user data and the real state that must not change, as name and content. */
function snapshot(s: Setup): Record<string, string> {
  const out: Record<string, string> = {};
  const walk = (dir: string): void => {
    for (const name of readdirSync(dir, { withFileTypes: true })) {
      const path = join(dir, name.name);
      if (name.isDirectory()) walk(path);
      else out[path] = readFileSync(path, "utf8");
    }
  };
  walk(s.data);
  return out;
}

test("a passed acceptance run keeps only its result: the scratch state, the services' logs and the Hermes sessions are removed, the user's data is untouched", () => {
  const s = setup();
  try {
    mkdirSync(join(s.repo, "runs/acceptance-results"), { recursive: true });
    writeFileSync(join(s.repo, "runs/acceptance-results/2026-11-20-hermes-main-model.json"), "{}\n");
    const before = snapshot(s);
    const run = launch(s, ["acceptance", "--live"]);
    assert.equal(run.status, 0, run.output);
    assert.match(run.output, /Acceptance passed\. Only the result stays/);
    assert.deepEqual(snapshot(s), before, "the user's data is unchanged");
    const left = readdirSync(join(s.repo, "runs"));
    assert.deepEqual(left.filter((f) => f.includes("acceptance")), ["acceptance-results"], "nothing named acceptance but the results is left");
    assert.ok(readdirSync(join(s.repo, "runs/services")).every((f) => !f.startsWith("acceptance-")), "the services' acceptance logs are removed");
    assert.deepEqual(readdirSync(join(s.repo, "runs/acceptance-results")), ["2026-11-20-hermes-main-model.json"]);
    const prune = run.hermes.find((h) => h.includes("prune")) ?? [];
    assert.deepEqual(prune.slice(0, 4), ["-p", "otium-acceptance", "sessions", "prune"], "only the acceptance profile's sessions");
  } finally {
    cleanup(s);
  }
});

test("a failed acceptance run keeps its files for finding out why, and says how to remove them", () => {
  const s = setup();
  try {
    const run = launch(s, ["acceptance", "--live"], { FAIL_CHECK: "1" });
    assert.notEqual(run.status, 0);
    assert.match(run.output, /a criterion failed/);
    assert.ok(existsSync(join(s.repo, "runs/acceptance")), "the scratch state stays");
    assert.ok(!run.hermes.some((h) => h.includes("prune")), "the Hermes sessions stay too");
  } finally {
    cleanup(s);
  }
});

test("acceptance clean removes the files, the kept results and the Hermes acceptance profile", () => {
  const s = setup();
  try {
    assert.equal(launch(s, ["acceptance", "--live"], { AUTOPILOT_ACCEPTANCE_KEEP: "1" }).status, 0);
    mkdirSync(join(s.repo, "runs/acceptance-results"), { recursive: true });
    writeFileSync(join(s.repo, "runs/acceptance-results/r.json"), "{}\n");
    const clean = launch(s, ["acceptance", "clean"]);
    assert.equal(clean.status, 0, clean.output);
    assert.deepEqual(readdirSync(join(s.repo, "runs")).filter((f) => f.includes("acceptance")), []);
    assert.deepEqual(clean.hermes.find((h) => h.includes("delete")), ["profile", "delete", "-y", "otium-acceptance"]);
  } finally {
    cleanup(s);
  }
});

test("on-demand install puts launchd on the usual ports with one kept token; up --on-demand starts the stack behind them, once", () => {
  const s = setup();
  copyFileSync(join(root, "scripts/on-demand-relay.sh"), join(s.repo, "scripts/on-demand-relay.sh"));
  const agents = join(s.tmp, "LaunchAgents");
  const launchctlLog = join(s.tmp, "launchctl.log");
  writeFileSync(join(s.stubs, "launchctl"), `#!/bin/bash\necho "$*" >> '${launchctlLog}'\n`);
  chmodSync(join(s.stubs, "launchctl"), 0o755);
  const env = { AUTOPILOT_LAUNCH_AGENTS: agents, AUTOPILOT_CLOCK: "15:00:00" };
  try {
    // The model proxy's launchd job was called lisa before the rename; install removes it.
    mkdirSync(agents, { recursive: true });
    writeFileSync(join(agents, "dev.otium.lisa.plist"), "old\n");
    const install = launch(s, ["on-demand", "install"], env);
    assert.equal(install.status, 0, install.output);
    assert.ok(!existsSync(join(agents, "dev.otium.lisa.plist")), "the earlier job is removed");
    const jobs: Record<string, [string, string]> = { pipeline: ["8930", "18930"], "browser-proxy": ["8932", "18932"], "model-proxy": ["4100", "14100"], review: ["6090", "16090"] };
    for (const [name, [front, back]] of Object.entries(jobs)) {
      const plist = readFileSync(join(agents, `dev.otium.${name}.plist`), "utf8");
      assert.match(plist, new RegExp(`<key>SockServiceName</key><string>${front}</string>`));
      assert.match(plist, /<key>SockNodeName<\/key><string>127\.0\.0\.1<\/string>/, "loopback only");
      assert.ok(plist.includes(`<string>${join(s.repo, "scripts/on-demand-relay.sh")}</string><string>${back}</string>`), name);
      assert.match(plist, /<key>AbandonProcessGroup<\/key><true\/>/, "the stack outlives the relay");
    }
    assert.equal(readFileSync(launchctlLog, "utf8").split("\n").filter((l) => l.startsWith("bootstrap")).length, 4);
    const token = KEYCHAIN_TOKEN;
    assert.ok(!existsSync(join(s.repo, "runs/services/pipeline.token")), "the token is in the Keychain, not a file");
    const profile = started(install.node, "src/hermes/main.ts");
    assert.equal(profile.env["AUTOPILOT_PIPELINE_TOKEN"], token);
    assert.equal(profile.env["AUTOPILOT_PIPELINE_MCP_URL"], "http://127.0.0.1:8930/mcp", "Hermes uses the launchd ports");
    assert.equal(profile.env["AUTOPILOT_MODEL_PROXY"], "127.0.0.1:4100");
    assert.ok(!install.output.includes(token), "the token is not printed");

    // The relay's start: the services listen behind launchd, with the Keychain token, and the profile is left alone.
    const up = launch(s, ["up", "--on-demand"], env);
    assert.equal(up.status, 0, up.output);
    const pipeline = started(up.node, "src/pipeline/main.ts");
    assert.equal(pipeline.env["AUTOPILOT_PIPELINE_LISTEN"], "127.0.0.1:18930");
    assert.equal(pipeline.env["AUTOPILOT_BROWSER_PROXY"], "127.0.0.1:18932");
    assert.equal(pipeline.env["AUTOPILOT_MODEL_PROXY"], "127.0.0.1:14100");
    assert.equal(pipeline.env["AUTOPILOT_FRONT_PORTS"], "18930:8930,18932:8932,14100:4100,16090:6090");
    assert.equal(pipeline.env["AUTOPILOT_REVIEW_URL"], "http://127.0.0.1:6090/");
    assert.equal(pipeline.env["AUTOPILOT_PIPELINE_TOKEN"], token);
    assert.equal(pipeline.env["AUTOPILOT_IDLE_DOWN_MINUTES"], "60");
    assert.equal(pipeline.env["AUTOPILOT_ACTIVITY_FILE"], join(s.repo, "runs/services/activity"));
    assert.match(pipeline.env["AUTOPILOT_IDLE_DOWN_COMMAND"] ?? "", /scripts\/otium\.sh' down/);
    const review = started(up.node, "src/review/main.ts");
    assert.equal(review.env["AUTOPILOT_REVIEW_LISTEN"], "127.0.0.1:16090");
    assert.equal(review.env["AUTOPILOT_ACTIVITY_FILE"], join(s.repo, "runs/services/activity"));
    assert.equal(started(up.node, "/node_modules/@playwright/mcp/cli.js").argv.includes("8931"), true);
    assert.equal(up.node.some((c) => script(c).endsWith("src/hermes/main.ts")), false, "a running chat's profile is not rewritten");

    // With the stack up, another connection's start does nothing.
    const again = launch(s, ["up", "--on-demand"], env);
    assert.equal(again.status, 0, again.output);
    assert.deepEqual(again.node, []);

    const removed = launch(s, ["on-demand", "uninstall"], env);
    assert.equal(removed.status, 0, removed.output);
    for (const name of Object.keys(jobs)) assert.ok(!existsSync(join(agents, `dev.otium.${name}.plist`)), name);
    assert.ok(!existsSync(join(s.repo, "runs/services/pipeline.pid")), "the stack is stopped");
    assert.equal(readFileSync(launchctlLog, "utf8").split("\n").filter((l) => l.startsWith("bootout")).length, 10, "four jobs and the earlier lisa job, at install and at uninstall");
    const plain = launch(s, ["up", "--on-demand"], env);
    assert.equal(plain.status, 1);
    assert.match(plain.output, /on-demand install/);
  } finally {
    cleanup(s);
  }
});
