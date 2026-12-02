// A job's stages on the new core: the record a command shows, and skip, retry, drop and hand
// back, with the moves the table refuses. No command sources or advances a job yet, so the
// jobs are seeded through the core's own stage functions.

import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";

import { openCore, type Core } from "../src/core/core.ts";
import { openCoreDatabase, transaction } from "../src/core/db.ts";
import { addSourced, advance, park, STAGES, type Stage } from "../src/core/stages.ts";
import type { Change } from "../src/core/runs.ts";
import { Tracker } from "../src/tracker/tracker.ts";
import { startCore } from "./core-kit.ts";

const NOW = "2026-11-15T20:00:00.000Z";

function seed(data: string, work: (c: Change) => void): void {
  const db = openCoreDatabase(data);
  transaction(db, () => work({ db, who: "agent:seed", reason: "seeded", at: NOW }));
  db.close();
}

/** A new job taken through the stages up to `upTo`; returns its id. */
function jobAt(c: Change, company: string, upTo: Stage): string {
  const id = addSourced(c, { company, role: "AI Engineer", url: `https://example.test/${company}` }, { tookIn: { source: "greenhouse" }, produced: { title: "AI Engineer" } });
  for (const stage of STAGES.slice(1, STAGES.indexOf(upTo) + 1)) advance(c, id, stage, { tookIn: { for: stage }, produced: { done: stage } });
  return id;
}

function setUp(t: TestContext, work: (c: Change) => void): { core: Core; data: string } {
  const data = mkdtempSync(join(tmpdir(), "autopilot-jobs-"));
  t.after(() => rmSync(data, { recursive: true, force: true }));
  const core = openCore(data, () => new Date(NOW));
  t.after(() => core.close());
  seed(data, work);
  return { core, data };
}

const give = (core: Core, name: string, input: Record<string, unknown>): Promise<Record<string, any>> => core.give(name, input, "cli");
const record = (core: Core, id: string) => give(core, "get_job", { job_id: id });
const events = (r: Record<string, any>) => r["events"].map((e: any) => [e.kind, e.change.from, e.change.to]);

test("a job's record lists every stage it passed, what each took in and produced, and every event, in order", async (t) => {
  const { core } = setUp(t, (c) => jobAt(c, "Acme", "selected"));
  const r = await record(core, "job-1");
  assert.deepEqual(r["progress"], { state: "selected", stoppedAt: null, why: null, cause: null, approval: null });
  assert.deepEqual(r["stages"], [
    { stage: "sourced", tookIn: { source: "greenhouse" }, produced: { title: "AI Engineer" }, at: NOW },
    { stage: "scored", tookIn: { for: "scored" }, produced: { done: "scored" }, at: NOW },
    { stage: "selected", tookIn: { for: "selected" }, produced: { done: "selected" }, at: NOW },
  ]);
  assert.deepEqual(events(r), [
    ["job_added", null, "Evaluated"],
    ["job_moved", null, "sourced"],
    ["job_moved", "sourced", "scored"],
    ["job_moved", "scored", "selected"],
  ]);
  assert.equal(r["job"].status, "Evaluated");
});

test("a move the table does not allow is refused", async (t) => {
  const { data } = setUp(t, (c) => jobAt(c, "Acme", "scored"));
  assert.throws(() => seed(data, (c) => advance(c, "job-1", "tailored", {})), { message: "Job job-1 is scored; it cannot become tailored." });
});

test("retry resumes a retrying job at the stage where it stopped", async (t) => {
  const { core } = setUp(t, (c) => park(c, jobAt(c, "Acme", "gated"), "retrying", "documents config"));
  assert.deepEqual((await record(core, "job-1"))["progress"], { state: "retrying", stoppedAt: "gated", why: "documents config", cause: null, approval: null });

  const r = await give(core, "retry_job", { job_id: "job-1", reason: "config added" });
  assert.deepEqual(r["progress"], { state: "gated", stoppedAt: null, why: null, cause: null, approval: null });
  assert.equal(r["stages"].length, 6);
  assert.deepEqual(events(r).at(-1), ["job_retried", "retrying", "gated"]);
});

