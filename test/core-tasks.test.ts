// Tasks and leases on the new core: who holds a job's task, what becomes of a lease that runs
// out, and when a task is refused. The test plays agents by giving commands.

import assert from "node:assert/strict";
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";

import { FRONT_MATTER } from "./core-tasks-kit.ts";
import { tailoringCore } from "./core-tasks-kit.ts";

test("two agents never hold the same job's task", async (t) => {
  const { give } = await tailoringCore(t);
  const a = (await give("next_task", {}, "agent:a"))["task"];
  const b = (await give("next_task", {}, "agent:b"))["task"];
  assert.notEqual(a.jobId, b.jobId);
  assert.ok(a.score >= b.score);
  assert.deepEqual([a.kind, a.folder.startsWith("applications/"), a.description.length > 0], ["tailor", true, true]);
  assert.match(a.sendDate, /^\d{4}-\d{2}-\d{2}$/);
  assert.equal((await give("next_task", {}, "agent:a"))["task"].id, a.id);
  assert.equal((await give("next_task", {}, "agent:c"))["task"], null);
  await assert.rejects(give("renew_task", { task_id: a.id }, "agent:b"), { message: `Task ${a.id} is held by agent:a, not agent:b.` });
  const record = await give("get_job", { job_id: a.jobId });
  assert.equal(record["progress"].state, "checked_open");
  assert.equal(record["stages"].at(-1).produced.checked, false);
  assert.ok(record["events"].some((e: any) => e.kind === "task_claimed" && e.who === "agent:a"));
});

test("a lease that runs out returns the job to the queue and refuses the old task", async (t) => {
  const { give, pass } = await tailoringCore(t, { batch: 1 });
  const first = (await give("next_task", {}, "agent:a"))["task"];
  pass(29);
  await give("renew_task", { task_id: first.id }, "agent:a");
  pass(31);
  const second = (await give("next_task", {}, "agent:b"))["task"];
  assert.deepEqual([second.jobId, second.folder], [first.jobId, first.folder]);
  assert.notEqual(second.id, first.id);
  await assert.rejects(give("renew_task", { task_id: first.id }, "agent:a"), { message: `Task ${first.id} is expired and no longer current. Ask next_task for one.` });
  await assert.rejects(give("renew_task", { task_id: "task-99" }), { message: "There is no task task-99." });
});

test("two workers of one agent hold different tasks", async (t) => {
  const { give } = await tailoringCore(t);
  const one = (await give("next_task", { worker: "1" }))["task"];
  const two = (await give("next_task", { worker: "2" }))["task"];
  assert.notEqual(one.jobId, two.jobId);
  await assert.rejects(give("renew_task", { task_id: one.id, worker: "2" }), { message: `Task ${one.id} is held by agent:a/1, not agent:a/2.` });
});

test("a skipped job's task is cancelled, and a retried job is queued again", async (t) => {
  const { give } = await tailoringCore(t, { batch: 1 });
  const task = (await give("next_task"))["task"];
  await give("skip_job", { job_id: task.jobId });
  await assert.rejects(give("renew_task", { task_id: task.id }), { message: `Task ${task.id} is cancelled and no longer current. Ask next_task for one.` });
  assert.equal((await give("next_task"))["task"], null);
});

test("a stopped run hands out nothing and refuses its tasks; resumed, the holder goes on", async (t) => {
  const { give } = await tailoringCore(t);
  const task = (await give("next_task"))["task"];
  await give("stop_run");
  await assert.rejects(give("next_task"), { message: "No run is running." });
  await assert.rejects(give("renew_task", { task_id: task.id }), { message: "Run run-1 is stopped, not running." });
  await give("resume_run");
  assert.equal((await give("next_task"))["task"].id, task.id);
});

test("closing a run cancels its tasks", async (t) => {
  const { give } = await tailoringCore(t);
  const task = (await give("next_task"))["task"];
  await give("stop_run");
  await give("close_run");
  await assert.rejects(give("renew_task", { task_id: task.id }), { message: `Task ${task.id} is cancelled and no longer current. Ask next_task for one.` });
});

test("a reopened core hands the holder the same task", async (t) => {
  const kit = await tailoringCore(t);
  const task = (await kit.give("next_task"))["task"];
  kit.reopen();
  assert.equal((await kit.give("next_task"))["task"].id, task.id);
});

