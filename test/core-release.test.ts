// What the pipeline does with a tailored job by itself: the gate, staging into the job's upload
// folder, parking for a cause until it is fixed, and asking before a submit.

import assert from "node:assert/strict";
import { cpSync, existsSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test, type TestContext } from "node:test";

import { PDFDocument } from "pdf-lib";
import { parse } from "yaml";

import { openCoreDatabase, transaction } from "../src/core/db.ts";
import { addSourced, advance, STAGES } from "../src/core/stages.ts";
import { Settings } from "../src/settings/store.ts";
import { FRONT_MATTER, tailoringCore } from "./core-tasks-kit.ts";

const LIBRARY = new URL("./fixtures/resumes/library", import.meta.url).pathname;
const ENV = { AUTOPILOT_CV_SCRIPT: new URL("./fixtures/fake-cv.mjs", import.meta.url).pathname };

/** A run of one job, tailored; `musts` are the posting's must-haves, every one of which the fake fit check covers unless it names something the profile lacks. */
async function tailored(t: TestContext, musts = ["Python experience"]) {
  const kit = await tailoringCore(t, { batch: 1, env: ENV });
  cpSync(LIBRARY, join(kit.data, "library"), { recursive: true });
  // Preflight takes any file; staging merges them, so they have to be real PDFs.
  const pdf = await PDFDocument.create();
  pdf.addPage();
  const bytes = await pdf.save();
  for (const file of ["transcript.pdf", "enrollment-certificate.pdf"]) writeFileSync(join(kit.data, "documents", file), bytes);
  const task = (await kit.give("next_task"))["task"];
  const on = (command: string, input: Record<string, unknown> = {}) => kit.give(command, { task_id: task.id, ...input });
  await on("record_job_posting", { front_matter: { ...FRONT_MATTER, must_haves: musts } });
  await on("run_cv", { command: "fit" });
  await on("record_fit", { judgements: [], verdict: "apply", reason: "fits" });
  assert.equal((await on("build_application"))["ok"], true);
  await on("report_task", { outcome: "done" });
  return { ...kit, jobId: task.jobId as string };
}

/** Seeds an application Otium submitted earlier through a system, which no command can do yet. */
function appliedBefore(data: string, system: string): void {
  const db = openCoreDatabase(data);
  transaction(db, () => {
    const c = { db, who: "agent:seed" as const, reason: "seeded", at: "2026-11-01T00:00:00.000Z" };
    const id = addSourced(c, { company: "Earlier", role: "Data Engineer", url: "" }, {});
    for (const stage of STAGES.slice(1)) advance(c, id, stage, stage === "staged" ? { produced: { system } } : {});
  });
  db.close();
}

function set(data: string, key: string, value: unknown): void {
  const settings = Settings.open(data);
  settings.set(key, value, "test");
  settings.close();
}

const stagesOf = (record: Record<string, any>): string[] => record["stages"].map((s: any) => s.stage);

test("a released job is staged into its upload folder, without asking when its system was applied through before", async (t) => {
  const { settle, jobId, data, env } = await tailored(t);
  appliedBefore(data, "greenhouse");
  const record = await settle(jobId, "staged");
  assert.deepEqual(stagesOf(record).slice(-2), ["gated", "staged"]);
  assert.deepEqual(record["stages"].at(-2).produced, { released: true, reasons: [], match: record["stages"].at(-2).produced.match, cases: record["stages"].at(-2).produced.cases });
  const produced = record["stages"].at(-1).produced;
  assert.equal(produced.system, "greenhouse");
  assert.equal(produced.folder, join(env["AUTOPILOT_STAGING"] as string, jobId));
  for (const name of produced.documents) assert.ok(existsSync(join(produced.folder, name)), name);
  assert.ok(existsSync(join(produced.folder, produced.anlagen)));
});

test("a job the gate holds waits in needs you with the reasons, and goes on to staging once approved", async (t) => {
  const { give, settle, jobId, data } = await tailored(t, ["Python experience", "Kubernetes in production"]);
  appliedBefore(data, "greenhouse");
  const held = await settle(jobId, "needs_you");
  assert.deepEqual([held["progress"].stoppedAt, held["progress"].approval, held["job"].status], ["gated", "asked", "NeedsYou"]);
  assert.match(held["progress"].why, /^approve: match \d+% is in the ask band .*missing must-haves: Kubernetes in production/);
  await assert.rejects(give("hand_back_job", { job_id: jobId }), { message: `Job ${jobId} waits for your approval. Approve or skip it.` });
  await give("approve_job", { job_id: jobId }, "dashboard");
  assert.equal((await settle(jobId, "staged"))["progress"].approval, "given");
});

