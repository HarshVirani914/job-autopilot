// The gate's switches: each case a job may fall under goes on, asks first or is never applied to
// by itself, the strictest case that matches wins and the job says which. The test sets settings
// as the user does, gives commands and reads what they show.

import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";

import { Settings } from "../src/settings/store.ts";
import { FAKE_CV, readyToStage, setSetting, tailorNext } from "./core-apply-kit.ts";
import { FRONT_MATTER, tailoringCore } from "./core-tasks-kit.ts";

/** A run of one job tailored under these settings; the new system asks nothing unless a setting says so. */
async function gated(t: TestContext, settings: Record<string, unknown>, musts?: string[]) {
  const kit = await tailoringCore(t, { batch: 1, env: { AUTOPILOT_CV_SCRIPT: FAKE_CV } });
  await readyToStage(kit.data);
  for (const [key, value] of Object.entries({ "pipeline.approval.new_system": "apply", ...settings })) setSetting(kit.data, key, value);
  return { ...kit, jobId: await tailorNext(kit.give, musts) };
}

const ASK_BAND = ["Python experience", "Kubernetes in production"];

test("the ask band can go on without asking", async (t) => {
  const { settle, jobId } = await gated(t, { "pipeline.approval.ask_band": "apply" }, ASK_BAND);
  assert.equal((await settle(jobId, "staged"))["progress"].approval, null);
});

test("a case switched to never leaves the job to the user, who cannot approve it past the switch", async (t) => {
  const { settle, give, jobId } = await gated(t, { "pipeline.approval.ask_band": "never" }, ASK_BAND);
  const held = await settle(jobId, "needs_you");
  assert.equal(held["progress"].approval, null);
  assert.match(held["progress"].why, /^never applied by itself: match \d+% is in the ask band .*Apply yourself, or drop the job\.$/);
  await assert.rejects(give("approve_job", { job_id: jobId }), { name: "Refusal" });
});

test("a company on the watch list is asked about, whatever its legal form, and the job says so", async (t) => {
  const { settle, jobId } = await gated(t, { "pipeline.approval.watched_companies": ["scored"] });
  const held = await settle(jobId, "needs_you");
  assert.deepEqual([held["progress"].approval, held["progress"].why], ["asked", "approve: Scored GmbH is on your watch list"]);
  assert.deepEqual(held["stages"].at(-1).produced.cases, [{ case: "watch_list", switch: "ask" }]);
});

test("the strictest matching switch wins and the job names it", async (t) => {
  const { settle, jobId } = await gated(t, { "pipeline.approval.watched_companies": ["Scored"], "pipeline.approval.company_system": "never" }, ASK_BAND);
  const held = await settle(jobId, "needs_you");
  assert.equal(held["progress"].approval, null);
  assert.equal(held["progress"].why, "never applied by itself: applied through an application system (greenhouse). Apply yourself, or drop the job.");
});

test("a case switched after the job was staged still holds it before anything is sent", async (t) => {
  const { settle, jobId, data } = await gated(t, {});
  await settle(jobId, "staged");
  setSetting(data, "pipeline.approval.watched_companies", ["Scored"]);
  assert.equal((await settle(jobId, "needs_you"))["progress"].why, "approve before submitting: Scored GmbH is on your watch list");
});

test("a letter with newly proposed text goes on unless its switch asks", async (t) => {
  for (const [value, state] of [["apply", "staged"], ["ask", "needs_you"]] as const) {
    const kit = await tailoringCore(t, { batch: 1, env: { AUTOPILOT_CV_SCRIPT: FAKE_CV } });
    await readyToStage(kit.data);
    setSetting(kit.data, "pipeline.approval.new_system", "apply");
    setSetting(kit.data, "pipeline.approval.new_text", value);
    const task = (await kit.give("next_task"))["task"];
    const on = (command: string, input: Record<string, unknown> = {}) => kit.give(command, { task_id: task.id, ...input });
    await on("record_job_posting", { front_matter: { ...FRONT_MATTER, must_haves: ["Python experience"] } });
    await on("run_cv", { command: "fit" });
    await on("record_fit", { judgements: [], verdict: "apply", reason: "fits" });
    await on("propose_provisional", { item: { id: "why-this-team", kind: "letter-closings", en: "I build small tools with Python.", sources: ["stories/techstaunch.yml#what_i_did"] } });
    await on("build_application");
    await on("report_task", { outcome: "done" });
    const record = await kit.settle(task.jobId, state);
    if (value === "ask") assert.match(record["progress"].why, /^approve: new text: why-this-team$/);
  }
});

test("the old on and off of the new system's switch still mean ask and apply", () => {
  const settings = Settings.memory();
  assert.equal(settings.get("pipeline.approval.new_system"), "ask");
  settings.set("pipeline.approval.new_system", false, "test");
  assert.equal(settings.get("pipeline.approval.new_system"), "apply");
  settings.close();
});
