// What a failure does to a run: the job is tried again after a wait and then left parked, the
// other jobs go on, a fixed cause lets every job waiting for it go on, and only an unreachable
// model pauses the run.

import assert from "node:assert/strict";
import { renameSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";

import type { ModelWatch } from "../src/core/core.ts";
import { tailoringCore, type TaskKit } from "./core-tasks-kit.ts";

/** Lets the pipeline work until this holds. */
async function until(kit: TaskKit, holds: () => Promise<boolean>): Promise<void> {
  const halt = kit.orchestrate();
  try {
    for (const end = Date.now() + 20_000; Date.now() < end; await sleep(20)) if (await holds()) return;
    assert.fail("it never happened");
  } finally {
    await halt();
  }
}

const progress = async (kit: TaskKit, jobId: string): Promise<Record<string, any>> => (await kit.give("get_job", { job_id: jobId }))["progress"];
const eventsOfKind = (record: Record<string, any>, kind: string): string[] => record["events"].filter((e: any) => e.kind === kind).map((e: any) => e.reason);

const fail = (kit: TaskKit, task: Record<string, any>, reason: string, worker?: string) => kit.give("report_task", { task_id: task["id"], outcome: "failed", reason, ...(worker ? { worker } : {}) });

test("a failed job is tried again after longer and longer waits, then left parked, while the others go on", async (t) => {
  const kit = await tailoringCore(t);
  let task = (await kit.give("next_task"))["task"];
  const jobId = task.jobId as string;
  await fail(kit, task, "the posting page would not load");
  const other = (await kit.give("next_task"))["task"];
  assert.notEqual(other.jobId, jobId);
  assert.equal((await kit.give("get_status"))["run"].status, "running");
  for (const minutes of [1, 5, 15]) {
    kit.pass(minutes);
    await until(kit, async () => (await progress(kit, jobId))["state"] === "checked_open");
    task = (await kit.give("next_task", { worker: "second" }))["task"];
    assert.equal(task.jobId, jobId);
    await fail(kit, task, "the posting page would not load", "second");
  }
  kit.pass(600);
  await until(kit, async () => true);
  const record = await kit.give("get_job", { job_id: jobId });
  assert.deepEqual([record["progress"].state, record["progress"].why], ["retrying", "the posting page would not load (failed 4 times)"]);
  assert.equal(eventsOfKind(record, "job_retried").length, 3);
  assert.deepEqual(eventsOfKind(record, "job_parked"), [...Array(3).fill("the posting page would not load"), "the posting page would not load (failed 4 times)"]);
  assert.match(eventsOfKind(record, "job_retried")[0] as string, /would not load/);
});

test("every job waiting for the same cause goes on once it is fixed", async (t) => {
  const kit = await tailoringCore(t);
  const first = (await kit.give("next_task"))["task"];
  const second = (await kit.give("next_task", { worker: "second" }))["task"];
  const config = join(kit.data, "documents.yml");
  renameSync(config, `${config}.away`);
  await fail(kit, first, "no documents");
  await kit.give("report_task", { task_id: second.id, worker: "second", outcome: "failed", reason: "no documents" });
  for (const task of [first, second]) assert.equal((await progress(kit, task.jobId))["why"], "waiting for: documents config");
  renameSync(`${config}.away`, config);
  await until(kit, async () => (await progress(kit, first.jobId))["state"] === "checked_open" && (await progress(kit, second.jobId))["state"] === "checked_open");
});

test("a job whose task cannot be handed out is parked and the next one handed out", async (t) => {
  const kit = await tailoringCore(t);
  const broken = (await kit.give("next_task"))["task"];
  await fail(kit, broken, "first try");
  kit.breakPosting(broken.jobId);
  await kit.give("retry_job", { job_id: broken.jobId }, "dashboard");
  const task = (await kit.give("next_task"))["task"];
  assert.notEqual(task.jobId, broken.jobId);
  const record = await progress(kit, broken.jobId);
  assert.equal(record["state"], "retrying");
  assert.match(record["why"], /^the task could not be handed out: /);
});

test("an unreachable model pauses the run, which goes on when it answers again", async (t) => {
  let state: ReturnType<ModelWatch["state"]> = "up";
  let asked = 0;
  const model: ModelWatch = { state: () => state, error: () => (state === "down" ? "connection refused" : null), check: async () => void asked++ };
  const kit = await tailoringCore(t, { model });
  const task = (await kit.give("next_task"))["task"];
  state = "down";
  const run = async () => (await kit.give("get_status"))["run"];
  await until(kit, async () => (await run()).paused !== null);
  assert.deepEqual([(await run()).status, (await run()).paused], ["running", "the model is unreachable: connection refused"]);
  assert.deepEqual(await kit.give("next_task", { worker: "second" }), { task: null, sourcing: false, paused: "the model is unreachable: connection refused", waiting: [] });
  kit.pass(120);
  await fail(kit, task, "the model did not answer");
  assert.equal((await progress(kit, task.jobId))["why"], "waiting for: model");
  const held = await progress(kit, task.jobId);
  assert.equal(held["state"], "retrying");
  state = "up";
  await until(kit, async () => (await progress(kit, task.jobId))["state"] === "checked_open");
  assert.equal((await run()).paused, null);
  const kinds = (await kit.give("get_status"))["events"].map((e: any) => e.kind);
  assert.deepEqual(kinds.slice(-2), ["run_paused", "run_unpaused"]);
  assert.ok(asked > 0);
});

test("no lease runs out while the run is paused", async (t) => {
  let state: ReturnType<ModelWatch["state"]> = "up";
  const kit = await tailoringCore(t, { batch: 1, model: { state: () => state, error: () => null, check: async () => undefined } });
  const task = (await kit.give("next_task"))["task"];
  state = "down";
  await until(kit, async () => (await kit.give("get_status"))["run"].paused !== null);
  kit.pass(120);
  state = "up";
  await until(kit, async () => (await kit.give("get_status"))["run"].paused === null);
  assert.equal((await kit.give("renew_task", { task_id: task.id }))["task_id"], task.id);
});
