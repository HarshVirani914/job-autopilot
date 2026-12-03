// Scoring on the new core: only a dealbreaker rejects, every other job gets a match percentage
// and its band decides at the gate, and a fit check cannot skip a job without naming a
// dealbreaker. The test gives commands and reads what they show.

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test, type TestContext } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";

import { parse, stringify } from "yaml";

import { parseSearch } from "../src/discovery/search.ts";
import { FAKE_CV, readyToStage, setSetting } from "./core-apply-kit.ts";
import { FRONT_MATTER, tailoringCore } from "./core-tasks-kit.ts";
import { startCore, type Surface } from "./core-kit.ts";
import { NOW, PROFILE, SEARCH } from "./discovery-kit.ts";
import { FixtureServer } from "./fixture-server.ts";

async function done(surface: Surface, command: string, input: Record<string, unknown> = {}): Promise<Record<string, any>> {
  const answer = await surface.give(command, input);
  assert.equal(answer.refused, null, `${command}: ${answer.refused}`);
  return answer.data;
}

/** The outcome and reason of each posting of a run over the board of dealbreaker cases. */
async function sourcedWith(t: TestContext, changes: Record<string, unknown>): Promise<Map<string, { outcome: string; reason: string | null }>> {
  const greenhouse = new FixtureServer();
  const env = { AUTOPILOT_GREENHOUSE_API: `${await greenhouse.start()}/v1`, AUTOPILOT_PROFILE: PROFILE, AUTOPILOT_NOW: NOW };
  t.after(() => greenhouse.stop());
  const search = stringify({ ...(parse(readFileSync(SEARCH, "utf8")) as Record<string, unknown>), sources: [{ system: "greenhouse", board: "dealbreakers" }], batch_size: 10, ...changes });
  const { mcp } = await startCore(t, { env, search });
  await done(mcp, "start_run", { dry_run: true });
  for (const end = Date.now() + 20_000; Date.now() < end; await sleep(50)) {
    const state = (await done(mcp, "get_status"))["sourcing"]?.state;
    if (state && state !== "sourcing") break;
  }
  const postings = (await done(mcp, "list_postings"))["postings"] as { title: string; outcome: string; reason: string | null }[];
  return new Map(postings.map((p) => [p.title, { outcome: p.outcome, reason: p.reason }]));
}

test("only a dealbreaker rejects a posting: an early start date or long hours do not, German above the level and a foreign place do", async (t) => {
  const seen = await sourcedWith(t, {});
  assert.equal(seen.get("Machine Learning Engineer")?.outcome, "selected", JSON.stringify([...seen]));
  assert.equal(seen.get("Python Engineer")?.outcome, "selected");
  assert.match(seen.get("Software Engineer")?.reason ?? "", /^german: requires C1/);
  assert.match(seen.get("Data Science Engineer")?.reason ?? "", /^location: /);
});

test("a dealbreaker switched off no longer rejects, and hours reject once the user names a most", async (t) => {
  const seen = await sourcedWith(t, { dealbreakers: { german: false, work_permit: false, max_hours: 20 } });
  assert.equal(seen.get("Software Engineer")?.outcome, "selected", JSON.stringify([...seen]));
  assert.equal(seen.get("Data Science Engineer")?.outcome, "selected");
  assert.deepEqual(seen.get("Python Engineer"), { outcome: "filtered", reason: "hours: asks for at least 32 hours a week, above your 20" });
});

const ENV = { AUTOPILOT_CV_SCRIPT: FAKE_CV };

interface Fit {
  musts: string[];
  verdict?: "apply" | "skip";
  dealbreaker?: string;
  settings?: Record<string, unknown>;
}

/** A run of one job taken to its fit record; `finish` builds unless told not to, reports done and returns the job's record in the state wanted. */
async function judged(t: TestContext, fit: Fit) {
  const kit = await tailoringCore(t, { batch: 1, env: ENV });
  await readyToStage(kit.data);
  setSetting(kit.data, "pipeline.approval.new_system", false);
  for (const [key, value] of Object.entries(fit.settings ?? {})) setSetting(kit.data, key, value);
  const task = (await kit.give("next_task"))["task"];
  const on = (command: string, input: Record<string, unknown> = {}) => kit.give(command, { task_id: task.id, ...input });
  await on("record_job_posting", { front_matter: { ...FRONT_MATTER, must_haves: fit.musts } });
  await on("run_cv", { command: "fit" });
  const record = () => on("record_fit", { judgements: [], verdict: fit.verdict ?? "apply", reason: "as read", ...(fit.dealbreaker ? { dealbreaker: fit.dealbreaker } : {}) });
  const finish = async (state: string, build = true) => {
    if (build) await on("build_application");
    await on("report_task", { outcome: "done" });
    return kit.settle(task.jobId, state);
  };
  return { ...kit, task, on, record, finish };
}

