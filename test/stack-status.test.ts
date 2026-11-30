// How the user sees whether the services run: the status line on the splash screen, and the
// SwiftBar menu bar item (installed by `otium menubar install`, read through its own output).

import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import { loadContext } from "../src/cli/context.ts";
import { refreshMenubar, runMenubar } from "../src/cli/menubar.ts";
import { splash } from "../src/cli/splash.ts";
import { stackState } from "../src/cli/stack.ts";
import { macSystem, type System } from "../src/cli/system.ts";

const REPO = join(import.meta.dirname, "..");

/** A scratch checkout with the plugin template and a services folder holding pid files. */
function scratch(pids: Record<string, number | string> = {}) {
  const root = mkdtempSync(join(tmpdir(), "otium-stack-"));
  const services = join(root, "runs", "services");
  mkdirSync(services, { recursive: true });
  mkdirSync(join(root, "scripts"));
  cpSync(join(REPO, "scripts", "swiftbar-otium.sh"), join(root, "scripts", "swiftbar-otium.sh"));
  for (const [name, pid] of Object.entries(pids)) writeFileSync(join(services, `${name}.pid`), String(pid));
  return { root, services };
}

const ctxOf = (root: string, system: System = macSystem()) => loadContext(root, system, {});

test("a service counts as running only while its process is alive", () => {
  const { root } = scratch({ pipeline: process.pid, review: process.pid, browser: 2147483000, hermes: "not a pid" });
  assert.deepEqual(stackState(ctxOf(root)), { running: ["pipeline", "review"], awake: false });
});

test("the splash shows whether the services run, with the command that fits", () => {
  const stopped = splash({ version: "1", columns: undefined, color: false, stack: { running: [], awake: false } });
  assert.match(stopped, /○ stopped\s+otium start/);
  const running = splash({ version: "1", columns: undefined, color: false, stack: { running: ["pipeline", "browser"], awake: true } });
  assert.match(running, /● running: pipeline, browser, Mac kept awake\s+otium stop/);
  assert.doesNotMatch(splash({ version: "1", columns: undefined, color: false }), /running|stopped/);
});

/** Installs the plugin into a fake SwiftBar folder and returns the file. */
async function install(root: string) {
  const folder = mkdtempSync(join(tmpdir(), "swiftbar-"));
  const real = macSystem();
  const system: System = {
    ...real,
    exists: (p) => p === "/Applications/SwiftBar.app" || real.exists(p),
    run: async (c, args) => (c === "defaults" ? { code: 0, stdout: `${folder}\n`, stderr: "" } : real.run(c, args)),
  };
  const said: string[] = [];
  assert.equal(await runMenubar(ctxOf(root, system), "install", (l) => said.push(l)), 0);
  return { file: join(folder, "otium.10s.sh"), said, system };
}

test("the menu bar plugin shows a grey dot when stopped and an orange one with the stop actions when running", async () => {
  const stopped = scratch();
  const a = await install(stopped.root);
  assert.ok(statSync(a.file).mode & 0o100, "the plugin is executable");
  const off = execFileSync("bash", [a.file], { encoding: "utf8", env: { ...process.env, AUTOPILOT_SERVICES_DIR: stopped.services } });
  assert.match(off, /^○ Otium/);
  assert.match(off, /param3=__do param4=Starting param5=start terminal=false/);
  assert.match(off, /param1=PATH=\S+ param2=/, "the action's PATH holds no space");

  const up = scratch({ pipeline: process.pid, review: process.pid });
  const b = await install(up.root);
  const on = execFileSync("bash", [b.file], { encoding: "utf8", env: { ...process.env, AUTOPILOT_SERVICES_DIR: up.services } });
  assert.match(on, /^● Otium/);
  assert.match(on, /Running: pipeline review/);
  assert.match(on, /param4=Stopping_the_run param5=run param6=stop/);
  assert.match(on, /Go silent \(no notifications\) \| .*param4=Turning_silence_on param5=quiet param6=on terminal=false/);
  assert.match(on, /param4=Stopping param5=stop terminal=false/);
  assert.ok(readFileSync(b.file, "utf8").includes(`ROOT="${up.root}"`), "the checkout path is filled in");
});

test("while an action works the menu bar shows it and disables its items, then recovers", async () => {
  const { root, services } = scratch({ pipeline: process.pid });
  const { file } = await install(root);
  const env = { ...process.env, AUTOPILOT_SERVICES_DIR: services };
  const marker = join(services, "menubar-busy");
  writeFileSync(marker, `Starting ${Math.floor(Date.now() / 1000)}\n`);
  const busy = execFileSync("bash", [file], { encoding: "utf8", env });
  assert.match(busy, /^◐ Otium: Starting/);
  assert.match(busy, /Stop everything \| disabled=true/);
  assert.doesNotMatch(busy, /param3=/, "nothing can be clicked meanwhile");

  writeFileSync(marker, "Starting 1\n");
  assert.match(execFileSync("bash", [file], { encoding: "utf8", env }), /^● Otium/, "an old marker is ignored");

  // The action itself: runs the otium command and clears its marker.
  writeFileSync(join(root, "otium"), `#!/bin/sh\necho "$@" > "${join(root, "ran")}"\n`, { mode: 0o755 });
  execFileSync("bash", [file, "__do", "Starting", "start"], { env });
  assert.equal(readFileSync(join(root, "ran"), "utf8").trim(), "start");
  assert.equal(existsSync(marker), false);
});

test("menubar says how to get SwiftBar, and uninstall removes the plugin", async () => {
  const { root } = scratch();
  const none: System = { ...macSystem(), exists: () => false };
  const said: string[] = [];
  assert.equal(await runMenubar(ctxOf(root, none), "install", (l) => said.push(l)), 1);
  assert.match(said.join(" "), /brew install --cask swiftbar/);

  const { file, system } = await install(root);
  assert.equal(existsSync(file), true);
  assert.equal(await runMenubar(ctxOf(root, system), "uninstall", () => {}), 0);
  assert.equal(existsSync(file), false);
  assert.equal(await runMenubar(ctxOf(root, system), "bogus", (l) => said.push(l)), 2);
});

test("otium update refreshes an installed menu bar plugin and never installs one", async () => {
  const { root } = scratch();
  const none: System = { ...macSystem(), exists: () => false };
  assert.equal(await refreshMenubar(ctxOf(root, none)), false);

  const { file, system } = await install(root);
  writeFileSync(file, "#!/bin/sh\n# an older version\n");
  assert.equal(await refreshMenubar(ctxOf(root, system)), true);
  assert.ok(readFileSync(file, "utf8").includes(`ROOT="${root}"`), "rewritten from the current template");

  rmSync(file);
  assert.equal(await refreshMenubar(ctxOf(root, system)), false);
  assert.equal(existsSync(file), false, "an update does not add the plugin");
});
