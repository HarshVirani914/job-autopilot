// Issue #28: reply classification and tracker updates, through the pipeline server's
// tools. A Greenhouse job of the mock application site is submitted through the tools,
// as the applying agent does; employer replies then arrive in the dedicated mailbox (the
// mock site's Mailbox behind a fake Mailflare server) and classify_replies reads them.
// Checked: each class, the tracker rows the tracker script ends up with, the interview
// invites in get_replies, the confirmation matched to its application (its screenshot is
// deleted), and that mail other than an employer's reply is never opened.

import assert from "node:assert/strict";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { after, afterEach, before, describe, test, type TestContext } from "node:test";

import { parse } from "yaml";

import { startMockSite, type MockSite } from "../src/mock-site/server.ts";
import { applyingRun, submitForm, tempDir, type Handed } from "./applying-kit.ts";
import { DiscoveryKit, idIn, NOW } from "./discovery-kit.ts";
import { FakeMailflare } from "./fake-mailflare.ts";
import { startReviewUi } from "./review-kit.ts";

const ADDRESS = "jobs@autopilot.test";
const HARSH = "harsh@harshvirani.dev";
const ATS = "no-reply@us.greenhouse-mail.mock";
const RECRUITER = "anna.recruiter@mockco.mock";
const MINUTE = 60_000;
const at = (offsetMinutes: number): string => new Date(Date.parse(NOW) + offsetMinutes * MINUTE).toISOString();
// The clock of the reply tests: two days after the submission.
const LATER = at(2 * 24 * 60);

const kit = new DiscoveryKit();
let site: MockSite;
let mailflare: FakeMailflare;

before(async () => {
  await kit.before();
  site = await startMockSite({ now: () => new Date(NOW) });
  mailflare = new FakeMailflare(site.mailbox, [ADDRESS]);
  await mailflare.start();
});
after(async () => {
  await mailflare.close();
  await site.close();
  await kit.after();
});
afterEach(async () => {
  site.reset();
  mailflare.reset();
  await kit.afterEach();
});

interface Reply {
  id: string;
  receivedAt: string;
  from: string;
  class: string;
  jobId: string | null;
  company: string | null;
  role: string | null;
  needsReview: boolean;
  tracker: { status: string; to: string | null; error: string | null };
  screenshotDeleted: boolean;
}

interface Run {
  resumes: string;
  jobId: string;
  screenshot: string;
}

/** A run whose one job (MockCo, Greenhouse 1001) is submitted through the tools; the server's clock is then LATER. */
async function submittedJob(t: TestContext, env: Record<string, string> = {}): Promise<Run> {
  const root = tempDir(t, "autopilot-replies-");
  const pipeline = join(root, "pipeline.yml");
  writeFileSync(pipeline, `run_window:\n  enabled: false\naccounts:\n  address: ${ADDRESS}\n`);
  const { browser, resumes } = await applyingRun(t, kit, {
    env: {
      AUTOPILOT_GREENHOUSE_BOARDS: `${site.url}/greenhouse`,
      AUTOPILOT_PIPELINE: pipeline,
      AUTOPILOT_GREENHOUSE_MAIL_FROM: "@greenhouse-mail.mock",
      MAILFLARE_MCP_URL: mailflare.url,
      MAILFLARE_MCP_KEY: mailflare.key,
      ...env,
    },
    discover: () => kit.discover("mockco"),
    jobs: 4,
  });
  const jobId = idIn("greenhouse", "1001");
  for (;;) {
    const handed = (await kit.ok("next_application", { agent: "browser" })) as unknown as Handed;
    assert.ok(handed.job, "job 1001 was handed out");
    if (handed.job.id !== jobId) {
      await kit.ok("flag_job", { agent: "browser", job_id: handed.job.id, kind: "error", detail: "not this test's job" });
      continue;
    }
    await kit.ok("resolve_questions", {
      agent: "browser",
      job_id: jobId,
      questions: [
        { question: "Are you legally authorized to work in Germany?", required: true },
        { question: "What is your notice period or earliest start date?", required: true },
      ],
    });
    await kit.ok("ready_to_submit", { agent: "browser", job_id: jobId });
    const final = await submitForm(handed);
    await browser.show(final.url, final.page);
    const res = await kit.ok("record_submission", { agent: "browser", job_id: jobId });
    const screenshot = (res["proof"] as { screenshot: string }).screenshot;
    assert.ok(existsSync(screenshot));
    break;
  }
  const screenshot = ((await kit.ok("get_application", { job_id: jobId }))["application"] as { submission: { screenshot: string } }).submission.screenshot;
  await kit.restartAt(LATER);
  return { resumes, jobId, screenshot };
}

