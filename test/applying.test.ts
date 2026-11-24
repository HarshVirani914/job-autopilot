// Issue #21: the applying tracer bullet. The browser agent gets the next released job
// with its staged documents, resolved personal fields and the Greenhouse runbook, after
// an open check; it records each page, resolves screening questions, is cleared to click
// Submit once, and records the proof or flags the job for the user. The test plays the
// browser agent: it calls the pipeline tools and posts the mock application site's
// Greenhouse form itself.

import assert from "node:assert/strict";
import { existsSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { after, afterEach, before, describe, test, type TestContext } from "node:test";

import { parse } from "yaml";

import { startMockSite, type MockSite } from "../src/mock-site/server.ts";
import { applyingRun, PNG, refused, submitForm, type Handed } from "./applying-kit.ts";
import { DiscoveryKit, idIn } from "./discovery-kit.ts";

// The mock site's MockCo board: 1001 open, 1002 closed (redirect to ?error=true),
// 1003 open with a CAPTCHA; 1004 is in the board's listing but the site answers 404.
const OPEN = "1001";

const kit = new DiscoveryKit();
let site: MockSite;
before(async () => {
  await kit.before();
  site = await startMockSite();
});
after(async () => {
  await site.close();
  await kit.after();
});
afterEach(async () => {
  site.reset();
  await kit.afterEach();
});

interface Application {
  jobId: string;
  agent: string;
  attempts: number;
  steps: { url: string }[];
  submitClickedAt: string | null;
  submission: { url: string; by: string; screenshot: string; page: string } | null;
  flag: { kind: string; detail: string; url: string | null; steps: number; formValues: number; screenshot: string | null; questions: string[] } | null;
  tracker: { status: string; wrote: string } | null;
  documentWarnings: string[];
}

/**
 * Starts a run, drafts every MockCo job through the cv commands, gates them (all are
 * released) and moves to phase applying.
 */
function applying(t: TestContext, opts: { dryRun?: boolean } = {}): ReturnType<typeof applyingRun> {
  return applyingRun(t, kit, {
    env: { AUTOPILOT_GREENHOUSE_BOARDS: `${site.url}/greenhouse` },
    discover: () => kit.discover("mockco"),
    jobs: 4,
    ...opts,
  });
}

const MOCK_QUESTIONS = [
  { question: "Are you legally authorized to work in Germany?", required: true },
  { question: "What is your notice period or earliest start date?", required: true },
  { question: "What are your salary expectations (EUR per year)?", required: false },
  { question: "How did you hear about this job?", required: false },
  { question: "Gender (voluntary)", required: false },
];

const jobOf = (sourceId: string): string => idIn("greenhouse", sourceId);

async function next(agent = "browser"): Promise<Handed> {
  return (await kit.ok("next_application", { agent })) as unknown as Handed;
}

/**
 * Asks for jobs until the one for `sourceId` is handed out; every other open job handed
 * out on the way is flagged so the queue moves on. Returns the hand-out and what was
 * set aside on the way.
 */
async function applyingTo(sourceId: string, agent = "browser"): Promise<{ handed: Handed; setAside: Handed["setAside"] }> {
  const setAside: Handed["setAside"] = [];
  for (;;) {
    const handed = await next(agent);
    setAside.push(...handed.setAside);
    assert.ok(handed.job, `job ${sourceId} was handed out before the queue ran dry`);
    if (handed.job.id === jobOf(sourceId)) return { handed, setAside };
    await kit.ok("flag_job", { agent, job_id: handed.job.id, kind: "error", detail: "not this test's job" });
  }
}

async function application(jobId: string): Promise<Application> {
  const app = (await kit.ok("get_application", { job_id: jobId }))["application"] as Application | null;
  assert.ok(app, `job ${jobId} has an application`);
  return app;
}

async function stateOf(jobId: string): Promise<{ state: string; reason: string | null }> {
  const job = (await kit.jobs()).get(jobId);
  assert.ok(job, `job ${jobId} is in the run`);
  return { state: job.state, reason: job.reason };
}

function trackerRows(resumes: string): { company: string; status: string; channel: string; notes: string }[] {
  const file = join(resumes, "applications", "tracker.yml");
  return existsSync(file) ? ((parse(readFileSync(file, "utf8")) ?? []) as { company: string; status: string; channel: string; notes: string }[]) : [];
}


describe("next_application", () => {
  test("hands out open jobs only: closed postings are skipped by status and by the ?error=true redirect", async (t) => {
    await applying(t);
    const handedOut: string[] = [];
    const setAside: Handed["setAside"] = [];
    for (;;) {
      const handed = await next();
      setAside.push(...handed.setAside);
      if (!handed.job) break;
      handedOut.push(handed.job.id);
      assert.equal(handed.job.openCheck?.status, "open");
      await kit.ok("flag_job", { agent: "browser", job_id: handed.job.id, kind: "error", detail: "moving on" });
    }
    assert.deepEqual(handedOut.sort(), [jobOf("1001"), jobOf("1003")].sort());

    const closedByRedirect = setAside.find((s) => s.id === jobOf("1002"));
    assert.equal(closedByRedirect?.state, "skipped");
    assert.match(closedByRedirect?.reason ?? "", /posting closed: .*\?error=true/);
    const closedByStatus = setAside.find((s) => s.id === jobOf("1004"));
    assert.equal(closedByStatus?.state, "skipped");
    assert.match(closedByStatus?.reason ?? "", /posting closed: .*HTTP 404/);
    assert.equal((await stateOf(jobOf("1002"))).state, "skipped");
    assert.equal((await application(jobOf("1002"))).submitClickedAt, null);
  });

  test("a form that wants a cover letter after all: the agent builds it from the library and gets it staged", async (t) => {
    await applyingRun(t, kit, {
      env: { AUTOPILOT_GREENHOUSE_BOARDS: `${site.url}/greenhouse` },
      discover: () => kit.discover("mockco"),
      jobs: 4,
      coverLetter: false,
    });
    const { handed } = await applyingTo(OPEN);
    assert.ok(handed.job && handed.staging);
    assert.ok(!handed.staging.documents.some((d) => d.id === "cover-letter"), "tailoring built no letter");

    const built = await kit.ok("add_cover_letter", { agent: "browser", job_id: handed.job.id });
    assert.equal(built["ok"], true, JSON.stringify(built));
    const staging = built["staging"] as NonNullable<Handed["staging"]>;
    const letter = staging.documents.find((d) => d.id === "cover-letter");
    assert.ok(letter && existsSync(letter.path), "the new letter is staged");
    assert.ok(staging.letter, "and its text, for a form with a text field");
    assert.equal((await stateOf(handed.job.id)).state, "applying", "the agent keeps the job");

    refused(await kit.h.call("add_cover_letter", { agent: "browser", job_id: handed.job.id }), /already has a cover letter/);
    refused(await kit.h.call("add_cover_letter", { agent: "other", job_id: handed.job.id }), /held by agent/);
  });

  test("the job comes with its staged documents, resolved personal fields and the Greenhouse runbook", async (t) => {
    await applying(t);
    const { handed } = await applyingTo(OPEN);
    assert.ok(handed.job && handed.runbook && handed.staging);
    assert.equal(handed.resumed, false);
    assert.equal(handed.job.system, "greenhouse");
    assert.equal(handed.job.applyUrl, `${site.url}/greenhouse/mockco/jobs/${OPEN}`);
    assert.equal(handed.job.roleType, "werkstudent");
    assert.equal(handed.job.submitClickedAt, null);
    assert.equal((await stateOf(handed.job.id)).state, "applying");

    assert.equal(handed.runbook.system, "greenhouse");
    assert.equal(handed.runbook.stepCap, 6);
    assert.deepEqual(handed.runbook.success.pageStates, [{ attribute: "data-application-state", value: "submitted" }]);
    assert.deepEqual(handed.runbook.uploadOrder, ["resume", "cover_letter"]);
    assert.ok(handed.runbook.submitButton.some((rule) => /hidden/i.test(rule)));
    assert.ok(handed.runbook.captcha.length > 0);

    const staged = handed.staging.documents.map((d) => d.id);
    assert.ok(staged.includes("cv") && staged.includes("cover-letter"), `staged: ${staged.join(", ")}`);
    for (const d of handed.staging.documents) assert.ok(existsSync(d.path), `${d.name} is staged`);
    assert.ok(existsSync(handed.staging.anlagen.path));

    const city = handed.personal.find((p) => p.field === "city");
    assert.equal(city?.status, "answered");
    assert.ok(city?.value);
    assert.equal(handed.personal.find((p) => p.field === "date_of_birth")?.status, "withheld");
  });

  test("a missing curated document is left out with a warning on the job and in the tracker note; the job still applies", async (t) => {
    const run = await applying(t);
    const documents = join(run.staging, "..", "documents");
    rmSync(join(documents, "transcript_en.pdf"));
    rmSync(join(documents, "deans-list.pdf"));
    const { handed } = await applyingTo(OPEN);
    assert.ok(handed.job && handed.staging);
    assert.equal((await stateOf(handed.job.id)).state, "applying");

    const ids = handed.staging.documents.map((d) => d.id);
    assert.ok(ids.includes("cv") && ids.includes("cover-letter") && !ids.includes("transcript") && !ids.includes("deans-list"), ids.join(", "));
    assert.equal(handed.staging.warnings?.length, 2);
    const warnings = (await application(handed.job.id)).documentWarnings;
    assert.match(warnings.join("\n"), /transcript.*transcript_en\.pdf.*not found/);
    assert.match(warnings.join("\n"), /deans-list.*deans-list\.pdf.*not found/);

    // The portal asks for the skipped document: the job is flagged needs-you, and the note says what was left out.
    await kit.ok("flag_job", { agent: "browser", job_id: handed.job.id, kind: "unknown-page", detail: "the form has an upload slot for the transcript" });
    assert.equal((await stateOf(handed.job.id)).state, "needs-you");
    const row = trackerRows(run.resumes).find((r) => r.notes.includes("transcript.pdf") || r.notes.includes("transcript_en.pdf"));
    assert.ok(row, "the tracker note names the skipped document");
  });

  test("a missing CV still fails the job at staging", async (t) => {
    const run = await applying(t);
    for (const dir of readdirSync(join(run.resumes, "applications"), { withFileTypes: true })) {
      if (dir.isDirectory()) rmSync(join(run.resumes, "applications", dir.name, "cv.pdf"), { force: true });
    }
    const handed = await next();
    assert.equal(handed.job, null);
    const failed = handed.setAside.filter((s) => s.state === "failed");
    assert.ok(failed.length > 0, "jobs without a CV are failed");
    assert.match(failed[0]?.reason ?? "", /staging failed: Document cv: cv\.pdf is not found/);
  });

  test("applications run one at a time: another agent waits while one applies", async (t) => {
    await applying(t);
    const first = await next("browser");
    assert.ok(first.job);
    const other = await next("browser-2");
    assert.equal(other.job, null);
    assert.equal(other.wait?.reason, "busy");
    refused(await kit.h.call("record_step", { agent: "browser-2", job_id: first.job.id, url: first.job.applyUrl }), /held by agent browser/);
  });
});

describe("submitting", () => {
  test("a submission saves the screenshot and confirmation page as proof and marks the tracker Submitted", async (t) => {
    const { resumes, browser } = await applying(t);
    const { handed } = await applyingTo(OPEN);
    assert.ok(handed.job);
    const jobId = handed.job.id;
    await kit.ok("record_step", { agent: "browser", job_id: jobId, url: handed.job.applyUrl, note: "application form" });
    const resolved = await kit.ok("resolve_questions", { agent: "browser", job_id: jobId, questions: MOCK_QUESTIONS });
    assert.deepEqual(resolved["write"], []);
    const answers = resolved["answers"] as { question: string; answer: string | null; source: string | null }[];
    assert.equal(answers.find((a) => a.question === "Gender (voluntary)")?.source, "rule");

    const clearance = await kit.ok("ready_to_submit", { agent: "browser", job_id: jobId });
    assert.equal(clearance["submit"], true);
    const final = await submitForm(handed);
    // The agent opens the page it landed on and sends only the job id.
    await browser.show(final.url, final.page);
    const res = await kit.ok("record_submission", { agent: "browser", job_id: jobId });
    assert.deepEqual(browser.fake.screenshots, [true], "one full-page screenshot was taken by the pipeline");

    assert.equal(res["state"], "submitted");
    assert.equal(res["by"], "url");
    assert.deepEqual(res["tracker"], { status: "written", error: null });
    const proof = res["proof"] as { screenshot: string; page: string };
    assert.deepEqual(readFileSync(proof.screenshot), Buffer.from(PNG, "base64"));
    assert.equal(readFileSync(proof.page, "utf8"), final.page);
    assert.equal((await stateOf(jobId)).state, "submitted");
    assert.equal(site.recorder.submissions.length, 1);

    const row = trackerRows(resumes).find((r) => r.company === "MockCo");
    assert.equal(row?.status, "Submitted");
    assert.equal(row?.channel, "autopilot");
    assert.match(row?.notes ?? "", /Submitted by autopilot/);
  });

  test("success is decided by URL or page state, never by wording", async (t) => {
    const { browser } = await applying(t);
    const { handed } = await applyingTo(OPEN);
    assert.ok(handed.job);
    const jobId = handed.job.id;
    await kit.ok("resolve_questions", { agent: "browser", job_id: jobId, questions: MOCK_QUESTIONS });
    await kit.ok("ready_to_submit", { agent: "browser", job_id: jobId });

    // The hidden duplicate button's page: thank-you wording, but not the confirmation.
    const legacy = `${handed.job.applyUrl}/legacy-submit`;
    const decoy = await (await fetch(legacy, { method: "POST", body: new FormData() })).text();
    assert.match(decoy, /Thank you for applying/);
    await browser.show(legacy, decoy);
    refused(
      await kit.h.call("record_submission", { agent: "browser", job_id: jobId }),
      /not greenhouse's confirmation.*not proof/,
    );
    assert.equal((await stateOf(jobId)).state, "applying");

    // A page carrying the runbook's page-state attribute is a submission whatever its URL and wording.
    const statePage = `<html><body><main data-application-state="submitted"><h1>Danke</h1></main></body></html>`;
    await browser.show(`${handed.job.applyUrl}?step=done`, statePage);
    const res = await kit.ok("record_submission", { agent: "browser", job_id: jobId });
    assert.equal(res["by"], "page-state");
    assert.equal((await stateOf(jobId)).state, "submitted");
  });

  test("the agent sends no proof: record_submission takes only the job id", async (t) => {
    await applying(t);
    const tools = await kit.h.listToolSchemas();
    assert.deepEqual(tools.find((x) => x.name === "record_submission")?.args.sort(), ["agent", "job_id"]);
  });

  test("a page on another host is refused and nothing is taken or saved", async (t) => {
    const { browser } = await applying(t);
    const { handed } = await applyingTo(OPEN);
    assert.ok(handed.job);
    const jobId = handed.job.id;
    await kit.ok("resolve_questions", { agent: "browser", job_id: jobId, questions: MOCK_QUESTIONS });
    await kit.ok("ready_to_submit", { agent: "browser", job_id: jobId });
    const final = await submitForm(handed);

    // The confirmation's own URL and HTML, but on a host that is not the job's.
    const elsewhere = new URL(final.url);
    elsewhere.host = "evil.example";
    await browser.show(elsewhere.toString(), final.page);
    refused(await kit.h.call("record_submission", { agent: "browser", job_id: jobId }), /evil\.example.*not on job .*site/);
    assert.deepEqual(browser.fake.screenshots, [], "no screenshot of the wrong page");
    assert.equal((await stateOf(jobId)).state, "applying");
    assert.equal((await application(jobId)).submission, null);

    // Back on the job's site the same call records it.
    await browser.show(final.url, final.page);
    assert.equal((await kit.ok("record_submission", { agent: "browser", job_id: jobId }))["state"], "submitted");
  });

  test("the stored HTML never contains a vault password", async (t) => {
    const { browser } = await applying(t);
    const { handed } = await applyingTo(OPEN);
    assert.ok(handed.job);
    const jobId = handed.job.id;
    await kit.ok("resolve_questions", { agent: "browser", job_id: jobId, questions: MOCK_QUESTIONS });
    await kit.ok("ready_to_submit", { agent: "browser", job_id: jobId });
    const final = await submitForm(handed);

    // The vault gets a password for the site, typed into the agent's page.
    await browser.show(handed.job.applyUrl, "<html></html>");
    browser.fake.focus("password", "Password");
    await kit.ok("fill_password", { agent: "browser", job_id: jobId });
    const password = browser.fake.fields[0]?.value ?? "";
    assert.equal(password.length, 16);

    // The confirmation page echoes it, in text and in an attribute.
    await browser.show(final.url, `${final.page}<p>Your password: ${password}</p><input value="${password}">`);
    const res = await kit.ok("record_submission", { agent: "browser", job_id: jobId });
    const saved = readFileSync((res["proof"] as { page: string }).page, "utf8");
    assert.ok(!saved.includes(password), "the password is not in the stored HTML");
    assert.match(saved, /Your password: <secret>/);
    assert.ok(saved.startsWith(final.page), "the rest of the page is kept as it was");
  });

  test("a dry run never reaches submit and records no submission", async (t) => {
    const { resumes, browser } = await applying(t, { dryRun: true });
    const { handed } = await applyingTo(OPEN);
    assert.ok(handed.job);
    const jobId = handed.job.id;
    await kit.ok("resolve_questions", { agent: "browser", job_id: jobId, questions: MOCK_QUESTIONS });

    const clearance = await kit.ok("ready_to_submit", { agent: "browser", job_id: jobId });
    assert.deepEqual(clearance, { submit: false, dryRun: true, state: "skipped", submitClickedAt: null });
    assert.deepEqual(await stateOf(jobId), { state: "skipped", reason: "dry run: stopped before Submit" });
    await browser.show(`${handed.job.applyUrl}/confirmation`, "<p/>");
    refused(await kit.h.call("record_submission", { agent: "browser", job_id: jobId }), /dry run/);
    assert.deepEqual(browser.fake.screenshots, []);
    assert.equal((await application(jobId)).submission, null);
    assert.equal((await application(jobId)).submitClickedAt, null);
    assert.equal(site.recorder.submissions.length, 0);
    // The flags on the way to the job leave the tracker alone in a dry run, too.
    assert.deepEqual(trackerRows(resumes).filter((r) => r.company === "MockCo"), []);
  });

  test("a crash after the Submit click never leads to a second submission", async (t) => {
    const { browser } = await applying(t);
    const { handed } = await applyingTo(OPEN);
    assert.ok(handed.job);
    const jobId = handed.job.id;
    await kit.ok("resolve_questions", { agent: "browser", job_id: jobId, questions: MOCK_QUESTIONS });
    await kit.ok("ready_to_submit", { agent: "browser", job_id: jobId });
    const final = await submitForm(handed);

    // The server dies before the submission is recorded.
    await kit.h.crash();
    await kit.h.start();

    const again = await next();
    assert.equal(again.resumed, true);
    assert.equal(again.job?.id, jobId);
    assert.ok(again.job?.submitClickedAt, "the resumed job says Submit was clicked");
    refused(await kit.h.call("ready_to_submit", { agent: "browser", job_id: jobId }), /already clicked.*never click it again/);
    assert.equal((await next("browser-2")).wait?.reason, "busy");

    // The restarted proxy learns the agent's session from its next browser call.
    await browser.show(final.url, final.page);
    await kit.ok("record_submission", { agent: "browser", job_id: jobId });
    assert.equal((await stateOf(jobId)).state, "submitted");
    assert.equal(site.recorder.submissions.length, 1);
    // Submitted jobs are never handed out again.
    const after = await next();
    assert.notEqual(after.job?.id, jobId);
  });

  test("a crash before the Submit click resumes the same job, still clear to submit once", async (t) => {
    await applying(t);
    const { handed } = await applyingTo(OPEN);
    assert.ok(handed.job);
    await kit.ok("record_step", { agent: "browser", job_id: handed.job.id, url: handed.job.applyUrl });
    await kit.h.crash();
    await kit.h.start();

    const again = await next();
    assert.equal(again.resumed, true);
    assert.equal(again.job?.id, handed.job.id);
    assert.equal(again.job?.submitClickedAt, null);
    assert.equal((await application(handed.job.id)).steps.length, 1);
    assert.equal((await kit.ok("ready_to_submit", { agent: "browser", job_id: handed.job.id }))["submit"], true);
    refused(await kit.h.call("ready_to_submit", { agent: "browser", job_id: handed.job.id }), /already clicked/);
  });
});

describe("flagging", () => {
  test("exceeding the runbook's step cap flags the job instead of continuing", async (t) => {
    const { resumes } = await applying(t);
    const { handed } = await applyingTo(OPEN);
    assert.ok(handed.job && handed.runbook);
    const jobId = handed.job.id;
    for (let page = 1; page <= handed.runbook.stepCap; page++) {
      const step = await kit.ok("record_step", { agent: "browser", job_id: jobId, url: `${handed.job.applyUrl}#${page}` });
      assert.equal(step["stop"], false);
    }
    const over = await kit.ok("record_step", { agent: "browser", job_id: jobId, url: `${handed.job.applyUrl}#again` });
    assert.equal(over["stop"], true);
    assert.equal(over["state"], "needs-you");

    const { state, reason } = await stateOf(jobId);
    assert.equal(state, "needs-you");
    assert.match(reason ?? "", /^step-cap: step cap 6 exceeded/);
    const app = await application(jobId);
    assert.equal(app.flag?.kind, "step-cap");
    assert.equal(app.flag?.steps, 7);
    refused(await kit.h.call("ready_to_submit", { agent: "browser", job_id: jobId }), /needs-you, no longer applying/);
    assert.equal(trackerRows(resumes).find((r) => r.company === "MockCo")?.status, "NeedsYou");
  });

  test("a question the bank has no wording for is left to the agent to write, and flagged only when the agent flags it", async (t) => {
    const { resumes } = await applying(t);
    const { handed } = await applyingTo(OPEN);
    assert.ok(handed.job);
    const jobId = handed.job.id;
    const unknown = "Do you have a valid driving licence?";
    const res = await kit.ok("resolve_questions", {
      agent: "browser",
      job_id: jobId,
      questions: [...MOCK_QUESTIONS, { question: unknown, required: true }],
    });
    assert.deepEqual(res["write"], [unknown]);
    const answers = res["answers"] as { question: string; status: string }[];
    assert.deepEqual(answers.filter((a) => a.status === "unknown").map((a) => a.question), [unknown]);
    const bank = res["bank"] as { id: string; answer: string }[];
    assert.ok(bank.length > 0 && bank.every((e) => e.id && e.answer), "The user's approved answers come along to reuse");
    assert.equal((await stateOf(jobId)).state, "applying", "an unknown question no longer flags the job by itself");

    // Nothing the agent was given answers it, so the agent flags the job with the question.
    await kit.ok("flag_job", { agent: "browser", job_id: jobId, kind: "unknown-question", detail: "no fact for a driving licence", url: handed.job.applyUrl, questions: [unknown] });
    const { state, reason } = await stateOf(jobId);
    assert.equal(state, "needs-you");
    assert.match(reason ?? "", /^unknown-question: .*driving licence/);
    const app = await application(jobId);
    assert.deepEqual(app.flag?.questions, [unknown]);
    assert.equal(app.flag?.url, handed.job.applyUrl);
    const row = trackerRows(resumes).find((r) => r.company === "MockCo");
    assert.equal(row?.status, "NeedsYou");
    assert.match(row?.notes ?? "", /driving licence/);
  });

  test("applying cannot be completed while a job is still applying or a released job waits", async (t) => {
    await applying(t);
    const { handed } = await applyingTo(OPEN);
    assert.ok(handed.job);
    refused(await kit.h.call("complete_phase", { phase: "applying" }), new RegExp(`${handed.job.id} are still applying: finish each .* or flag_job it`));
    await kit.ok("flag_job", { agent: "browser", job_id: handed.job.id, kind: "error", detail: "stuck on the uploader" });
    const waiting = [...(await kit.jobs()).values()].filter((j) => j.state === "released");
    if (waiting.length > 0) {
      refused(await kit.h.call("complete_phase", { phase: "applying" }), /released job\(s\) are still waiting to be applied to/);
      for (;;) {
        const h = await next();
        if (!h.job) break;
        await kit.ok("flag_job", { agent: "browser", job_id: h.job.id, kind: "error", detail: "not this test's job" });
      }
    }
    await kit.ok("complete_phase", { phase: "applying" });
  });

  test("a flag saves the page, the screenshot and the form progress", async (t) => {
    await applying(t);
    const { handed } = await applyingTo("1003");
    assert.ok(handed.job);
    const jobId = handed.job.id;
    await kit.ok("record_step", { agent: "browser", job_id: jobId, url: handed.job.applyUrl });
    await kit.ok("record_form_value", {
      job_id: jobId,
      field: "Are you legally authorized to work in Germany?",
      value: "Yes",
      required: true,
      source: "answers",
    });
    const res = await kit.ok("flag_job", {
      agent: "browser",
      job_id: jobId,
      kind: "captcha",
      detail: "reCAPTCHA above the Submit button",
      url: handed.job.applyUrl,
      screenshot: PNG,
    });
    const app = res["application"] as Application;
    assert.equal(app.flag?.kind, "captcha");
    assert.equal(app.flag?.url, handed.job.applyUrl);
    assert.equal(app.flag?.steps, 1);
    assert.equal(app.flag?.formValues, 1);
    assert.ok(app.flag?.screenshot && existsSync(app.flag.screenshot));
    assert.deepEqual((await stateOf(jobId)).state, "needs-you");
    refused(await kit.h.call("flag_job", { agent: "browser", job_id: jobId, kind: "error", detail: "again" }), /no longer applying/);
    refused(
      await kit.h.call("flag_job", { agent: "browser", job_id: jobId, kind: "error", detail: "x", screenshot: "bm90IGEgcG5n" }),
      /no longer applying|not a base64 PNG/,
    );
  });

  test("the applying tools work only in phase applying", async (t) => {
    await kit.startServer({});
    void t;
    await kit.ok("start_run");
    refused(await kit.h.call("next_application", { agent: "browser" }), /works in phase applying/);
  });
});
