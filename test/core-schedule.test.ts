// The schedule of the new core: a launchd job that starts a harness headless to work a run.
// launchctl, the launch agents folder and the harnesses are stand-ins, so nothing of the
// user's real launch agents or harnesses is touched, and the current pipeline's own schedule
// is checked to be left as it was.

import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";

import { startCore, type Surface } from "./core-kit.ts";

const OLD = '<?xml version="1.0"?><plist><dict><key>Label</key><string>dev.otium.nightly</string></dict></plist>\n';

function machine(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), "otium-schedule-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const home = join(dir, "home");
  const agents = join(dir, "agents");
  mkdirSync(home);
  mkdirSync(agents);
  writeFileSync(join(agents, "dev.otium.nightly.plist"), OLD);
  const calls = join(dir, "calls");
  const harnessLog = join(dir, "harness");
  const mode = join(dir, "mode");
  writeFileSync(calls, "");
  writeFileSync(harnessLog, "");
  writeFileSync(mode, "0");
  const script = (name: string, body: string): string => {
    const file = join(dir, name);
    writeFileSync(file, `#!/bin/sh\n${body}\n`);
    chmodSync(file, 0o755);
    return file;
  };
  const env = {
    HOME: home,
    AUTOPILOT_LAUNCH_AGENTS: agents,
    AUTOPILOT_LAUNCHCTL: script("launchctl", `echo "$*" >> "${calls}"`),
    AUTOPILOT_CLAUDE_COMMAND: script("claude", `echo "$*" >> "${harnessLog}"\nif [ "$(cat "${mode}")" = "1" ]; then echo "boom: not logged in"; exit 3; fi`),
    AUTOPILOT_CODEX_COMMAND: script("codex", `echo "codex $*" >> "${harnessLog}"`),
  };
  return { dir, agents, env, calls: () => readFileSync(calls, "utf8").trim().split("\n").filter(Boolean), harness: () => readFileSync(harnessLog, "utf8"), fail: (on: boolean) => writeFileSync(mode, on ? "1" : "0") };
}

async function done(surface: Surface, command: string, input: Record<string, unknown> = {}): Promise<Record<string, any>> {
  const answer = await surface.give(command, input);
  assert.equal(answer.refused, null, `${command}: ${answer.refused}`);
  return answer.data;
}

test("the schedule is set, shown and removed, and the current pipeline's schedule is left alone", async (t) => {
  const m = machine(t);
  const { http, cli } = await startCore(t, { env: m.env });
  assert.equal((await done(http, "get_schedule"))["schedule"], null);

  await done(cli, "set_schedule", { harness: "claude", days: ["mon", "wed"], time: "22:30" });
  const shown = (await done(http, "get_schedule"))["schedule"];
  assert.deepEqual({ harness: shown.harness, days: shown.days, time: shown.time, dryRun: shown.dryRun, lastStart: shown.lastStart }, { harness: "claude", days: ["mon", "wed"], time: "22:30", dryRun: true, lastStart: null });
  const plist = readFileSync(join(m.agents, "dev.otium.core-run.plist"), "utf8");
  assert.match(plist, /<key>Weekday<\/key><integer>1<\/integer><key>Hour<\/key><integer>22<\/integer><key>Minute<\/key><integer>30<\/integer>/);
  assert.match(plist, /<key>Weekday<\/key><integer>3<\/integer>/);
  assert.ok(!plist.includes("pipeline-token") || !/Bearer|[0-9a-f]{40}/.test(plist));
  assert.ok(m.calls().some((c) => c.startsWith("bootstrap gui/") && c.endsWith("dev.otium.core-run.plist")), m.calls().join("\n"));

  await done(http, "set_schedule", { harness: "codex", days: ["sat"], time: "07:05", dry_run: false });
  const changed = (await done(http, "get_schedule"))["schedule"];
  assert.deepEqual({ harness: changed.harness, days: changed.days, time: changed.time, dryRun: changed.dryRun }, { harness: "codex", days: ["sat"], time: "07:05", dryRun: false });

  await done(cli, "remove_schedule");
  assert.equal((await done(http, "get_schedule"))["schedule"], null);
  assert.ok(!existsSync(join(m.agents, "dev.otium.core-run.plist")));
  assert.equal(readFileSync(join(m.agents, "dev.otium.nightly.plist"), "utf8"), OLD);
  assert.ok(m.calls().every((c) => !c.includes("nightly")), m.calls().join("\n"));
});

test("what launchd starts calls the harness headless with no model chosen, and a failed start is shown with its log", async (t) => {
  const m = machine(t);
  const { http } = await startCore(t, { env: m.env });
  await done(http, "set_schedule", { harness: "claude", days: ["mon"], time: "22:30" });
  const wrapper = (await done(http, "get_schedule"))["schedule"].wrapper as string;
  const run = () => {
    try {
      execFileSync("/bin/bash", [wrapper], { env: { PATH: "/usr/bin:/bin", HOME: join(m.dir, "home"), AUTOPILOT_PIPELINE_TOKEN: "t".repeat(64) }, stdio: "ignore" });
    } catch {
      // The failed start is what the next check looks at.
    }
  };
  run();
  const called = m.harness();
  assert.match(called, /-p .*otium-core/);
  assert.match(called, /dry run/i);
  assert.ok(!/--model|-m /.test(called), called);
  const good = (await done(http, "get_schedule"))["schedule"].lastStart;
  assert.equal(good.ok, true);

  m.fail(true);
  run();
  const bad = (await done(http, "get_schedule"))["schedule"].lastStart;
  assert.equal(bad.ok, false);
  assert.equal(bad.exit, 3);
  assert.match(bad.log, /boom: not logged in/);
});

test("a time, a day or a harness that does not exist is refused and nothing is written", async (t) => {
  const m = machine(t);
  const { http } = await startCore(t, { env: m.env });
  for (const input of [{ harness: "claude", days: ["mon"], time: "25:00" }, { harness: "claude", days: ["someday"], time: "22:30" }, { harness: "claude", days: [], time: "22:30" }, { harness: "opencode", days: ["mon"], time: "22:30" }]) {
    assert.notEqual((await http.give("set_schedule", input)).refused, null, JSON.stringify(input));
  }
  assert.ok(!existsSync(join(m.agents, "dev.otium.core-run.plist")));
  assert.deepEqual(m.calls(), []);
  const missing = await http.give("set_schedule", { harness: "claude", days: ["mon"], time: "22:30" });
  assert.equal(missing.refused, null);
  rmSync(m.env.AUTOPILOT_CLAUDE_COMMAND);
  assert.match((await http.give("set_schedule", { harness: "claude", days: ["tue"], time: "22:30" })).refused ?? "", /^Claude Code is not found on this computer/);
});
