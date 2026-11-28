// Issue #22: runbooks for the remaining application systems. Every runbook in runbooks/
// must define the rules the spec lists, and the mock application site's flows confirm
// them: no runbook takes the Workday review page or the hidden duplicate Submit's
// thank-you page for a submission, the Workday and Personio runbooks recognise their
// success pages, and a Workday job goes through the pipeline tools with its runbook
// (review page refused, submission recorded after the review page's Submit, step cap).

import assert from "node:assert/strict";
import { readdirSync } from "node:fs";
import { after, afterEach, before, describe, test } from "node:test";

import { findRunbook, GENERIC, isSuccess, loadRunbook, type Runbook } from "../src/applying/runbook.ts";
import { startMockSite, type MockSite } from "../src/mock-site/server.ts";
import { applyingRun, refused, type Handed } from "./applying-kit.ts";
import { DiscoveryKit, idIn } from "./discovery-kit.ts";
import { Browser } from "./mock-browser.ts";

const RUNBOOKS = new URL("../runbooks/", import.meta.url).pathname;
const SYSTEMS = ["greenhouse", "lever", "ashby", "personio", "recruitee", "smartrecruiters", "workday", "successfactors", "join"];
/** The generic runbook for a job board's own form (#68): it covers no host. */
const BOARD_FORM = "board-form";
/** LinkedIn's Easy Apply (#71): it covers no host either. */
const EASY_APPLY = "linkedin-easy-apply";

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

function runbook(system: string): Runbook {
  const loaded = loadRunbook(RUNBOOKS, system);
  assert.ok(loaded, `runbooks/${system}.yml exists`);
  return loaded;
}

function pageKind(body: string): string | undefined {
  return /<body data-page="([^"]+)"/.exec(body)?.[1];
}

function pdf(name: string): File {
  return new File([`${name} bytes`], name, { type: "application/pdf" });
}

// The mock Workday flow, played the way the browser agent would.
const WORKDAY = "/workday/mockcorp/External";
const EMAIL = "jobs@autopilot.test";
const PASSWORD = "a-test-password-1";

/** Creates and verifies an account through the code in the test mailbox, then signs in. */
async function workdaySignIn(browser: Browser, apply: string): Promise<string[]> {
  const pages = [apply];
  await browser.get(apply);
  await browser.post(`${WORKDAY}/account/create`, { email: EMAIL, password: PASSWORD, verify_password: PASSWORD, return_to: apply });
  pages.push(`${WORKDAY}/account/create`);
  const [mail] = site.mailbox.search({ to: EMAIL });
  const code = /verification code: (\d{6})/.exec(mail?.text ?? "")?.[1] ?? "";
  await browser.post(`${WORKDAY}/account/verify`, { email: EMAIL, code, return_to: apply });
  pages.push(`${WORKDAY}/account/verify`);
  const signedIn = await browser.post(`${WORKDAY}/account/signin`, { email: EMAIL, password: PASSWORD, return_to: apply });
  assert.equal(signedIn.status, 303);
  return pages;
}

const INFORMATION = { first_name: "Alex", last_name: "Muster", email: EMAIL, phone: "+49 000 000000", country: "Germany", city: "Nuremberg" };

/** Walks job 2001 from My Information to the review page, uploads first; returns the step URLs. */
async function workdayToReview(browser: Browser, apply: string): Promise<string[]> {
  await browser.post(`${apply}/my-information`, INFORMATION);
  const upload = new FormData();
  upload.set("resume", pdf("cv.pdf"));
  upload.set("cover_letter", pdf("letter.pdf"));
  upload.set("action", "upload");
  await browser.post(`${apply}/my-experience`, upload);
  await browser.post(`${apply}/my-experience`, { school: "Hof UAS", degree: "M.Sc.", action: "next" });
  await browser.post(`${apply}/application-questions`, {
    work_authorization: "Yes",
    relocation: "No",
    salary_expectation: "18",
    robot_words: "small, curious, helpful",
  });
  const toReview = await browser.post(`${apply}/voluntary-disclosures`, { gender: "Male", terms: "yes" });
  assert.equal(toReview.location, `${apply}/review`);
  return ["my-information", "my-experience", "application-questions", "voluntary-disclosures", "review"].map((s) => `${apply}/${s}`);
}

