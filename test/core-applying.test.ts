// A staged job applied through commands only: the one clearance to submit, the proof, closed
// postings before tailoring and on the application page, and what carries into the next run.

import assert from "node:assert/strict";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { test, type TestContext } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";

import { openCoreDatabase } from "../src/core/db.ts";
import { Tracker } from "../src/tracker/tracker.ts";
import { applyingCore, confirmationOf, FAKE_CV, readyToStage, setSetting, tailorNext } from "./core-apply-kit.ts";
import { tailoringCore } from "./core-tasks-kit.ts";

/** An application site where every posting is open until the test closes it. */
async function site(t: TestContext) {
  const closed = new Set<string>();
  const asked: string[] = [];
  const server = createServer((req, res) => {
    asked.push(req.url ?? "");
    res.writeHead([...closed].some((part) => req.url?.includes(part)) ? 404 : 200).end("posting");
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => void server.close());
  return { origin: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, closed, asked };
}

const STAGES = (record: Record<string, any>): string[] => record["stages"].map((s: any) => s.stage);

test("a staged job is applied: one clearance to submit, the proof, applied in the ledger and written to the tracker", async (t) => {
  const { give, jobId, browser, data } = await applyingCore(t);
  const task = (await give("next_task"))["task"];
  assert.deepEqual([task.kind, task.jobId, task.system, task.dryRun, task.submitClickedAt], ["apply", jobId, "greenhouse", false, null]);
  assert.ok(task.documents.documents.length > 0);
  assert.equal((await give("get_job", { job_id: jobId }))["progress"].state, "applying");
  const on = (command: string, input: Record<string, unknown> = {}) => give(command, { task_id: task.id, ...input });
  await assert.rejects(on("record_submission"), /never cleared to submit/);
  await assert.rejects(on("report_task", { outcome: "done" }), /not applied yet/);
  assert.equal((await on("count_step", { url: task.applyUrl }))["stop"], false);
  assert.equal((await on("ready_to_submit"))["submit"], true);
  await assert.rejects(on("ready_to_submit"), /already clicked/);
  browser.show(task.applyUrl);
  await assert.rejects(on("record_submission"), /not greenhouse's confirmation/);
  browser.show(confirmationOf(task.applyUrl));
  await on("record_submission");
  const record = await on("report_task", { outcome: "done" });
  assert.deepEqual([record["progress"].state, record["job"].status], ["applied", "Submitted"]);
  const row = Tracker.use(data, (tracker) => tracker.list({ all: true })).find((e) => e.company === record["job"].company);
  assert.deepEqual([row?.status, row?.channel], ["Submitted", "autopilot"]);
});

test("past the runbook's step cap the job gets no clearance to submit", async (t) => {
  const { give } = await applyingCore(t);
  const task = (await give("next_task"))["task"];
  const on = (command: string, input: Record<string, unknown> = {}) => give(command, { task_id: task.id, ...input });
  let counted = await on("count_step", { url: task.applyUrl });
  for (let step = 0; step < 100 && !counted["stop"]; step++) counted = await on("count_step", { url: `${task.applyUrl}?step=${step}` });
  assert.equal(counted["stop"], true);
  await assert.rejects(on("ready_to_submit"), /past the step cap/);
});

test("after a clicked Submit a job that fails goes to the user, never back to be submitted again", async (t) => {
  const { give, jobId } = await applyingCore(t);
  const task = (await give("next_task"))["task"];
  await give("ready_to_submit", { task_id: task.id });
  await assert.rejects(give("report_task", { task_id: task.id, outcome: "closed", reason: "gone" }), /cannot be reported closed/);
  const record = await give("report_task", { task_id: task.id, outcome: "failed", reason: "the page crashed" });
  assert.equal(record["progress"].state, "needs_you");
  assert.match(record["progress"].why, /Submit was clicked/);
  await give("hand_back_job", { job_id: jobId });
  const again = (await give("next_task"))["task"];
  assert.ok(again.submitClickedAt);
  await assert.rejects(give("ready_to_submit", { task_id: again.id }), /already clicked/);
});

test("a dry run stops before Submit, and the job stays staged without being handed out again", async (t) => {
  const { give, jobId, data } = await applyingCore(t);
  // A run is dry or live from its start, which no command changes afterwards.
  const db = openCoreDatabase(data);
  db.exec("UPDATE core_runs SET dry_run = 1");
  db.close();
  const task = (await give("next_task"))["task"];
  assert.deepEqual(await give("ready_to_submit", { task_id: task.id }), { submit: false, dryRun: true, submitClickedAt: null });
  const record = await give("report_task", { task_id: task.id, outcome: "done" });
  assert.deepEqual([record["progress"].state, record["job"].status !== "Submitted"], ["staged", true]);
  assert.equal(record["job"].id, jobId);
  assert.equal((await give("next_task"))["task"], null);
});

test("a posting found closed on the application page is dropped, and the next best job takes its slot", async (t) => {
  const { give, jobId, settle } = await applyingCore(t);
  const task = (await give("next_task"))["task"];
  const record = await give("report_task", { task_id: task.id, outcome: "closed", reason: "this job is no longer open" });
  assert.deepEqual([record["progress"].state, record["progress"].why, record["progress"].cause], ["closed", "this job is no longer open", "posting_closed"]);
  await settle(jobId, "closed");
  const next = (await give("next_task"))["task"];
  assert.equal(next.kind, "tailor");
  assert.notEqual(next.jobId, jobId);
});

test("a posting read more than 6 hours earlier is checked before tailoring: a closed one is dropped and replaced", async (t) => {
  const applications = await site(t);
  const { give, settle, pass, env } = await tailoringCore(t, { batch: 1, env: { AUTOPILOT_CV_SCRIPT: FAKE_CV } });
  env["AUTOPILOT_GREENHOUSE_BOARDS"] = applications.origin;
  const first = (await give("list_postings", { outcome: "selected" }))["postings"][0];
  applications.closed.add(new URL(first.url).pathname);
  pass(7 * 60);
  assert.equal((await give("next_task"))["task"], null, "a stale posting is not handed out unchecked");
  const record = await settle(first.jobId, "closed");
  assert.match(record["progress"].why, /^posting closed: /);
  let task: Record<string, any> | null = null;
  for (const end = Date.now() + 10_000; Date.now() < end && !task; await sleep(20)) {
    await settle(first.jobId, "closed");
    task = (await give("next_task"))["task"];
  }
  assert.ok(task && task["jobId"] !== first.jobId);
  assert.equal((await give("get_job", { job_id: task["jobId"] }))["stages"].at(-1).produced.checked, true);
});

test("a posting read in this run is not checked again before tailoring", async (t) => {
  const applications = await site(t);
  const { give, env } = await tailoringCore(t, { batch: 1, env: { AUTOPILOT_CV_SCRIPT: FAKE_CV } });
  env["AUTOPILOT_GREENHOUSE_BOARDS"] = applications.origin;
  const task = (await give("next_task"))["task"];
  const record = await give("get_job", { job_id: task.jobId });
  assert.deepEqual([STAGES(record).at(-1), record["stages"].at(-1).produced.checked], ["checked_open", false]);
  assert.deepEqual(applications.asked, []);
});

test("a new run carries over the jobs that need you or are retrying, and selects only what fills the batch", async (t) => {
  const kit = await tailoringCore(t, { batch: 2, env: { AUTOPILOT_CV_SCRIPT: FAKE_CV } });
  const { give, settle } = kit;
  await readyToStage(kit.data);
  setSetting(kit.data, "pipeline.approval.new_system", false);
  const held = await tailorNext(give, ["Python experience", "Kubernetes in production"]);
  await settle(held, "needs_you");
  const failing = (await give("next_task"))["task"];
  await give("report_task", { task_id: failing.id, outcome: "failed", reason: "not now" });
  await give("stop_run");
  await give("close_run");
  setSetting(kit.data, "search.batch_size", 3);
  await give("start_run");
  await kit.sourced();
  const selected = (await give("list_postings", { outcome: "selected" }))["postings"].map((p: any) => p.jobId);
  assert.equal(selected.length, 3);
  assert.ok(selected.includes(held) && selected.includes(failing.jobId));
  assert.equal((await give("list_postings", { outcome: "selected" }))["postings"].filter((p: any) => /^carried over from run-1$/.test(p.reason)).length, 2);
  await give("retry_job", { job_id: failing.jobId });
  assert.equal((await give("get_job", { job_id: failing.jobId }))["progress"].state, "checked_open");
});
