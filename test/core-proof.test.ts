// What an application leaves behind: every value written into its form with where it came from,
// and the employer's confirmation mail as proof where no confirmation page comes. Browser and
// mailbox are fakes.

import assert from "node:assert/strict";
import { cpSync } from "node:fs";
import { join } from "node:path";
import { test, type TestContext } from "node:test";

import type { Mail, MailQuery } from "../src/accounts/mail.ts";
import { Tracker } from "../src/tracker/tracker.ts";
import { FAKE_CV, fakeBrowser, readyToStage, setSetting, tailorNext } from "./core-apply-kit.ts";
import { tailoringCore, type TaskKit } from "./core-tasks-kit.ts";
import { NOW } from "./fixture-boards.ts";

const ANSWERS = new URL("../examples/user-data/answers.yml", import.meta.url).pathname;

async function applying(t: TestContext) {
  const browser = fakeBrowser();
  const inbox: Pick<Mail, "id" | "from" | "subject" | "text">[] = [];
  const source = {
    find: async (q: MailQuery): Promise<Mail[]> => inbox.filter((m) => q.from(m.from) && !q.skip?.(m.id)).map((m) => ({ ...m, to: q.to, receivedAt: NOW })),
  };
  const kit = await tailoringCore(t, { batch: 1, env: { AUTOPILOT_CV_SCRIPT: FAKE_CV }, browser, mail: { source, senders: { greenhouse: ["@greenhouse.io"] } } });
  cpSync(ANSWERS, join(kit.data, "answers.yml"));
  await readyToStage(kit.data);
  setSetting(kit.data, "pipeline.approval.new_system", false);
  setSetting(kit.data, "pipeline.accounts.address", "jordan+jobs@example.com");
  const jobId = await tailorNext(kit.give);
  await kit.settle(jobId, "staged");
  const task = (await kit.give("next_task"))["task"];
  const on = (command: string, input: Record<string, unknown> = {}) => kit.give(command, { task_id: task.id, ...input });
  const record = (kit_: TaskKit = kit) => kit_.give("get_job", { job_id: jobId });
  const confirmation = () =>
    inbox.push({ id: "m1", from: "no-reply@greenhouse.io", subject: "Thank you for applying", text: `We have received your application to ${task.company}.` });
  return { ...kit, browser, jobId, task, on, record, confirmation };
}

test("every value written into a form is recorded with its source, and get_job shows them", async (t) => {
  const { on, record } = await applying(t);
  await on("record_form_value", { field: "How did you hear about us?", value: "Job board (Jobbörse)", required: true, source: "answers" });
  await on("record_form_value", { field: "Why this role?", value: "The pipelines.", required: true, source: "written", ref: "letter", confidence: 0.7 });
  await assert.rejects(on("record_form_value", { field: "How did you hear about us?", value: "A friend", required: true, source: "written", ref: "letter", confidence: 1 }), /answers\.yml/);
  const answers = (await record())["application"].answers;
  assert.deepEqual(answers.map((a: any) => [a.field, a.source, a.ref]), [["How did you hear about us?", "answers", "heard-about-us"], ["Why this role?", "written", "letter"]]);
});

test("a diversity question is never written by the agent", async (t) => {
  const { on } = await applying(t);
  const asked = await on("resolve_questions", { questions: [{ question: "What is your ethnicity?", required: true }] });
  assert.deepEqual(asked["write"], []);
  await assert.rejects(on("record_form_value", { field: "What is your ethnicity?", value: "x", required: true, source: "written", ref: "letter", confidence: 1 }), /needs_you/);
  await on("record_form_value", { field: "Veteran status", value: "Prefer not to say", required: false, source: "rule" });
});

test("with no confirmation page the employer's confirmation mail is the proof", async (t) => {
  const { on, record, browser, task, confirmation } = await applying(t);
  await on("ready_to_submit");
  browser.show(task.applyUrl);
  await assert.rejects(on("record_submission"), /no confirmation mail/);
  confirmation();
  assert.equal((await on("record_submission"))["by"], "mail");
  await on("report_task", { outcome: "done" });
  const done = await record();
  assert.deepEqual([done["progress"].state, done["application"].proof.by, done["application"].proof.mail.from], ["applied", "mail", "no-reply@greenhouse.io"]);
});

test("a confirmation mail that arrives after the job went to the user records it as applied", async (t) => {
  const { give, on, record, task, confirmation, settle, jobId, data, pass } = await applying(t);
  await on("ready_to_submit");
  await on("report_task", { outcome: "needs_you", reason: "no confirmation came" });
  assert.equal((await record())["progress"].state, "needs_you");
  confirmation();
  // The fixed clock has to move for a read to count as asked after the last one.
  pass(1);
  await give("read_replies", {}, "dashboard");
  const done = await settle(jobId, "applied");
  assert.deepEqual([done["job"].status, done["application"].proof.by], ["Submitted", "mail"]);
  const row = Tracker.use(data, (tracker) => tracker.list({ all: true })).find((e) => e.company === task.company);
  assert.equal(row?.status, "Submitted");
});
