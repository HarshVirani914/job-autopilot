// `otium update` and the doctor's version checks, against real git repositories: a bare
// origin, a clone that is behind, and the install steps (npm) recorded instead of run.

import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import { loadContext } from "../src/cli/context.ts";
import { macSystem, type System } from "../src/cli/system.ts";
import { runUpdate, updateChecks } from "../src/cli/update.ts";

const git = (cwd: string, ...args: string[]) =>
  execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.com", ...args], { cwd, encoding: "utf8" }).trim();

/** A bare origin with one commit, a clone of it (the install) and a second clone to push new commits from. */
function repos() {
  const dir = mkdtempSync(join(tmpdir(), "otium-update-"));
  const origin = join(dir, "origin.git");
  const seed = join(dir, "seed");
  const install = join(dir, "install");
  git(dir, "init", "--bare", "-b", "main", origin);
  git(dir, "clone", "-q", origin, seed);
  mkdirSync(join(seed, "web/src"), { recursive: true });
  writeFileSync(join(seed, "package.json"), "{}");
  writeFileSync(join(seed, "package-lock.json"), "{}");
  writeFileSync(join(seed, "web/src/a.ts"), "1");
  git(seed, "add", ".");
  git(seed, "commit", "-qm", "first");
  git(seed, "push", "-q", "origin", "HEAD:main");
  git(dir, "clone", "-q", origin, install);
  const push = (file: string, text: string) => {
    mkdirSync(join(seed, file, ".."), { recursive: true });
    writeFileSync(join(seed, file), text);
    git(seed, "add", ".");
    git(seed, "commit", "-qm", file);
    git(seed, "push", "-q", "origin", "HEAD:main");
  };
  // The install is up to date: packages and dashboard built after the sources.
  const later = new Date(Date.now() + 60_000);
  mkdirSync(join(install, "node_modules"), { recursive: true });
  mkdirSync(join(install, "web/dist"), { recursive: true });
  for (const f of ["node_modules/.package-lock.json", "web/dist/index.html"]) {
    writeFileSync(join(install, f), "");
    utimesSync(join(install, f), later, later);
  }
  return { install, push };
}

function context(root: string, onPath = true) {
  const ran: string[] = [];
  const real = macSystem();
  const system: System = {
    ...real,
    // No SwiftBar here: an update must not touch the real menu bar plugin of whoever runs the tests.
    exists: (p) => !p.includes("SwiftBar") && real.exists(p),
    which: (c) => (c === "otium" ? (onPath ? "/usr/local/bin/otium" : null) : real.which(c)),
    interactive: async (c, args) => {
      ran.push(`${c} ${args.join(" ")}`);
      return 0;
    },
  };
  return { ctx: loadContext(root, system, {}), ran };
}

test("a clone that is current is reported current and update does nothing", async () => {
  const { install } = repos();
  const { ctx, ran } = context(install);
  const checks = await updateChecks(ctx, { online: true });
  assert.deepEqual(checks.map((c) => [c.label, c.status]), [["otium command", "ok"], ["Version", "ok"]]);
  const said: string[] = [];
  assert.equal(await runUpdate(ctx, (l) => said.push(l)), 0);
  assert.match(said[0] ?? "", /Already on the newest/);
  assert.deepEqual(ran, []);
});

test("doctor warns when origin has new commits, and offline it does not look", async () => {
  const { install, push } = repos();
  const { ctx } = context(install);
  push("src.txt", "new");
  const offline = await updateChecks(ctx, { online: false });
  const version = (checks: Awaited<ReturnType<typeof updateChecks>>) => checks.find((c) => c.label === "Version");
  assert.equal(version(offline)?.status, "ok");
  const online = version(await updateChecks(ctx, { online: true }));
  assert.equal(online?.status, "warn");
  assert.match(online?.detail ?? "", /1 new commit/);
  assert.equal(online?.fix, "otium update");
});

test("update pulls, and reinstalls and rebuilds only what changed", async () => {
  const { install, push } = repos();
  const { ctx, ran } = context(install);
  push("src.txt", "only code");
  assert.equal(await runUpdate(ctx, () => {}), 0);
  assert.deepEqual(ran, []);

  push("web/src/a.ts", "2");
  assert.equal(await runUpdate(ctx, () => {}), 0);
  assert.deepEqual(ran, ["npm run build:web"]);

  ran.length = 0;
  push("package-lock.json", '{"lockfileVersion":3}');
  assert.equal(await runUpdate(ctx, () => {}), 0);
  assert.deepEqual(ran, ["npm ci --no-audit --no-fund"]);
});

test("update refuses uncommitted changes to tracked files and other branches", async () => {
  const { install, push } = repos();
  const { ctx } = context(install);
  push("src.txt", "new");
  writeFileSync(join(install, "package.json"), '{"edited":true}');
  const said: string[] = [];
  assert.equal(await runUpdate(ctx, (l) => said.push(l)), 1);
  assert.match(said.join(" "), /uncommitted/);
  git(install, "checkout", "-q", "--", "package.json");
  git(install, "switch", "-q", "-c", "mine");
  said.length = 0;
  assert.equal(await runUpdate(ctx, (l) => said.push(l)), 1);
  assert.match(said.join(" "), /branch mine/);
});

test("a copy that is not a git clone says how to reinstall", async () => {
  const dir = mkdtempSync(join(tmpdir(), "otium-update-"));
  const { ctx } = context(dir);
  const said: string[] = [];
  assert.equal(await runUpdate(ctx, (l) => said.push(l)), 1);
  assert.match(said[0] ?? "", /npm create otium/);
  assert.deepEqual((await updateChecks(ctx, { online: true })).map((c) => c.label), ["otium command"]);
});

test("doctor warns when the otium command is not on the PATH, and the fix is the init step that links it", async () => {
  const { install } = repos();
  const checks = await updateChecks(context(install, false).ctx, { online: false });
  assert.deepEqual(checks.map((c) => [c.label, c.status]), [["otium command", "warn"], ["Version", "ok"]]);
  assert.equal(checks[0]?.fix, "./otium init finish");
});

test("doctor warns when the packages or the dashboard are older than their sources", async () => {
  const { install } = repos();
  const { ctx } = context(install);
  const later = new Date(Date.now() + 120_000);
  for (const f of ["package-lock.json", "web/src/a.ts"]) utimesSync(join(install, f), later, later);
  const labels = (await updateChecks(ctx, { online: false })).filter((c) => c.status === "warn").map((c) => c.label);
  assert.deepEqual(labels, ["npm packages", "Dashboard build"]);
});
