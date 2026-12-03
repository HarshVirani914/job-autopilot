// The checker's reading of the core: what a run applied, what waits for the user and why, and
// what the night recorded, in the words the acceptance criteria judge.

import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import { readPipeline } from "../src/acceptance/core-state.ts";
import { applyingCore, confirmationOf } from "./core-apply-kit.ts";

test("a directory without a core database has no run", () => {
  const dir = mkdtempSync(join(tmpdir(), "acceptance-core-"));
  try {
    assert.deepEqual(readPipeline(dir), { run: null, jobs: [] });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("an applied job reads as submitted, with its drafts, discovery and apply URL", async (t) => {
  const { give, data, jobId, browser } = await applyingCore(t);
  const task = (await give("next_task"))["task"];
  await give("ready_to_submit", { task_id: task.id });
  browser.show(confirmationOf(task.applyUrl));
  await give("record_submission", { task_id: task.id });
  await give("report_task", { task_id: task.id, outcome: "done" });
  const record = readPipeline(data);
  assert.deepEqual([record.run?.status, record.run?.dryRun], ["running", false]);
  const job = record.jobs.find((j) => j.jobId === jobId);
  assert.deepEqual([job?.state, job?.flagKind], ["submitted", null]);
  assert.ok(job?.applyUrl && job.sourceUrls.length > 0);
  assert.deepEqual(record.night?.drafts.map((d) => [d.jobId, d.verdict, d.commands["build"]]), [[jobId, "apply", 0]]);
  assert.equal(record.night?.discovery[0]?.outcome, "done");
});

test("a job that waits for the user reads with the kind of its flag", async (t) => {
  const { give, data, jobId } = await applyingCore(t);
  const task = (await give("next_task"))["task"];
  await give("report_task", { task_id: task.id, outcome: "needs_you", reason: "a CAPTCHA stands before Submit" });
  const job = readPipeline(data).jobs.find((j) => j.jobId === jobId);
  assert.deepEqual([job?.state, job?.flagKind], ["needs-you", "captcha"]);
});

test("a handed-back job no later run came to reads as waiting for another window", async (t) => {
  const { give, data, jobId } = await applyingCore(t);
  const task = (await give("next_task"))["task"];
  await give("report_task", { task_id: task.id, outcome: "needs_you", reason: "a question nothing answers" });
  await give("hand_back_job", { job_id: jobId, reason: "answered" }, "dashboard");
  await give("stop_run", { reason: "done" });
  await give("close_run");
  assert.equal(readPipeline(data).jobs.find((j) => j.jobId === jobId)?.state, "released");
});
