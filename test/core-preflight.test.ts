// Preflight on the new core: what refuses a run start, what only leaves a portal out of the
// run, and that the agent tools, the dashboard's HTTP API and the CLI answer with one
// checklist.

import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";

import { openCore } from "../src/core/core.ts";
import { Settings } from "../src/settings/store.ts";
import { makeReady, MODEL_ENV, startCore } from "./core-kit.ts";

const NOW = "2026-12-02T08:00:00.000Z";

/** A core over a ready user data directory of its own, for breaking one thing at a time. */
function ready(t: TestContext, env: Record<string, string> = {}) {
  const data = mkdtempSync(join(tmpdir(), "autopilot-preflight-"));
  t.after(() => rmSync(data, { recursive: true, force: true }));
  makeReady(data);
  const sessions = join(data, "board-sessions.json");
  const core = openCore(data, () => new Date(NOW), {
    boardSessions: sessions,
    env: { ...MODEL_ENV, AUTOPILOT_PIPELINE_TOKEN: "t".repeat(64), ...env },
  });
  t.after(() => core.close());
  const give = (name: string, input: Record<string, unknown> = {}): Promise<Record<string, any>> => core.give(name, input, "cli");
  return { data, sessions, give };
}

const failed = (report: Record<string, any>): string[] => report["checks"].filter((c: any) => !c.ok).map((c: any) => c.name);

test("a run with no documents config is refused, naming the file and how to fix it", async (t) => {
  const { data, give } = ready(t);
  unlinkSync(join(data, "documents.yml"));
  await assert.rejects(() => give("start_run"), (error: Error) => {
    assert.equal(error.name, "Refusal");
    assert.match(error.message, /^Preflight failed, so no run was started\./);
    assert.ok(error.message.includes(join(data, "documents.yml")), error.message);
    assert.match(error.message, /Fix: .*documents\.yml/);
    return true;
  });
  assert.equal((await give("get_status"))["run"], null);
});

test("a ready directory passes every required check and the run starts", async (t) => {
  const { give } = ready(t);
  const report = (await give("preflight"))["preflight"];
  assert.equal(report.ok, true);
  assert.deepEqual(
    report.checks.filter((c: any) => c.required).map((c: any) => [c.name, c.ok, c.fix]),
    ["documents config", "curated documents", "profile", "tracker", "model", "pipeline token"].map((name) => [name, true, null]),
  );
  assert.equal((await give("start_run"))["run"].id, "run-1");
});

const BROKEN: [what: string, check: string, breaks: (data: string) => void, env: Record<string, string>, says: RegExp][] = [
  ["a curated document is missing", "curated documents", (d) => unlinkSync(join(d, "documents", "transcript.pdf")), {}, /transcript\.pdf/],
  ["the profile is missing", "profile", (d) => unlinkSync(join(d, "profile", "personal_profile.yml")), {}, /personal_profile\.yml/],
  ["the tracker cannot be read", "tracker", (d) => (mkdirSync(join(d, "applications"), { recursive: true }), writeFileSync(join(d, "applications", "tracker.yml"), "- company: [")), {}, /tracker/],
  ["no model is named", "model", () => undefined, { AUTOPILOT_MODEL_MODELS: "" }, /model\.models/],
  ["the pipeline token is missing", "pipeline token", () => undefined, { AUTOPILOT_PIPELINE_TOKEN: "", AUTOPILOT_PIPELINE_TOKEN_FILE: "/nowhere/pipeline.token" }, /token/],
];

for (const [what, check, breaks, env, says] of BROKEN) {
  test(`a run is refused when ${what}`, async (t) => {
    const { data, give } = ready(t, env);
    breaks(data);
    const report = (await give("preflight"))["preflight"];
    assert.equal(report.ok, false);
    assert.deepEqual(failed(report).filter((n) => !n.startsWith("portal ")), [check]);
    const found = report.checks.find((c: any) => c.name === check);
    assert.match(`${found.detail} ${found.fix}`, says);
    await assert.rejects(() => give("start_run"), (error: Error) => error.message.includes(`- ${check}: `));
    assert.equal((await give("get_status"))["run"], null);
  });
}

test("a portal without a logged-in session is reported and left out, and the run still starts", async (t) => {
  // The stored settings name no job board until the user asks for one, so this one is seeded.
  const { data, sessions, give } = ready(t);
  const settings = Settings.open(data);
  settings.apply({ set: { "search.job_boards.keywords": ["AI Engineer"], "search.job_boards.sites": ["linkedin", "xing", "stepstone", "indeed"] } }, "test");
  settings.close();
  writeFileSync(
    sessions,
    JSON.stringify({
      linkedin: { status: "logged-in", checkedAt: NOW },
      xing: { status: "logged-out", checkedAt: NOW },
      stepstone: { status: "logged-in", checkedAt: "2026-11-01T08:00:00.000Z" },
    }),
  );
  const started = await give("start_run");
  assert.deepEqual(started["run"].leftOut, ["xing", "stepstone", "indeed"]);
  assert.equal(started["preflight"].ok, true);
  assert.deepEqual(failed(started["preflight"]), ["portal xing", "portal stepstone", "portal indeed"]);
  assert.match(started["preflight"].checks.find((c: any) => c.name === "portal xing").fix, /otium login xing/);
  assert.deepEqual((await give("get_status"))["run"].leftOut, ["xing", "stepstone", "indeed"]);
});

test("MCP, HTTP and the CLI return the same checklist and the same refusal", async (t) => {
  const { all, data, sessions } = await startCore(t);
  writeFileSync(sessions, JSON.stringify({ linkedin: { status: "logged-in", checkedAt: new Date().toISOString() } }));
  unlinkSync(join(data, "documents.yml"));
  const lists = [];
  const refusals = [];
  for (const surface of all) {
    lists.push((await surface.give("preflight")).data["preflight"]);
    refusals.push((await surface.give("start_run")).refused);
  }
  assert.deepEqual(lists[0].leftOut, ["xing"]);
  assert.equal(lists[0].ok, false);
  assert.deepEqual(lists[1], lists[0]);
  assert.deepEqual(lists[2], lists[0]);
  assert.match(String(refusals[0]), /documents config/);
  assert.deepEqual(refusals, [refusals[0], refusals[0], refusals[0]]);
});