test("hand back resumes a job that needs the user, keeping the note", async (t) => {
  const { core } = setUp(t, (c) => park(c, jobAt(c, "Acme", "applying"), "needs_you", "captcha"));
  assert.equal((await record(core, "job-1"))["job"].status, "NeedsYou");
  await assert.rejects(() => give(core, "retry_job", { job_id: "job-1" }), { message: "Job job-1 is needs_you, not retrying. Only a retrying job is retried." });

  const r = await give(core, "hand_back_job", { job_id: "job-1", reason: "solved it" });
  assert.equal(r["progress"].state, "applying");
  assert.equal(r["job"].status, "Drafting");
  assert.equal(r["events"].findLast((e: any) => e.kind === "job_handed_back").reason, "solved it");
  await assert.rejects(() => give(core, "hand_back_job", { job_id: "job-1" }), { message: "Job job-1 is applying, not waiting for you. Only a job that needs you is handed back." });
});

test("skip ends a job, and nothing brings it back", async (t) => {
  const { core } = setUp(t, (c) => jobAt(c, "Acme", "selected"));
  const r = await give(core, "skip_job", { job_id: "job-1" });
  assert.deepEqual(r["progress"], { state: "skipped", stoppedAt: "selected", why: "no reason given", cause: null, approval: null });
  assert.equal(r["job"].status, "Skipped");
  await assert.rejects(() => give(core, "skip_job", { job_id: "job-1" }), { message: "Job job-1 is skipped; it cannot become skipped." });
});

test("drop needs a reason and records it", async (t) => {
  const { core } = setUp(t, (c) => jobAt(c, "Acme", "selected"));
  await assert.rejects(() => give(core, "drop_job", { job_id: "job-1" }), /drop_job: reason/);
  const r = await give(core, "drop_job", { job_id: "job-1", reason: "the form is gone", cause: "no_way_to_apply" });
  assert.deepEqual(r["progress"], { state: "skipped", stoppedAt: "selected", why: "the form is gone", cause: "no_way_to_apply", approval: null });
  assert.equal(r["events"].findLast((e: any) => e.kind === "job_dropped").reason, "the form is gone");
});

test("a job dropped because its posting closed is closed", async (t) => {
  const { core } = setUp(t, (c) => jobAt(c, "Acme", "selected"));
  assert.equal((await give(core, "drop_job", { job_id: "job-1", reason: "404", cause: "posting_closed" }))["progress"].state, "closed");
});

test("a job dropped as already applied is in the ledger as applied, and in the tracker", async (t) => {
  const { core, data } = setUp(t, (c) => jobAt(c, "Acme", "selected"));
  const r = await give(core, "drop_job", { job_id: "job-1", reason: "confirmation mail of 3 November", cause: "already_applied" });
  assert.equal(r["job"].status, "Applied");
  assert.equal(r["progress"].state, "skipped");
  assert.deepEqual(Tracker.use(data, (x) => x.list().map((e) => [e.company, e.status])), [["Acme", "Applied"]]);
});

test("a ledger entry that never entered the stages cannot be moved", async (t) => {
  const { core } = setUp(t, () => undefined);
  await give(core, "add_application", { company: "Omega", role: "Intern" });
  assert.deepEqual([(await record(core, "job-1"))["progress"], (await record(core, "job-1"))["stages"]], [null, []]);
  await assert.rejects(() => give(core, "skip_job", { job_id: "job-1" }), { message: "Job job-1 is not in the pipeline: the ledger has it as Applied." });
});

test("MCP, HTTP and the CLI give the job commands and refuse a move with the same message", async (t) => {
  const { all, data } = await startCore(t);
  seed(data, (c) => {
    jobAt(c, "Acme", "applied");
    jobAt(c, "Beta", "selected");
    jobAt(c, "Gamma", "selected");
    jobAt(c, "Delta", "selected");
  });
  const said = [];
  for (const [i, surface] of all.entries()) {
    said.push((await surface.give("skip_job", { job_id: "job-1" })).refused);
    const dropped = await surface.give("drop_job", { job_id: `job-${i + 2}`, reason: "twice on the board", cause: "duplicate" });
    assert.equal(dropped.refused, null, surface.name);
  }
  assert.deepEqual(said, Array(3).fill("Job job-1 is applied; it cannot become skipped."));
});
