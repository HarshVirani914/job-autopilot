// `otium cv` and `otium tracker`: the CV tools run by hand through the otium command, with no pipeline,
// browser, vault or model (#137). Driven as the user runs them, on a copy of examples/user-data.

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { cpSync, existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";

import { CV_SKILLS_DIR } from "../src/agents/cv-skills.ts";
import { checkSkills, readSkills } from "../src/agents/skills.ts";

const MAIN = new URL("../src/cli/main.ts", import.meta.url).pathname;
const EXAMPLE = new URL("../examples/user-data", import.meta.url).pathname;
const APP = "applications/ExampleCorp_WerkstudentAI";

function dataDir(t: TestContext): string {
  const dir = mkdtempSync(join(tmpdir(), "autopilot-cli-cv-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  cpSync(EXAMPLE, dir, { recursive: true });
  return dir;
}

function otium(dir: string, ...args: string[]): { code: number | null; out: string; err: string } {
  const r = spawnSync(process.execPath, [MAIN, ...args], { env: { ...process.env, AUTOPILOT_DATA: dir }, encoding: "utf8", timeout: 120_000 });
  return { code: r.status, out: r.stdout, err: r.stderr };
}

test("otium tracker and otium cv tracker are the same command on the user's data directory", (t) => {
  const dir = dataDir(t);
  const added = otium(dir, "tracker", "add", "--company", "Acme", "--role", "Engineer", "--folder", "applications/Acme_Engineer");
  assert.equal(added.code, 0, added.err);
  const direct = otium(dir, "tracker", "list");
  const viaCv = otium(dir, "cv", "tracker", "list");
  assert.match(direct.out, /Acme — Engineer/);
  assert.equal(viaCv.out, direct.out);
  const set = otium(dir, "tracker", "set", "Acme", "Applied");
  assert.match(set.out, /Drafting → Applied/);
});

test("otium cv runs the tailoring steps on an application folder", (t) => {
  const dir = dataDir(t);
  const fit = otium(dir, "cv", "fit", APP);
  assert.equal(fit.code, 0, fit.err);
  const select = otium(dir, "cv", "select", APP);
  assert.equal(select.code, 0, select.err);
  const truth = otium(dir, "cv", "check-truth", APP);
  assert.equal(truth.code, 0, truth.out + truth.err);
});

test("an unknown cv command and a missing application folder fail with a message and a non-zero exit", (t) => {
  const dir = dataDir(t);
  const unknown = otium(dir, "cv", "bogus");
  assert.equal(unknown.code, 1);
  assert.match(unknown.out, /usage:/);
  const missing = otium(dir, "cv", "fit");
  assert.equal(missing.code, 1);
  assert.match(missing.err, /name the application folder/);
});

test("otium skills installs the by-hand skills into an agent's skills folder and removes them again", (t) => {
  const home = mkdtempSync(join(tmpdir(), "autopilot-cli-home-"));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const run = (...args: string[]) => {
    const r = spawnSync(process.execPath, [MAIN, ...args], { env: { ...process.env, HOME: home }, encoding: "utf8", timeout: 60_000 });
    return { code: r.status, out: r.stdout, err: r.stderr };
  };
  const installed = run("skills", "install", "agents");
  assert.equal(installed.code, 0, installed.err);
  assert.match(installed.out, /otium-apply, otium-sync-profile, otium-tracker/);
  assert.ok(existsSync(join(home, ".agents", "skills", "otium-apply", "references", "cover-letter.md")));
  const project = join(home, "proj");
  assert.equal(run("skills", "install", "claude", "--project", project).code, 0);
  assert.ok(existsSync(join(project, ".claude", "skills", "otium-tracker", "SKILL.md")));
  assert.match(run("skills", "remove", "agents").out, /Removed otium-apply/);
  assert.ok(!existsSync(join(home, ".agents", "skills", "otium-apply")));
  assert.match(run("skills", "remove", "agents").out, /Nothing to remove/);
  assert.equal(run("skills", "install", "bogus").code, 2);
});

test("the by-hand skills follow the Agent Skills standard and name only commands that exist", () => {
  assert.deepEqual(checkSkills(CV_SKILLS_DIR), []);
  const skills = readSkills(CV_SKILLS_DIR);
  assert.deepEqual(skills.map((s) => s.name), ["otium-apply", "otium-sync-profile", "otium-tracker"]);
  const text = skills.map((s) => s.body).join("\n");
  for (const [, command] of text.matchAll(/otium cv ([a-z-]+)/g)) assert.ok(["fit", "select", "check-truth", "build", "ats-check", "provisional", "tracker"].includes(String(command)), String(command));
  assert.doesNotMatch(text, /\.mjs|run_cv|record_fit|pipeline's tool/);
});