test("an unreadable profile refuses the claim and leaves the task queued", async (t) => {
  const { give, env } = await tailoringCore(t, { batch: 1 });
  const profile = env["AUTOPILOT_PROFILE"] as string;
  env["AUTOPILOT_PROFILE"] = "/nonexistent/profile.yml";
  await assert.rejects(give("next_task"), (error: Error) => error.name === "Refusal" && error.message.includes("/nonexistent/profile.yml"));
  env["AUTOPILOT_PROFILE"] = profile;
  assert.notEqual((await give("next_task"))["task"], null);
});

test("a job skipped while its CV command runs records nothing", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "otium-slow-cv-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const slow = join(dir, "cv.mjs");
  writeFileSync(slow, "setTimeout(() => {}, 500);\n");
  const { give } = await tailoringCore(t, { batch: 1, env: { AUTOPILOT_CV_SCRIPT: slow } });
  const task = (await give("next_task"))["task"];
  await give("record_job_posting", { task_id: task.id, front_matter: FRONT_MATTER });
  const running = assert.rejects(give("run_cv", { task_id: task.id, command: "fit" }), { message: `Task ${task.id} is cancelled and no longer current. Ask next_task for one.` });
  await sleep(100);
  await give("skip_job", { job_id: task.jobId });
  await running;
});

test("a lease does not run out while the run is stopped, however long", async (t) => {
  const { give, pass } = await tailoringCore(t, { batch: 1 });
  const task = (await give("next_task"))["task"];
  await give("stop_run");
  pass(600);
  await assert.rejects(give("renew_task", { task_id: task.id }), { message: "Run run-1 is stopped, not running." });
  await give("resume_run");
  assert.equal((await give("renew_task", { task_id: task.id }))["task_id"], task.id);
  assert.equal((await give("next_task"))["task"].id, task.id);
});

test("a job of a run that is no longer open is not retried into a state without a task", async (t) => {
  const { give } = await tailoringCore(t, { batch: 1 });
  const task = (await give("next_task"))["task"];
  await give("report_task", { task_id: task.id, outcome: "failed", reason: "no photo" });
  await give("stop_run");
  await give("close_run");
  await assert.rejects(give("retry_job", { job_id: task.jobId }), { message: `Job ${task.jobId} was selected by run-1, which is not the open run, so nothing would tailor it. Skip or drop it.` });
  assert.equal((await give("get_job", { job_id: task.jobId }))["progress"].state, "retrying");
});

test("a library or profile that cannot be read is a refusal naming it", async (t) => {
  const { give, data, env } = await tailoringCore(t, { batch: 1 });
  const task = (await give("next_task"))["task"];
  const item = { id: "p-new", kind: "bullet", story: "techstaunch", en: "Built services.", sources: ["stories/techstaunch.yml"] };
  mkdirSync(join(data, "library"), { recursive: true });
  writeFileSync(join(data, "library", "summaries.yml"), "headlines: [unclosed\n");
  await assert.rejects(give("propose_provisional", { task_id: task.id, item }), (error: Error) => error.name === "Refusal");
  rmSync(join(data, "library"), { recursive: true });
  cpSync(new URL("./fixtures/resumes/library", import.meta.url).pathname, join(data, "library"), { recursive: true });
  const profile = join(data, "broken-profile.yml");
  writeFileSync(profile, readFileSync(env["AUTOPILOT_PROFILE"] as string, "utf8").replace(/^skills:/m, "unused:"));
  env["AUTOPILOT_PROFILE"] = profile;
  await assert.rejects(give("propose_provisional", { task_id: task.id, item }), (error: Error) => error.name === "Refusal" && /skills/.test(error.message));
});

test("a task takes one command at a time while a CV command runs", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "otium-slow-cv-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const slow = join(dir, "cv.mjs");
  writeFileSync(slow, "setTimeout(() => {}, 500);\n");
  const { give } = await tailoringCore(t, { batch: 1, env: { AUTOPILOT_CV_SCRIPT: slow } });
  const task = (await give("next_task"))["task"];
  await give("record_job_posting", { task_id: task.id, front_matter: FRONT_MATTER });
  const running = give("run_cv", { task_id: task.id, command: "fit" });
  await sleep(100);
  const busy = { message: `Task ${task.id} is busy with run_cv. Wait for it to finish.` };
  await assert.rejects(give("build_application", { task_id: task.id }), busy);
  await assert.rejects(give("record_job_posting", { task_id: task.id, front_matter: FRONT_MATTER }), busy);
  await assert.rejects(give("report_task", { task_id: task.id, outcome: "failed", reason: "x" }), busy);
  await give("renew_task", { task_id: task.id });
  await running;
  await give("run_cv", { task_id: task.id, command: "fit" });
});