/** The pages a submission must never be recognised on, from the mock site's flows. */
async function decoys(): Promise<{ name: string; url: string; page: string }[]> {
  const legacy = `/greenhouse/mockco/jobs/1001/legacy-submit`;
  const hidden = await new Browser(site.url).post(legacy, { first_name: "Alex" });
  assert.equal(pageKind(hidden.body), "hidden-submit");
  assert.match(hidden.body, /Thank you for applying/);

  const browser = new Browser(site.url);
  const apply = `${WORKDAY}/job/2001/apply`;
  await workdaySignIn(browser, apply);
  await workdayToReview(browser, apply);
  const review = await browser.get(`${apply}/review`);
  assert.equal(pageKind(review.body), "review");
  assert.match(review.body, /Thank you!/);

  const form = await new Browser(site.url).get("/greenhouse/mockco/jobs/1001");
  return [
    { name: "the hidden duplicate Submit's page", url: `${site.url}${legacy}`, page: hidden.body },
    { name: "the Workday review page", url: `${site.url}${apply}/review`, page: review.body },
    { name: "an application form", url: `${site.url}/greenhouse/mockco/jobs/1001`, page: form.body },
  ];
}

describe("runbook files", () => {
  test("there is one runbook per application system the spec names, and no other", () => {
    const files = readdirSync(RUNBOOKS).filter((f) => f.endsWith(".yml")).map((f) => f.slice(0, -4));
    assert.deepEqual(files.sort(), [...SYSTEMS, BOARD_FORM, EASY_APPLY, GENERIC].sort());
  });

  test("generic (#107): covers no host, never solves a bot check, and counts only a whole confirmation segment or flag as success", () => {
    const rb = runbook(GENERIC);
    assert.deepEqual(rb.hosts, []);
    // A portal's account and verification, then a five-step wizard, need Workday's room.
    assert.ok(rb.stepCap >= 15 && rb.stepCap <= 20);
    assert.ok(rb.submitButton.some((r) => /ready_to_submit/.test(r) && /once/.test(r)));
    assert.ok(rb.captcha.some((r) => /never solved/i.test(r) && /captcha/i.test(r)));
    for (const url of ["https://x.example/jobs/1/thank-you", "https://x.example/karriere/bewerbung/danke.html", "https://x.example/apply?submitted=true", "https://k1.coveto.example/public/bewerbung/?id=1190&source=stepstone&danke=1"]) {
      assert.equal(isSuccess(rb, url, "").success, true, url);
    }
    for (const url of ["https://x.example/jobs/applied-scientist/apply", "https://x.example/jobs/success-manager-1", "https://x.example/jobs/1/apply", "https://x.example/apply?danke=0"]) {
      assert.equal(isSuccess(rb, url, "").success, false, url);
    }
  });

  test("board-form: covers no host, so no posting is matched to it by its URL, and keeps the spec's rules", () => {
    const rb = runbook(BOARD_FORM);
    assert.deepEqual(rb.hosts, []);
    assert.ok(rb.closed.statuses.includes(404));
    assert.ok(rb.stepCap >= 2 && rb.stepCap <= 20);
    assert.equal(rb.uploadOrder[0], "resume");
    assert.ok(rb.submitButton.some((r) => /hidden/i.test(r)) && rb.submitButton.some((r) => /ready_to_submit/.test(r) && /once/.test(r)));
    assert.ok(rb.captcha.some((r) => /never solve/i.test(r) && /captcha/i.test(r)));
    assert.ok(rb.notes.some((r) => /resolve_questions/.test(r) && /questions it leaves to you are written/.test(r)), "writes the questions the bank does not cover");
    assert.equal(findRunbook(RUNBOOKS, "xing", "https://www.xing.com/jobs/hamburg-werkstudent-5001"), undefined);
    assert.equal(isSuccess(rb, "https://www.xing.com/jobs/hamburg-x-5001/apply/confirmation?application=1", "").success, true);
  });

  test("linkedin-easy-apply: covers no host, uploads the staged CV, writes the questions the bank does not cover and stops LinkedIn at a warning", () => {
    const rb = runbook(EASY_APPLY);
    assert.equal(rb.system, EASY_APPLY);
    assert.deepEqual(rb.hosts, []);
    assert.equal(findRunbook(RUNBOOKS, "linkedin", "https://www.linkedin.com/jobs/view/4002/"), undefined);
    assert.ok(rb.stepCap >= 4 && rb.stepCap <= 20);
    assert.equal(rb.uploadOrder[0], "resume");
    assert.ok(rb.submitButton.some((r) => /hidden/i.test(r)) && rb.submitButton.some((r) => /ready_to_submit/.test(r) && /once/.test(r)));
    assert.ok(rb.captcha.some((r) => /never solve/i.test(r) && /captcha/i.test(r) && /stops LinkedIn/i.test(r)));
    assert.ok(rb.captcha.some((r) => /never log in/i.test(r)));
    assert.ok(rb.notes.some((r) => /staged CV/.test(r) && /never pick a CV LinkedIn has stored/.test(r)));
    assert.ok(rb.notes.some((r) => /resolve_questions/.test(r) && /questions it leaves to you are written/.test(r)));
    assert.equal(isSuccess(rb, "https://www.linkedin.com/jobs/view/4002/post-apply/default/?x=1", "").success, true);
    for (const url of ["https://www.linkedin.com/jobs/view/4002/", "https://www.linkedin.com/jobs/view/4002/apply/?openSDUIApplyFlow=true"]) {
      assert.equal(isSuccess(rb, url, "<p>Your application was sent</p>").success, false, url);
    }
  });

  for (const system of SYSTEMS) {
    test(`${system}: success rule, upload order, step cap, Submit, demographic and CAPTCHA rules`, () => {
      const rb = runbook(system);
      assert.equal(rb.system, system);
      assert.ok(rb.hosts.length > 0, "hosts");
      assert.ok(rb.closed.statuses.includes(404), "a 404 means closed");
      assert.ok(rb.success.urlPattern !== null || rb.success.pageStates.length > 0, "a success rule");
      assert.ok(rb.stepCap >= 2 && rb.stepCap <= 20, `step cap ${rb.stepCap}`);
      assert.ok(rb.uploadOrder.length > 0 && rb.uploadOrder[0] !== "cover_letter", "uploads: CV (or Anlagen) first");
      assert.ok(rb.submitButton.some((r) => /hidden/i.test(r)), "Submit: ignore hidden duplicates");
      assert.ok(rb.submitButton.some((r) => /ready_to_submit/.test(r) && /once/.test(r)), "Submit: ready_to_submit, click once");
      assert.ok(rb.demographics.length > 0, "demographics");
      assert.ok(rb.captcha.some((r) => /never solve/i.test(r) && /captcha/i.test(r)), "CAPTCHA: never solve, flag");
    });
  }

  test("a posting from another source is matched to a runbook by its apply URL's host", () => {
    const cases: [string, string, string | undefined][] = [
      ["bundesagentur", "https://acme.wd3.myworkdayjobs.com/External/job/Munich/X_R1", "workday"],
      ["registry", "https://career5.successfactors.eu/careers?company=acme", "successfactors"],
      ["bundesagentur", "https://acme.jobs.personio.de/job/42", "personio"],
      ["bundesagentur", "https://jobs.eu.lever.co/acme/0b5c8a3e-0000-4000-8000-000000000000", "lever"],
      ["bundesagentur", "https://myworkdayjobs.com/x", undefined],
      ["bundesagentur", "https://example.com/careers/1", undefined],
    ];
    for (const [source, url, system] of cases) assert.equal(findRunbook(RUNBOOKS, source, url)?.system, system, url);
  });
});