function trackerRow(resumes: string): { company: string; status: string; notes: string } | undefined {
  const file = join(resumes, "applications", "tracker.yml");
  const rows = existsSync(file) ? ((parse(readFileSync(file, "utf8")) ?? []) as { company: string; status: string; notes: string }[]) : [];
  return rows.find((r) => r.company === "MockCo");
}

type Classified = { opened: number; replies: Reply[]; retried: Reply[]; unreadable: string[]; confirmed: { jobId: string; tracker: string }[] };
const classify = async (): Promise<Classified> => (await kit.ok("classify_replies")) as unknown as Classified;

const mailAt = (offsetMinutes: number, from: string, subject: string, text: string, to = ADDRESS): string =>
  site.mailbox.deliver({ from, to, subject, text, receivedAt: at(offsetMinutes) }).id;

describe("record_submission by confirmation mail", () => {
  test("a portal that lands on its candidate profile after Submit is proven submitted by the employer's confirmation mail", async (t) => {
    const root = tempDir(t, "autopilot-confirm-");
    const pipeline = join(root, "pipeline.yml");
    writeFileSync(pipeline, `run_window:\n  enabled: false\naccounts:\n  address: ${ADDRESS}\n`);
    const { browser, resumes } = await applyingRun(t, kit, {
      env: {
        AUTOPILOT_GREENHOUSE_BOARDS: `${site.url}/greenhouse`,
        AUTOPILOT_PIPELINE: pipeline,
        AUTOPILOT_GREENHOUSE_MAIL_FROM: "@greenhouse-mail.mock",
        MAILFLARE_MCP_URL: mailflare.url,
        MAILFLARE_MCP_KEY: mailflare.key,
      },
      discover: () => kit.discover("mockco"),
      jobs: 4,
    });
    const jobId = idIn("greenhouse", "1001");
    for (;;) {
      const handed = (await kit.ok("next_application", { agent: "browser" })) as unknown as Handed;
      assert.ok(handed.job, "job 1001 was handed out");
      if (handed.job.id !== jobId) {
        await kit.ok("flag_job", { agent: "browser", job_id: handed.job.id, kind: "error", detail: "not this test's job" });
        continue;
      }
      await kit.ok("ready_to_submit", { agent: "browser", job_id: jobId });
      await submitForm(handed);
      // The portal lands on its candidate profile, which no success rule recognises.
      const profile = new URL("/greenhouse/mockco/my-profile", handed.job.applyUrl).toString();
      await browser.show(profile, "<html><body><h1>Meine Bewerbungen</h1><p>Wird geprüft</p></body></html>");
      const refused = await kit.h.call("record_submission", { agent: "browser", job_id: jobId });
      assert.equal(refused.isError, true);
      assert.match(JSON.stringify(refused), /no confirmation mail from the employer has arrived/);

      // Mail from elsewhere, or that is no confirmation, proves nothing.
      mailAt(0, "news@other.mock", "Thank you for applying", "We received your application.\n");
      mailAt(0, RECRUITER, "Your profile", "Please complete your candidate profile.\n");
      assert.equal((await kit.h.call("record_submission", { agent: "browser", job_id: jobId })).isError, true);

      const confirmation = mailAt(0, ATS, "Thank you for applying to MockCo", "Hi Harsh,\n\nWe received your application to MockCo.\n");
      const done = await kit.ok("record_submission", { agent: "browser", job_id: jobId });
      assert.deepEqual([done["state"], done["by"]], ["submitted", "mail"]);
      const app = (await kit.ok("get_application", { job_id: jobId }))["application"] as { submission: { by: string; url: string; mail: { id: string; from: string } } };
      assert.equal(app.submission.url, profile);
      assert.ok(app.submission.mail.id.endsWith(confirmation));
      assert.equal(app.submission.mail.from, ATS);
      assert.equal(trackerRow(resumes)?.status, "Submitted");
      break;
    }
    // The confirmation is recorded as the application's reply, so classify_replies never opens it again.
    const listed = await kit.ok("get_replies");
    assert.deepEqual((listed["replies"] as Reply[]).map((r) => [r.class, r.jobId]), [["confirmation", jobId]]);
  });
});

