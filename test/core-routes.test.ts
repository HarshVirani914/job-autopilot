// A job found on a job board in the core: an agent follows it to where it is applied to
// before it is tailored, a job with no way to apply makes room for the next, and a board's own
// form and Easy Apply are applied to under the board's cap. The browser is a fake.

import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";

import { confirmationOf, FAKE_CV, fakeBrowser, readyToStage, setSetting, tailorNext } from "./core-apply-kit.ts";
import { tailoringCore, type TaskKit } from "./core-tasks-kit.ts";

const linkedin = (id: string, company: string) => ({
  id,
  url: `https://www.linkedin.com/jobs/view/${id}/`,
  title: "AI Engineer",
  company,
  location: "Munich, Germany",
  description: "Python and machine learning.",
  postedAt: null,
  companyApplyUrl: null,
});

const EMPLOYER = `<html><body><h1>AI Engineer</h1><p>${"We build machine learning systems in Python and care about shipping. ".repeat(12)}</p></body></html>`;
const ATS = "https://boards.greenhouse.io/freshco/jobs/4242";
const easyApplyPage = '<html><body><button aria-label="Easy Apply to this job">Easy Apply</button></body></html>';

async function board(t: TestContext, companies = ["Fresh GmbH"], batch = 1, alsoRead: { system: string; board: string }[] = []) {
  const browser = fakeBrowser();
  const kit = await tailoringCore(t, {
    batch,
    browser,
    env: { AUTOPILOT_CV_SCRIPT: FAKE_CV },
    portal: { site: "linkedin", postings: companies.map((company, i) => linkedin(String(100 + i), company)), alsoRead },
  });
  await readyToStage(kit.data);
  setSetting(kit.data, "pipeline.approval.new_system", false);
  setSetting(kit.data, "pipeline.pacing.min_gap_seconds", 0);
  setSetting(kit.data, "pipeline.pacing.max_gap_seconds", 0);
  return { ...kit, browser };
}

const next = async (kit: TaskKit): Promise<Record<string, any>> => (await kit.give("next_task"))["task"];
const on = (kit: TaskKit, task: Record<string, any>) => (command: string, input: Record<string, unknown> = {}) => kit.give(command, { task_id: task["id"], ...input });

test("a board job is followed to the employer's form before it is tailored, and the employer's description is used", async (t) => {
  const kit = await board(t);
  const route = await next(kit);
  assert.deepEqual([route.kind, route.site, route.postingUrl], ["route", "linkedin", "https://www.linkedin.com/jobs/view/100/"]);
  const run = on(kit, route);
  await assert.rejects(run("report_task", { outcome: "done" }), /record_route/);
  kit.browser.show("https://freshco.example/careers/ai", EMPLOYER);
  assert.equal((await run("record_route", { outcome: "page" }))["status"], "page");
  await assert.rejects(run("record_route", { outcome: "found" }), /no application form yet/);
  kit.browser.show(ATS);
  const found = await run("record_route", { outcome: "found" });
  assert.deepEqual([found["status"], found["system"], found["url"]], ["found", "greenhouse", ATS]);
  await run("report_task", { outcome: "done" });
  const tailor = await next(kit);
  assert.equal(tailor.kind, "tailor");
  assert.match(tailor.description, /care about shipping/);
  assert.equal((await kit.give("get_job", { job_id: route.jobId }))["progress"].state, "checked_open");
});

test("a job with no way to apply is dropped with the cause, and the next best takes its place", async (t) => {
  const kit = await board(t, ["Fresh GmbH", "Second GmbH"]);
  const route = await next(kit);
  const run = on(kit, route);
  await assert.rejects(run("record_route", { outcome: "none" }), /detail/);
  assert.equal((await run("record_route", { outcome: "none", detail: "only an e-mail address" }))["status"], "skipped");
  const dropped = (await kit.give("get_job", { job_id: route.jobId }))["progress"];
  assert.deepEqual([dropped.state, dropped.cause], ["skipped", "no_way_to_apply"]);
  await assert.rejects(run("renew_task"), /cancelled/);
  const stop = kit.orchestrate();
  let second: Record<string, any> | null = null;
  for (const end = Date.now() + 20_000; !second && Date.now() < end; ) second = (await kit.give("next_task"))["task"];
  await stop();
  assert.equal(second?.["kind"], "route");
  assert.notEqual(second?.["jobId"], route.jobId);
});

test("a login wall on the board goes to the user and stops the board", async (t) => {
  const kit = await board(t);
  const route = await next(kit);
  kit.browser.show("https://www.linkedin.com/login", '<input type="password">');
  assert.equal((await on(kit, route)("record_route", { outcome: "found" }))["status"], "needs_you");
  assert.match((await kit.give("get_job", { job_id: route.jobId }))["progress"].why, /login/);
  assert.deepEqual((await kit.give("next_task"))["waiting"], [], "a job that needs the user waits for the user, not for the board");
  const sources = (await kit.give("list_sources"))["sources"];
  assert.equal(sources.find((s: any) => s.key === "linkedin").state, "paused");
});