describe("runbooks against the mock site", () => {
  test("no runbook takes the Workday review page, the hidden Submit's page or a form for a submission", async () => {
    for (const decoy of await decoys()) {
      for (const system of [...SYSTEMS, BOARD_FORM, EASY_APPLY, GENERIC]) {
        const rb = runbook(system);
        // The hidden Submit's page reads like a real confirmation and holds no form: on a
        // system that counts wording (page_text) it would be one. That decoy is Greenhouse's,
        // whose runbook counts only its URL.
        if (rb.success.pageText && decoy.name === "the hidden duplicate Submit's page") continue;
        assert.equal(isSuccess(rb, decoy.url, decoy.page).success, false, `${system} on ${decoy.name}`);
      }
    }
  });

  test("wording counts only where the runbook allows it, and only once the form and its Submit are gone", async () => {
    const counting = [...SYSTEMS, BOARD_FORM, EASY_APPLY, GENERIC].filter((s) => runbook(s).success.pageText).sort();
    assert.deepEqual(counting, ["generic", "join", "personio", "recruitee", "smartrecruiters", "successfactors"]);
    for (const system of ["greenhouse", "lever", "workday", "ashby", BOARD_FORM, EASY_APPLY]) {
      assert.equal(runbook(system).success.pageText, false, `${system} has a known confirmation and never counts wording`);
    }
    const personio = runbook("personio");
    const url = "https://acme.jobs.personio.de/job/1/apply";
    // The pages of the run of 2026-11-24 that were flagged though they were sent.
    const sent = [
      "<main><h1>Vielen Dank für Ihre Bewerbung</h1><p>Wir haben Ihre Bewerbung erhalten und werden uns in Kürze bei Ihnen melden!</p></main>",
      "<div><h2>Bewerbung abgeschlossen</h2><p>Vielen Dank für deine Bewerbung! Dein Segmüller Recruiting Team</p></div>",
      "<section><h1>Bewerbung eingereicht!</h1><p>Die Bewerbung wurde erfolgreich eingereicht. Eine Bestätigungs-E-Mail wird in Kürze versendet.</p></section>",
      "<div class=x><h1>Thank you for applying!</h1><p>Your application has been received.</p><button>Back to jobs</button></div>",
    ];
    for (const page of sent) assert.deepEqual(isSuccess(personio, url, page), { success: true, by: "page-text" }, page);
    const notSent = [
      // The form itself, its review step and a page that thanks before Submit.
      `<form><h1>Vielen Dank für Ihr Interesse</h1><input type="file" name="cv"><button type="submit">Bewerbung absenden</button></form>`,
      `<h2>Thank you! Your application is almost complete.</h2><p>It is not submitted until you select Submit.</p>`,
      `<h1>Bewerbung überprüfen</h1><p>Vielen Dank für deine Bewerbung</p><button>Absenden</button>`,
      `<h1>Thank you for applying</h1><input type="submit" value="Submit application">`,
      `<h1>Überprüfen Sie Ihre Angaben</h1><p>Ihre Bewerbung wurde noch nicht abgeschickt.</p>`,
      // A job page with a thanks somewhere in a script, and one that only welcomes the visitor.
      `<h1>Werkstudent KI</h1><script>var t = "Vielen Dank für Ihre Bewerbung";</script><a href="/apply">Jetzt bewerben</a>`,
      `<h1>Willkommen</h1><p>Wir freuen uns auf Ihre Bewerbung.</p>`,
    ];
    for (const page of notSent) assert.equal(isSuccess(personio, url, page).success, false, page);
    // Greenhouse never counts wording, however clear.
    assert.equal(isSuccess(runbook("greenhouse"), "https://boards.greenhouse.io/acme/jobs/1", sent[3] ?? "").success, false);
  });

  test("the SmartRecruiters runbook recognises its live confirmation URL", () => {
    const rb = runbook("smartrecruiters");
    const base = "https://jobs.smartrecruiters.com/oneclick-ui/company/AcmeAG/publication/067f650a-4920-4d61-9b69-1b3d0467523e";
    assert.deepEqual(isSuccess(rb, `${base}/success?dcr_ci=AcmeAG`, "<div></div>"), { success: true, by: "url" });
    assert.equal(isSuccess(rb, `${base}?dcr_ci=AcmeAG`, "<form><input type=file></form>").success, false);
  });

  test("the Workday runbook recognises the page after the review page's Submit", async () => {
    const browser = new Browser(site.url);
    const apply = `${WORKDAY}/job/2001/apply`;
    await workdaySignIn(browser, apply);
    await workdayToReview(browser, apply);
    const submit = await browser.post(`${apply}/review`, {});
    assert.equal(submit.location, `${apply}/submitted`);
    const success = await browser.get(`${apply}/submitted`);
    assert.deepEqual(isSuccess(runbook("workday"), `${site.url}${apply}/submitted`, success.body), { success: true, by: "url" });
  });

  test("the Personio runbook recognises success by page state on the unchanged URL", async () => {
    const browser = new Browser(site.url);
    const job = "/personio/mockgmbh/job/3001";
    const form = await browser.get(job);
    const token = /name="fake_captcha" value="([^"]+)"/.exec(form.body)?.[1] ?? "";
    const data = new FormData();
    for (const [k, v] of Object.entries({
      first_name: "Alex",
      last_name: "Muster",
      email: EMAIL,
      message: "Sehr geehrte Damen und Herren, ...",
      available_from: "2027-01-01",
      weekly_hours: "20",
      ros_experience: "2",
      privacy_policy_accepted: "yes",
      fake_captcha: token,
    })) {
      data.set(k, v);
    }
    data.set("documents", pdf("Anlagen.pdf"));
    const res = await browser.post(job, data);
    assert.equal(res.status, 200);
    const personio = runbook("personio");
    assert.deepEqual(isSuccess(personio, `${site.url}${job}`, res.body), { success: true, by: "page-state" });
    assert.equal(isSuccess(personio, `${site.url}${job}`, form.body).success, false, "the same URL before Submit");
    assert.ok(personio.captcha.some((r) => /Turnstile/.test(r)), "the Turnstile is named as a CAPTCHA point");
  });
});