describe("classify_replies confirms what went out without proof", () => {
  test("a job flagged after its Submit click is recorded submitted when its confirmation mail arrives", async (t) => {
    const root = tempDir(t, "autopilot-unproven-");
    const pipeline = join(root, "pipeline.yml");
    writeFileSync(pipeline, `run_window:\n  enabled: false\naccounts:\n  address: ${ADDRESS}\n`);
    const { browser, resumes } = await applyingRun(t, kit, {
      env: {
        AUTOPILOT_GREENHOUSE_BOARDS: `${site.url}/greenhouse`,
        AUTOPILOT_PIPELINE: pipeline,
        AUTOPILOT_GREENHOUSE_MAIL_FROM: "@greenhouse-mail.mock",
        MAILFLARE_MCP_URL: mailflare.url,
        MAILFLARE_MCP_KEY: mailflare.key,
      },
      discover: () => kit.discover("mockco"),
      jobs: 4,
    });
    const jobId = idIn("greenhouse", "1001");
    for (;;) {
      const handed = (await kit.ok("next_application", { agent: "browser" })) as unknown as Handed;
      assert.ok(handed.job);
      if (handed.job.id !== jobId) {
        await kit.ok("flag_job", { agent: "browser", job_id: handed.job.id, kind: "error", detail: "not this test's job" });
        continue;
      }
      await kit.ok("ready_to_submit", { agent: "browser", job_id: jobId });
      await submitForm(handed);
      // No confirmation page and no mail yet: the agent flags it.
      await browser.show(new URL("/greenhouse/mockco/my-profile", handed.job.applyUrl).toString(), "<p>Meine Bewerbungen</p>");
      await kit.ok("flag_job", { agent: "browser", job_id: jobId, kind: "error", detail: "submitted, but no confirmation page" });
      break;
    }
    assert.equal((await kit.jobs()).get(jobId)?.state, "needs-you");
    // An invite to an unproven application changes nothing; its confirmation records it.
    mailAt(5, ATS, "Thank you for applying to MockCo", "Hi Harsh,\n\nWe received your application to MockCo.\n");
    await kit.restartAt(LATER);
    const res = await classify();
    assert.deepEqual(res.confirmed.map((c) => [c.jobId, c.tracker]), [[jobId, "set"]]);
    assert.equal((await kit.jobs()).get(jobId)?.state, "submitted");
    assert.equal(trackerRow(resumes)?.status, "Submitted");
    const app = (await kit.ok("get_application", { job_id: jobId }))["application"] as { submission: { by: string; mail: { from: string } } };
    assert.deepEqual([app.submission.by, app.submission.mail.from], ["mail", ATS]);
    // Read again: nothing more to confirm.
    assert.deepEqual((await classify()).confirmed, []);
  });
});