const gateOf = (record: Record<string, any>): Record<string, any> => record["stages"].findLast((s: any) => s.stage === "gated").produced;
const KUBERNETES = ["Kubernetes in production", "Helm charts", "Terraform"];

test("a job in the apply band goes on without asking, and its record shows the breakdown", async (t) => {
  const job = await judged(t, { musts: ["Python experience"] });
  await job.record();
  const { released, reasons, match } = gateOf(await job.finish("staged"));
  assert.deepEqual([released, reasons], [true, []]);
  assert.ok(match.percent >= 80, JSON.stringify(match));
  assert.deepEqual([match.band, match.mustHaves.percent, match.mustHaves.have, match.mustHaves.missing, match.withinTolerance], ["apply", 100, ["Python experience"], [], true]);
  assert.ok(match.mustHaves.weight > match.roleType.weight && match.mustHaves.weight > match.angle.weight);
});

test("a job in the ask band waits for the user, who is told the percentage and what is missing", async (t) => {
  const job = await judged(t, { musts: ["Python experience", "Kubernetes in production"] });
  await job.record();
  const held = await job.finish("needs_you");
  assert.equal(held["progress"].approval, "asked");
  assert.match(held["progress"].why, /^approve: match \d+% is in the ask band \(60 to 79\); missing must-haves: Kubernetes in production/);
  assert.equal(gateOf(held).match.band, "ask");
});

test("the bands and the gap tolerance are the user's settings", async (t) => {
  const musts = ["Python experience", "Python testing", "Python typing", "Python tooling", "Kubernetes in production"];
  const strict = await judged(t, { musts, settings: { "search.match.apply_from": 60, "search.match.ask_from": 40, "search.match.gap_tolerance": 0 } });
  await strict.record();
  assert.match((await strict.finish("needs_you"))["progress"].why, /1 must-have missing, more than the 0 you tolerate/);
  const lenient = await judged(t, { musts, settings: { "search.match.apply_from": 60, "search.match.ask_from": 40, "search.match.gap_tolerance": 1 } });
  await lenient.record();
  assert.equal(gateOf(await lenient.finish("staged")).released, true);
});

test("below the ask band a job missing more than tolerated is skipped; within the tolerance it is asked about", async (t) => {
  const far = await judged(t, { musts: KUBERNETES });
  await far.record();
  const skipped = await far.finish("skipped");
  assert.match(skipped["progress"].why, /^match \d+% is below the ask band \(60\); 3 must-haves missing, more than the 2 you tolerate/);
  const near = await judged(t, { musts: KUBERNETES, settings: { "search.match.gap_tolerance": 3 } });
  await near.record();
  assert.equal((await near.finish("needs_you"))["progress"].approval, "asked");
});

test("a fit check that skips by naming a dealbreaker ends the job without a build", async (t) => {
  const job = await judged(t, { musts: ["Python experience"], verdict: "skip", dealbreaker: "german" });
  await job.record();
  const skipped = await job.finish("skipped", false);
  assert.equal(skipped["progress"].why, "dealbreaker German level: as read");
});

test("a fit check that skips without naming a dealbreaker waits for the user, however low the match", async (t) => {
  const job = await judged(t, { musts: KUBERNETES, verdict: "skip" });
  await job.record();
  const held = await job.finish("needs_you");
  assert.equal(held["progress"].approval, "asked");
  assert.match(held["progress"].why, /^approve: the fit check would skip it without naming a dealbreaker: as read/);
});

test("a dealbreaker can only be named with a skip, and only one the user has set", async (t) => {
  const hours = await judged(t, { musts: ["Python experience"], verdict: "skip", dealbreaker: "hours" });
  await assert.rejects(hours.record(), { message: "weekly hours is not one of the user's dealbreakers. Skip without naming one, and the user is asked." });
  await assert.rejects(hours.on("record_fit", { verdict: "apply", reason: "fits", dealbreaker: "german" }), { message: "Only a skip names a dealbreaker." });
});

test("bands that cross are refused as settings", () => {
  const doc = parse(readFileSync(SEARCH, "utf8")) as Record<string, unknown>;
  assert.throws(() => parseSearch({ ...doc, match: { apply_from: 50, ask_from: 70 } }, "test"), /ask_from: must not be above apply_from/);
});