test("a missing documents config parks the job waiting for it, and the job goes on from staging once it is there", async (t) => {
  const { give, settle, jobId, data } = await tailored(t);
  appliedBefore(data, "greenhouse");
  const config = join(data, "documents.yml");
  renameSync(config, `${config}.away`);
  const parked = await settle(jobId, "retrying");
  assert.deepEqual([parked["progress"].stoppedAt, parked["progress"].why], ["gated", "waiting for: documents config"]);
  renameSync(`${config}.away`, config);
  const record = await settle(jobId, "staged");
  assert.equal(stagesOf(record).filter((s) => s === "tailored").length, 1);
  assert.equal((await give("next_task"))["task"].kind, "apply");
});

test("by default only the first application through a system asks before submitting", async (t) => {
  const { give, settle, jobId } = await tailored(t);
  const asked = await settle(jobId, "needs_you");
  assert.deepEqual([asked["progress"].stoppedAt, asked["progress"].why], ["staged", "approve before submitting: first application through greenhouse"]);
  const approved = await give("approve_job", { job_id: jobId });
  assert.equal(approved["progress"].state, "staged");
  assert.ok(approved["events"].some((e: any) => e.kind === "job_approved"));
  await assert.rejects(give("approve_job", { job_id: jobId }), { message: `Job ${jobId} is staged and does not wait for your approval.` });
});

test("the switches decide when a submit is asked about", async (t) => {
  const off = await tailored(t);
  set(off.data, "pipeline.approval.new_system", false);
  assert.equal((await off.settle(off.jobId, "staged"))["progress"].approval, null);

  const every = await tailored(t);
  appliedBefore(every.data, "greenhouse");
  set(every.data, "pipeline.approval.always", true);
  assert.match((await every.settle(every.jobId, "needs_you"))["progress"].why, /every application/);
});

const LETTER = "meta: { company: Acme, role: Data Engineer, lang: en }\nbody:\n  blocks:\n    - lib: letter-techstaunch\n    - lib: closing-en\n";

/** A tailored job that waits for approval before its submit, with the letter the fake select does not write. */
async function waiting(t: TestContext) {
  const kit = await tailored(t);
  const record = await kit.settle(kit.jobId, "needs_you");
  const folder = join(kit.data, record["stages"].find((s: any) => s.stage === "tailored").produced.folder);
  writeFileSync(join(folder, "cover-letter.content.yml"), LETTER);
  return { ...kit, folder };
}

test("the user edits a waiting job's letter, and approves it in the same step", async (t) => {
  const { give, jobId, settle, folder } = await waiting(t);
  const shown = await give("get_letter", { job_id: jobId });
  assert.deepEqual([shown["editable"], shown["paragraphs"].map((p: any) => p.text)], [true, ["At TechStaunch I built services in Python for 9 months.", "I look forward to hearing from you."]]);
  await assert.rejects(give("edit_letter", { job_id: jobId, paragraphs: [{ index: 1, text: "" }] }, "agent:a"), /not yours to give/);
  await give("edit_letter", { job_id: jobId, paragraphs: [{ index: 0, text: "At TechStaunch I built services in Python." }, { index: 1, text: "" }], approve: true }, "dashboard");
  assert.deepEqual(parse(readFileSync(join(folder, "cover-letter.content.yml"), "utf8")).body.blocks, [{ lib: "letter-techstaunch", text: "At TechStaunch I built services in Python." }]);
  const record = await settle(jobId, "staged");
  assert.equal(record["progress"].approval, "given");
  await assert.rejects(give("edit_letter", { job_id: jobId, paragraphs: [{ index: 0, text: "x" }] }, "dashboard"), /does not wait for your approval/);
});

test("an edit that fails a check is refused with the reason, and the letter and the job stay as they were", async (t) => {
  const { give, jobId, folder } = await waiting(t);
  process.env["FAKE_CV_FAIL"] = "check-truth";
  t.after(() => void delete process.env["FAKE_CV_FAIL"]);
  await assert.rejects(give("edit_letter", { job_id: jobId, paragraphs: [{ index: 0, text: "I led a team of 99." }], approve: true }, "dashboard"), /unchanged: check-truth failed: .*99/);
  assert.equal(readFileSync(join(folder, "cover-letter.content.yml"), "utf8"), LETTER);
  assert.equal((await give("get_job", { job_id: jobId }))["progress"].state, "needs_you");
  delete process.env["FAKE_CV_FAIL"];
  await give("approve_job", { job_id: jobId }, "dashboard");
});
