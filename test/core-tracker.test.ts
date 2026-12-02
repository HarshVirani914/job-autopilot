// The tracker view of the ledger and the list of what waits for the user, as commands: what
// is kept on an application after applying, with an event for each change.

import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";

import { openCore, type Who } from "../src/core/core.ts";
import { Settings } from "../src/settings/store.ts";
import { Tracker } from "../src/tracker/tracker.ts";
import { tailoringCore } from "./core-tasks-kit.ts";

function core(t: TestContext) {
  const data = mkdtempSync(join(tmpdir(), "otium-tracker-"));
  const opened = openCore(data, () => new Date("2026-12-02T10:00:00.000Z"), { stateDb: join(data, "none.db") });
  t.after(() => {
    opened.close();
    rmSync(data, { recursive: true, force: true });
  });
  const give = (command: string, input: Record<string, unknown> = {}, who: Who = "dashboard") => opened.give(command, input, who) as Promise<Record<string, any>>;
  return { data, give };
}

test("a status, contact, note and follow-up date changed on an application each append an event", async (t) => {
  const { give, data } = core(t);
  const job = (await give("add_application", { company: "Acme", role: "ML Intern" }))["job"];
  const changed = (await give("update_application", { job_id: job.id, status: "Replied", contacts: "Kim, recruiter", notes: "call on Friday", follow_up: "2026-12-05", reason: "they wrote" }))["job"];
  assert.deepEqual([changed.status, changed.contacts, changed.notes, changed.followUp], ["Replied", "Kim, recruiter", "call on Friday", "2026-12-05"]);
  const events = async () => (await give("list_ledger", { job_id: job.id }))["events"].slice(1);
  assert.deepEqual(
    (await events()).map((e: any) => [e.kind, e.change.to, e.reason, e.who]),
    [
      ["job_status_changed", "Replied", "they wrote", "dashboard"],
      ["job_contacts_changed", "Kim, recruiter", "they wrote", "dashboard"],
      ["job_notes_changed", "call on Friday", "they wrote", "dashboard"],
      ["job_follow_up_changed", "2026-12-05", "they wrote", "dashboard"],
    ],
  );
  await give("update_application", { job_id: job.id, notes: "call on Friday", follow_up: "" });
  assert.deepEqual((await events()).slice(4).map((e: any) => [e.kind, e.change.from, e.change.to]), [["job_follow_up_changed", "2026-12-05", ""]]);
  const [row] = Tracker.use(data, (tracker) => tracker.list());
  assert.deepEqual([row?.status, row?.notes], ["Replied", "call on Friday"]);
  await give("import_ledger");
  assert.equal((await give("list_applications"))["applications"][0].status, "Replied");
});

test("applications made by hand are listed next to Otium's, with the tracker's notes", async (t) => {
  const { give, data } = core(t);
  Tracker.use(data, (tracker) => {
    tracker.upsert({ company: "Beta", role: "Data Student", status: "Submitted", channel: "autopilot", notes: "sent overnight" });
    tracker.upsert({ company: "Gamma", role: "AI Intern", status: "Ghosted" });
    tracker.upsert({ company: "Delta", role: "Research Intern", status: "Drafting" });
  });
  await give("import_ledger");
  await give("add_application", { company: "Acme", role: "ML Intern" });
  const listed = (await give("list_applications"))["applications"];
  assert.deepEqual(
    listed.map((a: any) => [a.company, a.status, a.channel, a.notes]).sort(),
    [["Acme", "Applied", "manual", ""], ["Beta", "Submitted", "autopilot", "sent overnight"], ["Gamma", "Ghosted", "manual", ""]],
  );
  const drafting = (await give("list_ledger"))["jobs"].find((j: any) => j.company === "Delta");
  await assert.rejects(give("update_application", { job_id: drafting.id, status: "Offer" }), { message: `Job ${drafting.id} is not an application: the ledger has it as Drafting.` });
});

test("what needs you lists each waiting job with why, until it is handed back or skipped", async (t) => {
  const kit = await tailoringCore(t);
  const first = (await kit.give("next_task"))["task"];
  const second = (await kit.give("next_task", { worker: "second" }))["task"];
  await kit.give("report_task", { task_id: first.id, outcome: "needs_you", reason: "a CAPTCHA" });
  await kit.give("report_task", { task_id: second.id, worker: "second", outcome: "needs_you", reason: "a login" });
  const waiting = async () => (await kit.give("list_needs_you", {}, "dashboard"))["jobs"];
  assert.deepEqual((await waiting()).map((w: any) => [w.job.id, w.stoppedAt, w.why, w.approval]).sort(), [[first.jobId, "checked_open", "a CAPTCHA", null], [second.jobId, "checked_open", "a login", null]].sort());
  await kit.give("hand_back_job", { job_id: first.jobId, reason: "solved it" }, "dashboard");
  await kit.give("skip_job", { job_id: second.jobId }, "dashboard");
  assert.deepEqual(await waiting(), []);
});

test("a deadline is kept on an application, and each application says whether it is due and why", async (t) => {
  const { give, data } = core(t);
  const add = async (company: string, status = "Applied") => (await give("add_application", { company, role: "ML Intern", status }))["job"].id as string;
  const [silent, dated, answered, over, planned] = [await add("Silent"), await add("Dated", "Interviewing"), await add("Answered", "Replied"), await add("Over", "Rejected"), await add("Planned")];
  const set = (await give("update_application", { job_id: dated, deadline: "2026-12-04", reason: "they want the task back" }))["job"];
  assert.equal(set.deadline, "2026-12-04");
  await give("update_application", { job_id: over, deadline: "2026-12-04", follow_up: "2026-12-01" });
  await give("update_application", { job_id: planned, follow_up: "2027-02-01" });

  const later = openCore(data, () => new Date("2026-12-20T10:00:00.000Z"), { stateDb: join(data, "none.db") });
  t.after(() => later.close());
  const due = async (settings: object) => {
    const listed = (await later.give("list_applications", settings, "dashboard")) as Record<string, any>;
    return Object.fromEntries(listed["applications"].map((a: any) => [a.id, a.due]));
  };
  assert.deepEqual(await due({}), { [silent]: ["no_reply"], [dated]: ["deadline"], [answered]: [], [over]: [], [planned]: [] });

  const settings = Settings.open(data);
  settings.set("pipeline.tracker.follow_up_days", 30, "dashboard");
  settings.close();
  assert.deepEqual((await due({}))[silent], []);

  await give("update_application", { job_id: dated, deadline: "" });
  assert.equal(((await later.give("list_ledger", { job_id: dated }, "dashboard")) as Record<string, any>)["jobs"][0].deadline, null);
});