describe("a Workday job through the pipeline", () => {
  const sourceId = (n: string, slug: string): string => `mockcorp.wd3.myworkdayjobs.com/job/Nuremberg/${slug}_${n}`;
  const JOB_2001 = idIn("workday", sourceId("2001", "Working-Student-AI-Engineering"));
  const JOB_2002 = idIn("workday", sourceId("2002", "Werkstudent-Machine-Learning"));

  function workdayRun(t: Parameters<typeof applyingRun>[0]) {
    return applyingRun(t, kit, {
      env: { AUTOPILOT_WORKDAY_BOARDS: `${site.url}/workday/mockcorp` },
      discover: () => kit.discoverFrom({ system: "workday", board: "https://mockcorp.wd3.myworkdayjobs.com/External" }),
      jobs: 2,
    });
  }

  async function handedOut(jobId: string): Promise<Handed> {
    for (;;) {
      const handed = (await kit.ok("next_application", { agent: "browser" })) as unknown as Handed;
      assert.ok(handed.job, `job ${jobId} was handed out`);
      if (handed.job.id === jobId) return handed;
      await kit.ok("flag_job", { agent: "browser", job_id: handed.job.id, kind: "error", detail: "not this test's job" });
    }
  }

  test("the review page is refused as proof; the page after its Submit is recorded", async (t) => {
    const { browser: agent } = await workdayRun(t);
    const handed = await handedOut(JOB_2001);
    assert.ok(handed.job && handed.runbook);
    assert.equal(handed.job.system, "workday");
    assert.equal(handed.runbook.system, "workday");
    assert.equal(handed.job.applyUrl, `${site.url}${WORKDAY}/job/2001/apply`);
    assert.equal(handed.job.openCheck?.status, "open");
    assert.deepEqual(handed.runbook.uploadOrder, ["resume", "cover_letter"]);

    const jobId = handed.job.id;
    const apply = `${WORKDAY}/job/2001/apply`;
    const browser = new Browser(site.url);
    const pages = [...(await workdaySignIn(browser, apply)), ...(await workdayToReview(browser, apply))];
    for (const url of pages) {
      const step = await kit.ok("record_step", { agent: "browser", job_id: jobId, url: `${site.url}${url}` });
      assert.equal(step["stop"], false, `step ${url} is within the cap`);
    }
    await kit.ok("ready_to_submit", { agent: "browser", job_id: jobId });

    // An agent that takes the review page's "Thank you!" for the confirmation is refused.
    const review = await browser.get(`${apply}/review`);
    await agent.show(`${site.url}${apply}/review`, review.body);
    refused(
      await kit.h.call("record_submission", { agent: "browser", job_id: jobId }),
      /not workday's confirmation.*not proof/,
    );
    assert.equal(site.recorder.submissions.length, 0, "the review page submitted nothing");

    // The one Submit click on the review page.
    const submit = await browser.post(`${apply}/review`, {});
    const final = await browser.get(submit.location ?? "");
    await agent.show(`${site.url}${submit.location}`, final.body);
    const res = await kit.ok("record_submission", { agent: "browser", job_id: jobId });
    assert.equal(res["state"], "submitted");
    assert.equal(res["by"], "url");
    assert.equal(site.recorder.submissions.length, 1);
    assert.deepEqual(
      site.recorder.submissions[0]?.files.map((f) => f.field),
      ["resume", "cover_letter"],
    );
  });

  test("a questions step that never ends is cut off by the Workday step cap", async (t) => {
    await workdayRun(t);
    const handed = await handedOut(JOB_2002);
    assert.ok(handed.job && handed.runbook);
    const apply = `${WORKDAY}/job/2002/apply`;
    const browser = new Browser(site.url);
    const pages = await workdaySignIn(browser, apply);
    await browser.post(`${apply}/my-information`, INFORMATION);
    pages.push(`${apply}/my-information`);
    let stopped = false;
    for (let n = 1; n <= 30 && !stopped; n++) {
      const page = await browser.get(`${apply}/application-questions`);
      assert.match(page.body, new RegExp(`Additional question ${n}:`));
      await browser.post(`${apply}/application-questions`, { answer: `answer ${n}` });
      pages.push(`${apply}/application-questions`);
      while (pages.length > 0 && !stopped) {
        const url = pages.shift() as string;
        const step = await kit.ok("record_step", { agent: "browser", job_id: handed.job.id, url: `${site.url}${url}` });
        stopped = step["stop"] === true;
      }
    }
    assert.ok(stopped, "the step cap stopped the job");
    const job = (await kit.jobs()).get(handed.job.id);
    assert.equal(job?.state, "needs-you");
    assert.match(job?.reason ?? "", new RegExp(`^step-cap: step cap ${handed.runbook.stepCap} exceeded`));
    assert.equal(site.recorder.submissions.length, 0);
  });
});

test("every shipped runbook loads: a broken one stops select_jobs for the whole night", () => {
  const files = readdirSync(RUNBOOKS).filter((f) => f.endsWith(".yml")).map((f) => f.slice(0, -4));
  assert.ok(files.length > 0);
  for (const system of files) assert.doesNotThrow(() => loadRunbook(RUNBOOKS, system), `runbooks/${system}.yml`);
});