describe("classify_replies", () => {
  test("a confirmation is matched to its application and its screenshot deleted; an invite sets Interviewing, a later rejection Rejected", async (t) => {
    const run = await submittedJob(t);
    assert.equal(trackerRow(run.resumes)?.status, "Submitted");
    const confirmation = mailAt(
      10,
      ATS,
      "Thank you for applying to MockCo",
      "Hi Harsh,\n\nThank you for your interest in MockCo. We received your application. If we think you are a good fit, we will invite you to an interview.\n",
    );
    const invite = mailAt(
      60,
      RECRUITER,
      "Your application: next steps",
      "Hello Harsh, we would like to invite you to an interview next week. Please book a slot with the link below.\n",
    );

    const first = await classify();
    assert.equal(first.opened, 2);
    assert.deepEqual(
      first.replies.map((r) => [r.class, r.jobId, r.company, r.tracker.status, r.tracker.to, r.needsReview, r.screenshotDeleted]),
      [
        ["confirmation", run.jobId, "MockCo", "none", null, false, true],
        ["interview-invite", run.jobId, "MockCo", "set", "Interviewing", false, false],
      ],
    );
    assert.deepEqual(mailflare.opened.length, 2);
    assert.equal(trackerRow(run.resumes)?.status, "Interviewing");
    assert.equal(existsSync(run.screenshot), false, "the confirmation screenshot is deleted once its confirmation arrived");
    const app = (await kit.ok("get_application", { job_id: run.jobId }))["application"] as { submission: { screenshot: string | null; page: string } };
    assert.equal(app.submission.screenshot, null);
    assert.ok(existsSync(app.submission.page), "the confirmation page is kept");

    // The interview invite is listed for the review UI.
    const listed = await kit.ok("get_replies");
    assert.deepEqual(
      (listed["interviewInvites"] as Reply[]).map((r) => [r.id.endsWith(invite), r.company, r.role]),
      [[true, "MockCo", (await kit.job("1001")).title]],
    );
    assert.deepEqual((listed["replies"] as Reply[]).map((r) => r.id.endsWith(confirmation)), [false, true]);
    assert.deepEqual(listed["needsReview"], []);

    // A reading again opens nothing it has read.
    const again = await classify();
    assert.deepEqual([again.opened, again.replies, again.retried], [0, [], []]);

    // A rejection arrives later in German.
    mailAt(120, RECRUITER, "Ihre Bewerbung", "Sehr geehrter Herr Virani,\n\nleider müssen wir Ihnen mitteilen, dass wir uns für andere Bewerber entschieden haben.\n");
    const rejected = await classify();
    assert.deepEqual(
      rejected.replies.map((r) => [r.class, r.tracker.to]),
      [["rejection", "Rejected"]],
    );
    assert.equal(trackerRow(run.resumes)?.status, "Rejected");
    assert.equal(mailflare.opened.length, 3, "only the new mail was opened");
  });

  test("German confirmations in their usual wordings are confirmations", async (t) => {
    await submittedJob(t);
    mailAt(10, RECRUITER, "Eingangsbestätigung", "Hallo Harsh, danke für deine Bewerbung. Wir melden uns bald.\n");
    mailAt(11, RECRUITER, "Ihre Bewerbung", "Sehr geehrter Herr Virani, Ihre Unterlagen sind bei uns gut angekommen.\n");
    mailAt(12, RECRUITER, "Bewerbung abgeschlossen", "Wir haben deine Bewerbungsunterlagen erhalten.\n");
    assert.deepEqual((await classify()).replies.map((r) => r.class), ["confirmation", "confirmation", "confirmation"]);
  });

  test("a rejection in English sets Rejected; a late invite older than it does not undo it", async (t) => {
    const run = await submittedJob(t);
    mailAt(300, RECRUITER, "Update on your application", "Dear Harsh, unfortunately we will not be moving forward with your application. We wish you all the best.\n");
    assert.equal((await classify()).replies[0]?.tracker.to, "Rejected");
    mailAt(100, RECRUITER, "Interview invitation", "We would like to invite you to an interview.\n");
    const late = await classify();
    assert.deepEqual(
      late.replies.map((r) => [r.class, r.tracker.status]),
      [["interview-invite", "none"]],
    );
    assert.equal(trackerRow(run.resumes)?.status, "Rejected");
  });

  test("a mail that reads as a rejection and an invite is other and flagged; a mail about nothing is other", async (t) => {
    const run = await submittedJob(t);
    mailAt(30, RECRUITER, "Your application", "Unfortunately we cannot offer you this role. We would like to invite you to an interview for another one.\n");
    mailAt(40, RECRUITER, "Office closed", "Our office is closed on Monday.\n");
    const res = await classify();
    assert.deepEqual(
      res.replies.map((r) => [r.class, r.needsReview, r.tracker.status]),
      [
        ["other", true, "none"],
        ["other", false, "none"],
      ],
    );
    assert.equal(trackerRow(run.resumes)?.status, "Submitted");
    assert.equal(((await kit.ok("get_replies"))["needsReview"] as Reply[]).length, 1);
  });

  test("mail that is not an employer's reply is never opened: other senders, other recipients, mail before the submission", async (t) => {
    const run = await submittedJob(t);
    mailAt(20, "attacker@evil.test", "Interview invitation", "We would like to invite you to an interview: https://evil.test/");
    mailAt(21, "friend@example.test", "Hello", "Unfortunately I cannot come.");
    mailAt(22, RECRUITER, "Interview invitation", "We would like to invite you to an interview.", HARSH);
    mailAt(-5, RECRUITER, "Before", "Unfortunately we will not be moving forward.");
    // A recruiter at a domain without the company's name is not an employer of any application.
    mailAt(23, "hr@other-company.mock", "Interview invitation", "We would like to invite you to an interview.");
    const wanted = mailAt(24, RECRUITER, "Interview invitation", "We would like to invite you to an interview.");
    const res = await classify();
    assert.deepEqual(
      res.replies.map((r) => r.id.endsWith(wanted)),
      [true],
    );
    assert.equal(mailflare.opened.length, 1);
    assert.equal(trackerRow(run.resumes)?.status, "Interviewing");
  });

  test("a reply to Harsh's own address (the forms' contact email) is read once Mailflare allows that mailbox", async (t) => {
    const OWN = "harsh@example.test"; // the test profile's personal.email
    // While the key reads only the account address, his own is listed as unreadable.
    const blocked = await submittedJob(t);
    mailAt(30, RECRUITER, "Interview invitation", "We would like to invite you to an interview.", OWN);
    const before = await classify();
    assert.deepEqual([before.opened, before.unreadable], [0, [OWN]]);
    assert.equal(trackerRow(blocked.resumes)?.status, "Submitted");
    await kit.afterEach();

    const both = new FakeMailflare(site.mailbox, [ADDRESS, OWN], { key: "both-key" });
    await both.start();
    t.after(() => both.close());
    const run = await submittedJob(t, { MAILFLARE_MCP_URL: both.url, MAILFLARE_MCP_KEY: both.key });
    const res = await classify();
    assert.deepEqual([res.unreadable, res.replies.map((r) => [r.class, r.jobId])], [[], [["interview-invite", run.jobId]]]);
    assert.equal(trackerRow(run.resumes)?.status, "Interviewing");
  });

  test("a system mail naming another company is read but matches no application, and changes nothing", async (t) => {
    const run = await submittedJob(t);
    mailAt(15, ATS, "Thank you for applying to Elsewhere GmbH", "We received your application for Engineer at Elsewhere GmbH.");
    const res = await classify();
    assert.deepEqual(
      res.replies.map((r) => [r.class, r.jobId, r.company, r.needsReview, r.screenshotDeleted]),
      [["confirmation", null, null, false, false]],
    );
    assert.ok(existsSync(run.screenshot), "the screenshot stays when no confirmation matched");
    assert.equal(trackerRow(run.resumes)?.status, "Submitted");
  });

  test("a failed tracker write is recorded and tried again by the next call", async (t) => {
    const run = await submittedJob(t);
    mailAt(30, RECRUITER, "Interview invitation", "We would like to invite you to an interview.");
    kit.h.env = { ...kit.h.env, FAKE_CV_FAIL: "tracker" };
    await kit.h.restart();
    const failed = await classify();
    assert.deepEqual(
      failed.replies.map((r) => [r.class, r.tracker.status, r.tracker.to]),
      [["interview-invite", "failed", "Interviewing"]],
    );
    assert.match(failed.replies[0]?.tracker.error ?? "", /fake tracker failure/);
    assert.equal(trackerRow(run.resumes)?.status, "Submitted");

    const { FAKE_CV_FAIL: _removed, ...env } = kit.h.env;
    kit.h.env = env;
    await kit.h.restart();
    const retried = await classify();
    assert.equal(retried.opened, 0, "the mail is not read again to retry the write");
    assert.deepEqual(
      retried.retried.map((r) => [r.class, r.tracker.status]),
      [["interview-invite", "set"]],
    );
    assert.equal(trackerRow(run.resumes)?.status, "Interviewing");
  });

  test("without a Mailflare configuration the call is refused", async (t) => {
    await submittedJob(t, { MAILFLARE_MCP_URL: "", MAILFLARE_MCP_KEY: "" });
    // The submitted job has a reply waiting, but there is no Mailflare to read it with.
    const res = await kit.h.call("classify_replies");
    assert.equal(res.isError, true);
    assert.match(res.text, /Mailflare is not configured/);
  });

  test("it works outside the run window, where the run's own tools are refused", async (t) => {
    const root = tempDir(t, "autopilot-replies-window-");
    const pipeline = join(root, "pipeline.yml");
    writeFileSync(pipeline, `run_window:\n  enabled: true\naccounts:\n  address: ${ADDRESS}\n`);
    await kit.startServer({ AUTOPILOT_PIPELINE: pipeline, MAILFLARE_MCP_URL: mailflare.url, MAILFLARE_MCP_KEY: mailflare.key });
    const closed = await kit.h.call("start_run", {});
    assert.equal(closed.isError, true);
    assert.match(closed.text, /Outside the run window/);
    assert.deepEqual(await kit.ok("classify_replies"), { opened: 0, replies: [], retried: [], unreadable: [], confirmed: [] });
    assert.deepEqual(await kit.ok("get_replies"), { replies: [], interviewInvites: [], needsReview: [] });
  });
});

describe("morning review (#25)", () => {
  test("the review UI's tracker history shows the interview invite and the tracker row it set", async (t) => {
    const run = await submittedJob(t);
    mailAt(60, RECRUITER, "Your application: next steps", "Hello Harsh, we would like to invite you to an interview next week. Please book a slot.\n");
    await classify();
    const review = await startReviewUi(t, {
      AUTOPILOT_STATE_DB: kit.h.dbPath,
      AUTOPILOT_RESUMES: run.resumes,
      AUTOPILOT_TRACKER: join(run.resumes, "applications", "tracker.yml"),
      AUTOPILOT_NOW: LATER,
    });
    const history = await review.json<{
      tracker: { company: string; status: string; channel: string }[];
      replies: { class: string; company: string | null; from: string }[];
    }>("/api/history");
    assert.deepEqual(
      history.replies.map((r) => [r.class, r.company, r.from]),
      [["interview-invite", "MockCo", RECRUITER]],
    );
    assert.deepEqual(
      history.tracker.filter((r) => r.company === "MockCo").map((r) => [r.status, r.channel]),
      [["Interviewing", "autopilot"]],
    );
  });
});