test("a board job that leads to the page another job of the run applies on is dropped as a repeat", async (t) => {
  const kit = await board(t, ["Fresh GmbH"], 15, [{ system: "greenhouse", board: "scored" }]);
  const taken = (await kit.give("list_postings", { outcome: "selected" }))["postings"].find((p: any) => p.source === "greenhouse");
  // Other workers hold the tasks handed out before the route task.
  let worker = "agent:a";
  let route: Record<string, any> = {};
  for (let i = 0; i < 20 && route["kind"] !== "route"; i++) {
    worker = `agent:w${i}`;
    route = (await kit.give("next_task", {}, worker as `agent:${string}`))["task"] ?? {};
  }
  assert.equal(route["kind"], "route");
  kit.browser.show(taken.url);
  const answer = await kit.give("record_route", { task_id: route["id"], outcome: "found" }, worker as `agent:${string}`);
  assert.equal(answer["status"], "skipped");
  assert.match(answer["detail"], new RegExp(`${taken.jobId}; one application per posting`));
});

/** Follows the next job to Easy Apply, tailors it and waits until it is staged. */
async function toEasyApply(kit: Awaited<ReturnType<typeof board>>): Promise<string> {
  const route = await next(kit);
  kit.browser.show(route.postingUrl, easyApplyPage);
  assert.equal((await on(kit, route)("record_route", { outcome: "found" }))["system"], "linkedin-easy-apply");
  await on(kit, route)("report_task", { outcome: "done" });
  const jobId = await tailorNext(kit.give);
  await kit.settle(jobId, "staged");
  return jobId;
}

test("Easy Apply is submitted only with the job's own CV on the review step, and counts against the cap", async (t) => {
  const kit = await board(t);
  const jobId = await toEasyApply(kit);
  const apply = await next(kit);
  assert.deepEqual([apply.kind, apply.system], ["apply", "linkedin-easy-apply"]);
  const run = on(kit, apply);
  assert.deepEqual(await run("open_board_page", { url: apply.applyUrl }), { site: "linkedin" }, "the applying agent opens the posting under the board's cap");
  const hold = kit.easyApplyHold();
  assert.deepEqual([hold?.postingUrl, hold?.submitCleared], [apply.applyUrl, false]);
  kit.browser.show(`${apply.applyUrl}apply/`, "<p>Review your application</p>");
  await assert.rejects(run("ready_to_submit"), /does not show the job's tailored CV/);
  const cv = apply.documents.documents.find((d: any) => d.id === "cv").name;
  kit.browser.show(`${apply.applyUrl}apply/`, `<p>${cv}</p>`);
  assert.equal((await run("ready_to_submit"))["submit"], true);
  assert.equal(kit.easyApplyHold()?.submitCleared, true);
  kit.browser.show(`${apply.applyUrl}post-apply/`);
  await run("record_submission");
  await run("report_task", { outcome: "done" });
  assert.equal((await kit.give("get_job", { job_id: jobId }))["progress"].state, "applied");
  assert.equal(kit.easyApplyHold(), null);
});

test("a job whose board is at its cap waits", async (t) => {
  const kit = await board(t);
  setSetting(kit.data, "pipeline.caps.linkedin.applications", 0);
  const jobId = await toEasyApply(kit);
  const idle = await kit.give("next_task");
  assert.equal(idle["task"], null);
  const why = "linkedin takes no applications: its cap is 0";
  assert.deepEqual(idle["waiting"], [{ jobId, why }]);
  const staged = (await kit.give("get_board"))["stages"].find((s: any) => s.stage === "staged");
  assert.equal(staged.jobs[0].why, why);
  assert.equal((await kit.give("get_job", { job_id: jobId }))["progress"].state, "staged");
  setSetting(kit.data, "pipeline.caps.linkedin.applications", 5);
  assert.equal((await next(kit)).kind, "apply");
});

test("a job of a stopped board says until when it waits", async (t) => {
  const kit = await board(t, ["Fresh GmbH", "Second GmbH"], 2);
  const first = await next(kit);
  kit.browser.show("https://www.linkedin.com/login", '<input type="password">');
  await on(kit, first)("record_route", { outcome: "found" });
  const [held, ...more] = (await kit.give("next_task"))["waiting"];
  assert.deepEqual([held.jobId === first.jobId, more], [false, []]);
  assert.match(held.why, /^linkedin is stopped until \d{4}-\d\d-\d\dT[\d:.]+Z \(login/);
});

test("a board's own form is applied to with the board-form runbook", async (t) => {
  const browser = fakeBrowser();
  const url = "https://www.xing.com/jobs/ai-engineer-1";
  const kit = await tailoringCore(t, { batch: 1, browser, env: { AUTOPILOT_CV_SCRIPT: FAKE_CV }, portal: { site: "xing", postings: [{ ...linkedin("1", "Fresh GmbH"), url }] } });
  await readyToStage(kit.data);
  setSetting(kit.data, "pipeline.approval.new_system", false);
  const route = await next(kit);
  browser.show(`${url}/apply`, '<form><input type="file"></form>');
  assert.equal((await on(kit, route)("record_route", { outcome: "found" }))["system"], "board-form");
  await on(kit, route)("report_task", { outcome: "done" });
  await kit.settle(await tailorNext(kit.give), "staged");
  const apply = await next(kit);
  assert.deepEqual([apply.system, apply.applyUrl], ["board-form", `${url}/apply`]);
  browser.show(apply.applyUrl);
  assert.equal((await on(kit, apply)("ready_to_submit"))["submit"], true);
  browser.show(confirmationOf(apply.applyUrl).replace("/confirmation", `/jobs/ai-engineer-1/apply/confirmation`));
  await on(kit, apply)("record_submission");
});
