// Issue #21: the applying tracer bullet. The browser agent gets the next released job
// with its staged documents, resolved personal fields and the Greenhouse runbook, after
// an open check; it records each page, resolves screening questions, is cleared to click
// Submit once, and records the proof or flags the job for Harsh. The test plays the
// browser agent: it calls the pipeline tools and posts the mock application site's
// Greenhouse form itself.

import assert from "node:assert/strict";
import { cpSync, existsSync, mkdtempSync, openAsBlob, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, afterEach, before, describe, test, type TestContext } from "node:test";

import { parse, stringify } from "yaml";

import { startMockSite, type MockSite } from "../src/mock-site/server.ts";
import { DiscoveryKit, idIn } from "./discovery-kit.ts";
import type { ToolResult } from "./harness.ts";

const RESUMES = new URL("./fixtures/resumes/", import.meta.url).pathname;
const DOCUMENTS = new URL("./fixtures/documents/", import.meta.url).pathname;
const DOCUMENTS_CONFIG = new URL("./fixtures/documents.yml", import.meta.url).pathname;
const ANSWERS = new URL("./fixtures/answers.yml", import.meta.url).pathname;
const NODE_MODULES = new URL("../node_modules", import.meta.url).pathname;

// A 1×1 PNG, standing in for the browser's screenshots.
const PNG = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==";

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

interface Handed {
  job: {
    id: string;
    system: string;
    applyUrl: string;
    folder: string | null;
    roleType: string | null;
    attempts: number;
    submitClickedAt: string | null;
    openCheck: { status: string; detail: string } | null;
  } | null;
  resumed: boolean;
  runbook: {
    system: string;
    stepCap: number;
    success: { urlPattern: string; pageState: { attribute: string; value: string } | null };
    uploadOrder: string[];
    submitButton: string[];
    captcha: string[];
  } | null;
  staging: { documents: { id: string; name: string; path: string }[]; anlagen: { path: string }; letter: { text: string } | null } | null;
  personal: { field: string; status: string; value: string | null }[];
  setAside: { id: string; state: string; reason: string }[];
  wait: { reason: string; detail: string } | null;
}

interface Application {
  jobId: string;
  agent: string;
  attempts: number;
  steps: { url: string }[];
  submitClickedAt: string | null;
  submission: { url: string; by: string; screenshot: string; page: string } | null;
  flag: { kind: string; detail: string; url: string | null; steps: number; formValues: number; screenshot: string | null; questions: string[] } | null;
  tracker: { status: string; wrote: string } | null;
}

interface Setup {
  resumes: string;
  proof: string;
}

const MOCK_QUESTIONS = [
  { question: "Are you legally authorized to work in Germany?", required: true },
  { question: "What is your notice period or earliest start date?", required: true },
  { question: "What are your salary expectations (EUR per year)?", required: false },
  { question: "How did you hear about this job?", required: false },
  { question: "Gender (voluntary)", required: false },
];

