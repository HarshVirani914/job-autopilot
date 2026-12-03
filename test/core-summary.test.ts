// What the new core leaves after a run: the summary it writes when a run stops or closes, and
// the artefacts retention deletes. The test plays the agent and reads the files.

import assert from "node:assert/strict";
import { existsSync, mkdirSync, readdirSync, readFileSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { test, type TestContext } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";

import { openCoreDatabase } from "../src/core/db.ts";
import { applyingCore, confirmationOf } from "./core-apply-kit.ts";
import { tailoringCore, type TaskKit } from "./core-tasks-kit.ts";
import { NOW } from "./discovery-kit.ts";

const DAY = 24 * 60;

/** Lets the pipeline work until `done`. */
async function work(kit: TaskKit, what: string, done: () => boolean): Promise<void> {
  const halt = kit.orchestrate();
  for (const end = Date.now() + 20_000; Date.now() < end && !done(); ) await sleep(20);
  await halt();
  assert.ok(done(), what);
}

const places = (kit: TaskKit) => {
  const root = dirname(kit.data);
  const env = kit.env;
  return { staging: env["AUTOPILOT_STAGING"] as string, proof: env["AUTOPILOT_PROOF"] as string, logs: join(root, "logs"), summaries: join(root, "summaries") };
};

/** A file that is `days` old by the core's clock. */
function aged(path: string, days: number): string {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, "x");
  const then = new Date(Date.parse(NOW) - days * DAY * 60_000);
  utimesSync(path, then, then);
  utimesSync(dirname(path), then, then);
  return path;
}

async function applying(t: TestContext) {
  const kit = await applyingCore(t);
  const root = dirname(kit.data);
  kit.env["AUTOPILOT_SUMMARY_DIR"] = join(root, "summaries");
  kit.env["AUTOPILOT_LOGS"] = join(root, "logs");
  return kit;
}

test("a stopped run writes its summary: what was applied with proof, and the time it took", async (t) => {
  const kit = await applying(t);
  const task = (await kit.give("next_task"))["task"];
  const on = (command: string, input: Record<string, unknown> = {}) => kit.give(command, { task_id: task.id, ...input });
  await on("ready_to_submit");
  kit.browser.show(confirmationOf(task.applyUrl));
  await on("record_submission");
  await on("report_task", { outcome: "done" });
  kit.pass(42);
  await kit.give("stop_run", { reason: "night over" });
  const path = join(places(kit).summaries, "core", "run-1.json");
  await work(kit, "a summary", () => existsSync(path));
  const summary = JSON.parse(readFileSync(path, "utf8"));
  assert.deepEqual([summary.run.status, summary.minutes, summary.stopReason], ["stopped", 42, "night over"]);
  assert.equal(summary.applied.length, 1);
  assert.deepEqual([summary.applied[0].jobId, existsSync(summary.applied[0].proof.screenshot)], [kit.jobId, true]);
  const text = readFileSync(join(places(kit).summaries, "core", "run-1.md"), "utf8");
  assert.match(text, /^# run-1: stopped \(night over\)/);
  assert.match(text, /Scored GmbH/);
  await kit.give("close_run");
  await work(kit, "the summary of the closed run", () => JSON.parse(readFileSync(path, "utf8")).run.status === "closed");
});

test("the summary lists what waits for the user, with the reason", async (t) => {
  const kit = await tailoringCore(t, { batch: 1 });
  kit.env["AUTOPILOT_SUMMARY_DIR"] = places(kit).summaries;
  const task = (await kit.give("next_task"))["task"];
  await kit.give("report_task", { task_id: task.id, outcome: "needs_you", reason: "captcha on the form" });
  await kit.give("stop_run");
  const path = join(places(kit).summaries, "core", "run-1.json");
  await work(kit, "a summary", () => existsSync(path));
  const summary = JSON.parse(readFileSync(path, "utf8"));
  assert.deepEqual(summary.needsYou.map((j: any) => [j.jobId, j.why, j.approval]), [[task.jobId, "captcha on the form", false]]);
  assert.equal(summary.stopReason, null);
});

test("a finished job's staged uploads go at once; its proof and letter stay", async (t) => {
  const kit = await applying(t);
  const staged = join(places(kit).staging, kit.jobId);
  assert.ok(existsSync(staged));
  const task = (await kit.give("next_task"))["task"];
  await kit.give("ready_to_submit", { task_id: task.id });
  kit.browser.show(confirmationOf(task.applyUrl));
  await kit.give("record_submission", { task_id: task.id });
  await kit.give("report_task", { task_id: task.id, outcome: "done" });
  await work(kit, "staging gone", () => !existsSync(staged));
  assert.deepEqual(readdirSync(join(places(kit).proof, "core", "run-1", kit.jobId)).sort(), ["confirmation.html", "final.png"]);
  assert.equal(readdirSync(join(kit.data, "applications")).length, 1);
});

test("after 15 days old artefacts, unsent drafts and unselected postings go, and nothing outside the folders", async (t) => {
  const kit = await applying(t);
  const at = places(kit);
  await kit.give("skip_job", { job_id: kit.jobId });
  const outside = aged(join(dirname(kit.data), "keep", "notes.txt"), 30);
  const old = aged(join(at.logs, "agent", "old.log"), 16);
  const young = aged(join(at.logs, "young.log"), 3);
  const shot = aged(join(at.proof, "core", "run-1", kit.jobId, "step-1.png"), 16);
  const proof = aged(join(at.proof, "core", "run-1", kit.jobId, "final.png"), 30);
  symlinkSync(dirname(outside), join(at.logs, "link"));
  const before = (await kit.give("list_postings", { outcome: "filtered" }, "dashboard"))["postings"].length;
  assert.ok(before > 0);
  const early = await kit.give("run_retention", {}, "dashboard");
  assert.deepEqual([early["counts"]["failed-draft"], early["counts"]["unselected-job"]], [0, 0]);
  assert.deepEqual([existsSync(old), existsSync(young), existsSync(shot)], [false, true, false]);
  kit.pass(16 * DAY);
  const late = await kit.give("run_retention", {}, "dashboard");
  assert.equal(late["counts"]["failed-draft"], 1);
  assert.ok(late["counts"]["unselected-job"] >= before);
  assert.deepEqual(readdirSync(join(kit.data, "applications")), []);
  assert.deepEqual([existsSync(proof), existsSync(outside)], [true, true]);
  assert.deepEqual((await kit.give("list_postings", { outcome: "filtered" }, "dashboard"))["postings"], []);
  const status = await kit.give("get_job", { job_id: kit.jobId });
  assert.equal(status["progress"].state, "skipped");
});

test("retention is the user's command, and it says in the log what it deleted", async (t) => {
  const kit = await applying(t);
  await assert.rejects(kit.give("run_retention"), { message: "run_retention is not yours to give." });
  aged(join(places(kit).logs, "old.log"), 20);
  await kit.give("run_retention", {}, "cli");
  const db = openCoreDatabase(kit.data);
  const event = db.prepare("SELECT who, kind, change FROM core_events WHERE subject_kind = 'artefacts' ORDER BY id DESC").get() as { who: string; kind: string; change: string };
  db.close();
  assert.deepEqual([event.who, event.kind], ["cli", "retention_ran"]);
  assert.match(event.change, /1 agent-log/);
});
