// A selected job taken to tailored by an agent through commands only, over MCP on the real
// service. The CV commands are fakes with the real command line.

import assert from "node:assert/strict";
import { cpSync, existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";

import { parse, stringify } from "yaml";

import { AGENT, startCore, type Surface } from "./core-kit.ts";
import { FRONT_MATTER } from "./core-tasks-kit.ts";
import { NOW, PROFILE, SEARCH } from "./fixture-boards.ts";
import { FixtureServer } from "./fixture-server.ts";

const LIBRARY = new URL("./fixtures/resumes/library", import.meta.url).pathname;

const JUDGEMENTS = [{ must: "Works well in a team", status: "have", evidence: "stories/techstaunch.yml#what_i_did" }];
const FIT = { judgements: JUDGEMENTS, verdict: "apply", reason: "fits" };

async function done(surface: Surface, command: string, input: Record<string, unknown> = {}): Promise<Record<string, any>> {
  const answer = await surface.give(command, input);
  assert.equal(answer.refused, null, `${command}: ${answer.refused}`);
  return answer.data;
}

/** A run with one selected job, and the task for it claimed. */
async function claimed(t: TestContext) {
  const greenhouse = new FixtureServer();
  const env = { AUTOPILOT_GREENHOUSE_API: `${await greenhouse.start()}/v1`, AUTOPILOT_PROFILE: PROFILE, AUTOPILOT_NOW: NOW, AUTOPILOT_CV_SCRIPT: new URL("./fixtures/fake-cv.mjs", import.meta.url).pathname };
  t.after(async () => {
    greenhouse.reset();
    await greenhouse.stop();
  });
  const search = stringify({ ...(parse(readFileSync(SEARCH, "utf8")) as Record<string, unknown>), sources: [{ system: "greenhouse", board: "scored" }], batch_size: 1 });
  const { mcp, data } = await startCore(t, { env, search, seed: (dir) => cpSync(LIBRARY, join(dir, "library"), { recursive: true }) });
  await done(mcp, "start_run");
  for (const end = Date.now() + 20_000; Date.now() < end; await sleep(50)) {
    const sourcing = (await done(mcp, "get_status"))["sourcing"];
    if (sourcing && sourcing.state !== "sourcing") break;
  }
  const task = (await done(mcp, "next_task"))["task"];
  const on = (command: string, input: Record<string, unknown> = {}) => done(mcp, command, { task_id: task.id, ...input });
  const refusal = async (command: string, input: Record<string, unknown> = {}) => (await mcp.give(command, { task_id: task.id, ...input })).refused ?? "";
  return { mcp, data, task, on, refusal };
}

test("a test playing the agent takes a selected job to tailored through commands only", async (t) => {
  const { data, task, on, refusal } = await claimed(t);
  const posting = await on("record_job_posting", { front_matter: FRONT_MATTER });
  assert.equal(posting["path"], join(task.folder, "job_posting.md"));
  assert.ok(existsSync(join(data, posting["path"])));
  assert.equal((await on("run_cv", { command: "fit" }))["ok"], true);
  await on("record_fit", FIT);
  assert.equal((await on("build_application"))["ok"], true);
  const record = await on("report_task", { outcome: "done" });
  assert.equal(record["progress"].state, "tailored");
  assert.equal(record["job"].status, "Drafting");
  assert.deepEqual(record["stages"].map((s: any) => s.stage), ["sourced", "scored", "selected", "checked_open", "tailored"]);
  const produced = record["stages"].at(-1).produced;
  assert.deepEqual([produced.folder, produced.verdict, produced.missing], [task.folder, "apply", ["Kubernetes in production"]]);
  assert.ok(record["events"].some((e: any) => e.kind === "task_reported" && e.who === `agent:${AGENT}`));
  assert.match(await refusal("report_task", { outcome: "done" }), /is done and no longer current/);
});

test("report done is refused until the posting, the fit and every check are there", async (t) => {
  const { task, on, refusal } = await claimed(t);
  assert.equal(await refusal("run_cv", { command: "fit" }), `Record the job posting of task ${task.id} first (record_job_posting).`);
  await on("record_job_posting", { front_matter: FRONT_MATTER });
  assert.match(await refusal("record_fit", FIT), /^Run fit .* until it passes/);
  await on("run_cv", { command: "fit" });
  assert.equal(await refusal("report_task", { outcome: "done" }), `Job ${task.jobId} is not tailored yet: the fit rows and verdict are not recorded; select has not run; check-truth has not run; build has not run; ats-check has not run.`);
  assert.equal(await refusal("report_task", { outcome: "failed" }), "A failed task needs a reason.");
});

test("report failed parks the job with the cause; retried, a new task goes on in the same folder", async (t) => {
  const { mcp, task, on } = await claimed(t);
  await on("record_job_posting", { front_matter: FRONT_MATTER });
  await on("run_cv", { command: "fit" });
  await on("record_fit", FIT);
  const parked = await on("report_task", { outcome: "failed", reason: "the build needs a photo" });
  assert.deepEqual([parked["progress"].state, parked["progress"].why], ["retrying", "the build needs a photo"]);
  assert.equal((await done(mcp, "next_task"))["task"], null);
  await done(mcp, "retry_job", { job_id: task.jobId });
  const again = (await done(mcp, "next_task"))["task"];
  assert.notEqual(again.id, task.id);
  assert.equal(again.folder, task.folder);
  assert.equal((await done(mcp, "build_application", { task_id: again.id }))["ok"], true);
  assert.equal((await done(mcp, "report_task", { task_id: again.id, outcome: "done" }))["progress"].state, "tailored");
});

test("a provisional item is written for this application only, and a leaf module's refusal is passed on", async (t) => {
  const { data, task, on, refusal } = await claimed(t);
  const item = { id: "p-new", kind: "bullet", story: "techstaunch", en: "Cut Python build time by 25%.", sources: ["stories/techstaunch.yml#what_i_did"] };
  const proposed = await on("propose_provisional", { item });
  assert.deepEqual([`applications/${proposed["forApp"]}`, proposed["critical"]], [task.folder, true]);
  assert.match(readFileSync(join(data, "library", "provisional.yml"), "utf8"), /p-new/);
  assert.equal(await refusal("propose_provisional", { item }), "Library id p-new is taken; choose another id.");
});