function tempDir(t: TestContext, prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

/** The test answer bank plus approved answers for the mock Greenhouse form's questions. */
function answersFor(t: TestContext, dir: string): string {
  const doc = parse(readFileSync(ANSWERS, "utf8")) as { answers: unknown[] };
  doc.answers.push(
    { id: "work-authorization", questions: ["Are you legally authorized to work in Germany?"], answer: "Yes" },
    { id: "earliest-start", questions: ["What is your notice period or earliest start date?"], answer: "Two weeks" },
    { id: "salary", questions: ["What are your salary expectations (EUR per year)?"], answer: "Negotiable" },
    { id: "how-heard", questions: ["How did you hear about this job?"], answer: "Company website" },
  );
  const path = join(dir, "answers.yml");
  writeFileSync(path, stringify(doc));
  void t;
  return path;
}

/**
 * Starts a run, drafts every MockCo job through the cv commands, gates them (all are
 * released) and moves to phase applying.
 */
async function applying(t: TestContext, opts: { dryRun?: boolean } = {}): Promise<Setup> {
  const resumes = tempDir(t, "autopilot-resumes-");
  cpSync(RESUMES, resumes, { recursive: true });
  symlinkSync(NODE_MODULES, join(resumes, "node_modules"));
  const root = tempDir(t, "autopilot-apply-");
  const documents = join(root, "documents");
  cpSync(DOCUMENTS, documents, { recursive: true });
  const proof = join(root, "proof");
  await kit.startServer({
    AUTOPILOT_RESUMES: resumes,
    AUTOPILOT_DOCUMENTS: documents,
    AUTOPILOT_DOCUMENTS_CONFIG: DOCUMENTS_CONFIG,
    AUTOPILOT_STAGING: join(root, "staging"),
    AUTOPILOT_ANSWERS: answersFor(t, root),
    AUTOPILOT_PROOF: proof,
    AUTOPILOT_GREENHOUSE_BOARDS: `${site.url}/greenhouse`,
  });
  await kit.ok("start_run", { dry_run: opts.dryRun ?? false });
  await kit.ok("complete_phase", { phase: "warm-up" });
  await kit.discover("mockco");
  await kit.ok("complete_phase", { phase: "discovery" });
  await kit.ok("select_jobs", { limit: 4 });
  await kit.ok("complete_phase", { phase: "selection" });
  for (let i = 0; i < 4; i++) await draft("drafter");
  const gated = (await kit.ok("gate_jobs"))["jobs"] as { state: string }[];
  assert.deepEqual(gated.map((g) => g.state), ["released", "released", "released", "released"]);
  await kit.ok("complete_phase", { phase: "tailoring" });
  return { resumes, proof };
}

async function draft(agent: string): Promise<void> {
  const handed = (await kit.ok("next_job", { agent }))["job"] as { id: string } | null;
  assert.ok(handed, "a job was handed out");
  const id = handed.id;
  await kit.ok("record_job_posting", {
    agent,
    job_id: id,
    front_matter: {
      city: "Nuremberg",
      work_mode: "hybrid",
      role_type: "werkstudent",
      hours_per_week: 20,
      start: "asap",
      duration_months: null,
      german_required: "B2",
      english_required: "C1",
      posting_language: "en",
      must_haves: ["Python experience"],
      nice_to_haves: [],
      responsibilities: ["Build ML pipelines"],
      screener: { who: "Tech lead", worries: ["Python on day one?"] },
      contact: null,
    },
  });
  await kit.ok("run_cv", { agent, job_id: id, command: "fit" });
  await kit.ok("record_fit", { agent, job_id: id, judgements: [], verdict: "apply", reason: "Python covered." });
  for (const command of ["select", "check-truth", "build", "ats-check"]) await kit.ok("run_cv", { agent, job_id: id, command });
  await kit.ok("finish_draft", { agent, job_id: id, outcome: "drafted" });
}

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

function refused(res: ToolResult, pattern: RegExp): void {
  assert.equal(res.isError, true, `expected a refusal, got ${res.text}`);
  assert.match(res.text, pattern);
}

function trackerRows(resumes: string): { company: string; status: string; channel: string; notes: string }[] {
  const file = join(resumes, "applications", "tracker.yml");
  return existsSync(file) ? ((parse(readFileSync(file, "utf8")) ?? []) as { company: string; status: string; channel: string; notes: string }[]) : [];
}

/** What the browser does on Submit: posts the Greenhouse form with the staged CV, and follows the redirect. */
async function submitForm(handed: Handed): Promise<{ url: string; page: string }> {
  assert.ok(handed.job && handed.staging);
  const cv = handed.staging.documents.find((d) => d.id === "cv");
  assert.ok(cv, "the CV is staged");
  const form = new FormData();
  for (const [name, value] of Object.entries({
    first_name: "Harsh",
    last_name: "Virani",
    email: "applicant@example.test",
    phone: "+49 000 000000",
    question_work_authorization: "Yes",
    question_notice_period: "Two weeks",
  })) {
    form.set(name, value);
  }
  form.set("resume", await openAsBlob(cv.path, { type: "application/pdf" }), cv.name);
  const posted = await fetch(handed.job.applyUrl, { method: "POST", body: form, redirect: "manual" });
  const location = posted.headers.get("location");
  assert.ok(location, `the form redirects after Submit (HTTP ${posted.status})`);
  const url = new URL(location, handed.job.applyUrl).toString();
  const page = await (await fetch(url)).text();
  return { url, page };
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
    assert.deepEqual(handed.runbook.success.pageState, { attribute: "data-application-state", value: "submitted" });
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
    const { resumes } = await applying(t);
    const { handed } = await applyingTo(OPEN);
    assert.ok(handed.job);
    const jobId = handed.job.id;
    await kit.ok("record_step", { agent: "browser", job_id: jobId, url: handed.job.applyUrl, note: "application form" });
    const resolved = await kit.ok("resolve_questions", { agent: "browser", job_id: jobId, questions: MOCK_QUESTIONS });
    assert.equal(resolved["flagged"], false);
    const answers = resolved["answers"] as { question: string; answer: string | null; source: string | null }[];
    assert.equal(answers.find((a) => a.question === "Gender (voluntary)")?.source, "rule");

    const clearance = await kit.ok("ready_to_submit", { agent: "browser", job_id: jobId });
    assert.equal(clearance["submit"], true);
    const final = await submitForm(handed);
    const res = await kit.ok("record_submission", { agent: "browser", job_id: jobId, ...final, screenshot: PNG });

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
    await applying(t);
    const { handed } = await applyingTo(OPEN);
    assert.ok(handed.job);
    const jobId = handed.job.id;
    await kit.ok("resolve_questions", { agent: "browser", job_id: jobId, questions: MOCK_QUESTIONS });
    await kit.ok("ready_to_submit", { agent: "browser", job_id: jobId });

    // The hidden duplicate button's page: thank-you wording, but not the confirmation.
    const legacy = `${handed.job.applyUrl}/legacy-submit`;
    const decoy = await (await fetch(legacy, { method: "POST", body: new FormData() })).text();
    assert.match(decoy, /Thank you for applying/);
    refused(
      await kit.h.call("record_submission", { agent: "browser", job_id: jobId, url: legacy, page: decoy, screenshot: PNG }),
      /not greenhouse's confirmation.*not proof/,
    );
    assert.equal((await stateOf(jobId)).state, "applying");

    // A page carrying the runbook's page-state attribute is a submission whatever its URL and wording.
    const statePage = `<html><body><main data-application-state="submitted"><h1>Danke</h1></main></body></html>`;
    const res = await kit.ok("record_submission", {
      agent: "browser",
      job_id: jobId,
      url: `${handed.job.applyUrl}?step=done`,
      page: statePage,
      screenshot: PNG,
    });
    assert.equal(res["by"], "page-state");
    assert.equal((await stateOf(jobId)).state, "submitted");
  });

  test("a dry run never reaches submit and records no submission", async (t) => {
    const { resumes } = await applying(t, { dryRun: true });
    const { handed } = await applyingTo(OPEN);
    assert.ok(handed.job);
    const jobId = handed.job.id;
    await kit.ok("resolve_questions", { agent: "browser", job_id: jobId, questions: MOCK_QUESTIONS });

    const clearance = await kit.ok("ready_to_submit", { agent: "browser", job_id: jobId });
    assert.deepEqual(clearance, { submit: false, dryRun: true, state: "skipped", submitClickedAt: null });
    assert.deepEqual(await stateOf(jobId), { state: "skipped", reason: "dry run: stopped before Submit" });
    refused(
      await kit.h.call("record_submission", { agent: "browser", job_id: jobId, url: `${handed.job.applyUrl}/confirmation`, page: "<p/>", screenshot: PNG }),
      /dry run/,
    );
    assert.equal((await application(jobId)).submission, null);
    assert.equal((await application(jobId)).submitClickedAt, null);
    assert.equal(site.recorder.submissions.length, 0);
    // The flags on the way to the job leave the tracker alone in a dry run, too.
    assert.deepEqual(trackerRows(resumes).filter((r) => r.company === "MockCo"), []);
  });

  test("a crash after the Submit click never leads to a second submission", async (t) => {
    await applying(t);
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

    await kit.ok("record_submission", { agent: "browser", job_id: jobId, ...final, screenshot: PNG });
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

  test("an unknown screening question flags the job with the question", async (t) => {
    const { resumes } = await applying(t);
    const { handed } = await applyingTo(OPEN);
    assert.ok(handed.job);
    const jobId = handed.job.id;
    const unknown = "Do you have a valid driving licence?";
    const res = await kit.ok("resolve_questions", {
      agent: "browser",
      job_id: jobId,
      questions: [...MOCK_QUESTIONS, { question: unknown, required: true }],
      url: handed.job.applyUrl,
    });
    assert.equal(res["flagged"], true);
    const answers = res["answers"] as { question: string; status: string }[];
    assert.deepEqual(answers.filter((a) => a.status === "unknown").map((a) => a.question), [unknown]);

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
