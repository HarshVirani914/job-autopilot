// Issue #71: a LinkedIn posting whose only way to apply is Easy Apply is applied to there.
// The test plays the browser agent against the mock site's LinkedIn pages: it records
// postings read from the job pages, takes the job from next_application, opens the
// posting in its tab (the fake Playwright MCP behind the real proxy), calls
// classify_landing, and walks the Easy Apply modal step by step (contact, résumé,
// screening questions, review), posting each step to the mock site as the browser would
// and showing the next one in its tab. The proxy's narrow relaxation is checked from both
// sides on the way: inside the held job's modal the agent may type, upload its staged
// files and, after ready_to_submit, click Submit; outside it (the search box, messaging,
// other postings, any file not staged, any job not held) everything stays refused.

import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { openAsBlob, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { after, afterEach, before, describe, test, type TestContext } from "node:test";

import { BOARD_POSTINGS, canonicalUrl, EASY_APPLY_UNKNOWN_QUESTION, LINKEDIN_STORED_CV } from "../src/mock-site/boards.ts";
import { startMockSite, type MockSite } from "../src/mock-site/server.ts";
import { applyingRun, refused, tempDir, type AgentBrowser, type Handed } from "./applying-kit.ts";
import { DiscoveryKit, NOW } from "./discovery-kit.ts";

const kit = new DiscoveryKit();
let site: MockSite;

before(async () => {
  await kit.before();
  site = await startMockSite({ now: () => new Date(NOW) });
});
after(async () => {
  await site.close();
  await kit.after();
});
afterEach(async () => {
  site.reset();
  await kit.afterEach();
});

const NO_PACING = "pacing:\n  min_gap_seconds: 0\n  max_gap_seconds: 0\n";

interface Landing {
  kind: string;
  url: string;
  next: "apply" | "next-job";
  state: string;
  system: string | null;
  applyUrl: string | null;
  site: string | null;
  runbook: { system: string; hosts: string[]; stepCap: number } | null;
  detail: string;
}

type HandedJob = Handed & {
  job: (NonNullable<Handed["job"]> & { landing: { status: string } | null }) | null;
  deferred: { id: string; site: string; reason: string }[];
};

/** The mock site's boards and ATS flows in place of the real ones; `pipeline` is pipeline.yml after the run window (the spec's caps). */
function env(t: TestContext, pipeline = NO_PACING): Record<string, string> {
  const dir = tempDir(t, "autopilot-easy-apply-");
  const path = join(dir, "pipeline.yml");
  writeFileSync(path, `run_window:\n  enabled: false\n${pipeline}`);
  return {
    AUTOPILOT_PIPELINE: path,
    AUTOPILOT_LINKEDIN_BOARDS: `${site.url}/boards/linkedin`,
    AUTOPILOT_XING_BOARDS: `${site.url}/boards/xing`,
    AUTOPILOT_GREENHOUSE_BOARDS: `${site.url}/greenhouse`,
  };
}

/** A LinkedIn page on the mock site. */
function mockUrl(canonical: string): string {
  return `${site.url}/boards/linkedin${new URL(canonical).pathname}`;
}

function posting(id: string): (typeof BOARD_POSTINGS.linkedin)[number] {
  const p = BOARD_POSTINGS.linkedin.find((x) => x.id === id);
  assert.ok(p, `mock posting linkedin ${id}`);
  return p;
}

/** Reads LinkedIn job pages as the discovery agent does and records them; `companyLinks` false leaves company_apply_url out. */
async function record(ids: string[], companyLinks = true, urlOnMock = false): Promise<void> {
  const postings = [];
  for (const id of ids) {
    const p = posting(id);
    const canonical = canonicalUrl("linkedin", p);
    const body = await (await fetch(mockUrl(canonical))).text();
    const company = companyLinks ? (/data-apply="company" href="([^"]+)"/.exec(body)?.[1] ?? null) : null;
    postings.push({
      id,
      url: urlOnMock ? mockUrl(canonical) : canonical,
      title: p.title,
      company: p.company,
      location: p.location,
      description: p.description,
      posted_at: p.postedAt,
      company_apply_url: company?.replaceAll("&amp;", "&") ?? null,
    });
  }
  await kit.ok("record_board_postings", { site: "linkedin", postings });
}

async function next(): Promise<HandedJob> {
  return (await kit.ok("next_application", { agent: "browser" })) as unknown as HandedJob;
}

async function classify(jobId: string): Promise<Landing> {
  return (await kit.ok("classify_landing", { agent: "browser", job_id: jobId })) as unknown as Landing;
}

async function application(jobId: string): Promise<Record<string, unknown>> {
  return (await kit.ok("get_application", { job_id: jobId }))["application"] as Record<string, unknown>;
}

async function linkedinLimits(): Promise<{ applications: { used: number; cap: number | null }; stopped: { kind: string } | null }> {
  const sites = (await kit.ok("get_site_limits"))["sites"] as { site: string; applications: { used: number; cap: number | null }; stopped: { kind: string } | null }[];
  const linkedin = sites.find((s) => s.site === "linkedin");
  assert.ok(linkedin);
  return linkedin;
}

/** Opens `url` in the agent's tab, showing what the mock site serves there. */
async function open(browser: AgentBrowser, url: string): Promise<string> {
  const res = await fetch(url);
  assert.equal(res.ok, true, `${url}: HTTP ${res.status}`);
  await browser.show(res.url, await res.text());
  return res.url;
}

type Element = { role: string; name: string; depth?: number };

/** Shows `elements` in the agent's next snapshot and takes it; returns each element's ref by its name. */
async function snapshot(browser: AgentBrowser, elements: Element[]): Promise<Map<string, string>> {
  browser.fake.elements = elements;
  await browser.call("browser_snapshot");
  return new Map(elements.map((e, i) => [e.name, `e${i + 10}`]));
}

/** What the agent sees on a step of the modal: the dialog with its fields and buttons, the page around it, and a messaging overlay. */
function modalElements(company: string, inside: Element[]): Element[] {
  return [
    { role: "textbox", name: "Search by title, skill, or company" },
    { role: "dialog", name: `Apply to ${company}` },
    ...inside.map((e) => ({ ...e, depth: 1 })),
    { role: "dialog", name: "Messaging" },
    { role: "textbox", name: "Write a message", depth: 1 },
  ];
}

/** Posts the open modal step's form as a click on its button would, and shows the page it leads to. */
async function postStep(browser: AgentBrowser, form: FormData): Promise<string> {
  const action = /<form method="post" action="([^"]+)"/.exec(browser.fake.html)?.[1];
  assert.ok(action, "the modal step has a form");
  const url = new URL(action.replaceAll("&amp;", "&"), site.url).toString();
  const posted = await fetch(url, { method: "POST", body: form, redirect: "manual" });
  const location = posted.headers.get("location");
  assert.ok(location, `the step redirects (HTTP ${posted.status}): ${await posted.text()}`);
  return open(browser, new URL(location, url).toString());
}

function staged(handed: HandedJob, id: string): { name: string; path: string } | undefined {
  return handed.staging?.documents.find((d) => d.id === id);
}

/**
 * Walks the Easy Apply modal of the job up to its review step, as the agent does: opens
 * it with the posting's Easy Apply button, fills the contact step, uploads the staged CV
 * (and letter, where the modal asks) or picks the CV LinkedIn keeps (`stored`), and
 * answers the screening questions after resolve_questions. Returns false when it flagged
 * the job for a question nothing answers.
 */
async function walk(browser: AgentBrowser, handed: HandedJob, opts: { stored?: boolean } = {}): Promise<boolean> {
  assert.ok(handed.job);
  const jobId = handed.job.id;
  const p = posting(new URL(handed.job.applyUrl).pathname.split("/").at(-2) ?? "");
  // The Easy Apply button.
  const refs = await snapshot(browser, [{ role: "button", name: `Easy Apply to ${p.title} at ${p.company}` }]);
  assert.doesNotMatch(await browser.call("browser_click", { element: "Easy Apply", ref: refs.get(`Easy Apply to ${p.title} at ${p.company}`) }), /Refused/);
  const href = /data-apply="easy-apply" data-href="([^"]+)"/.exec(browser.fake.html)?.[1];
  assert.ok(href, "the posting has an Easy Apply button");
  await open(browser, new URL(href.replaceAll("&amp;", "&"), site.url).toString());
  assert.match(browser.fake.html, /data-easy-apply-step="contact"/);

  // Contact: the profile's prefilled email is replaced by the personal field's.
  const contact = await snapshot(browser, modalElements(p.company, [
    { role: "textbox", name: "Email address" },
    { role: "textbox", name: "Mobile phone number" },
    { role: "button", name: "Next" },
  ]));
  assert.doesNotMatch(await browser.call("browser_type", { element: "Email address", ref: contact.get("Email address"), text: "applicant@example.test" }), /Refused/);
  const form = new FormData();
  for (const [k, v] of Object.entries({ first_name: "Harsh", last_name: "Virani", email: "applicant@example.test", phone: "+49 000 000000" })) form.set(k, v);
  await postStep(browser, form);

  // Résumé: the job's own staged CV, never the one LinkedIn keeps.
  assert.match(browser.fake.html, /data-easy-apply-step="resume"/);
  await snapshot(browser, modalElements(p.company, [
    { role: "radio", name: `${LINKEDIN_STORED_CV} (last used)` },
    { role: "button", name: "Upload resume" },
    { role: "button", name: "Next" },
  ]));
  const cv = staged(handed, "cv");
  const letter = staged(handed, "cover-letter");
  assert.ok(cv, "the CV is staged");
  const resume = new FormData();
  if (opts.stored) {
    resume.set("stored_resume", LINKEDIN_STORED_CV);
  } else {
    assert.doesNotMatch(await browser.call("browser_file_upload", { paths: [cv.path] }), /Refused/);
    resume.set("resume", await openAsBlob(cv.path, { type: "application/pdf" }), cv.name);
    if (letter && /name="cover_letter"/.test(browser.fake.html)) {
      assert.doesNotMatch(await browser.call("browser_file_upload", { paths: [letter.path] }), /Refused/);
      resume.set("cover_letter", await openAsBlob(letter.path, { type: "application/pdf" }), letter.name);
    }
  }
  await postStep(browser, resume);

  // Screening questions: looked up before anything is filled.
  const questions = p.apply.kind === "easy-apply" ? (p.apply.questions ?? []) : [];
  if (questions.length > 0) {
    assert.match(browser.fake.html, /data-easy-apply-step="questions"/);
    const q = await kit.ok("resolve_questions", {
      agent: "browser",
      job_id: jobId,
      questions: questions.map((question) => ({ question, required: true })),
      url: browser.fake.url,
    });
    const write = q["write"] as string[];
    if (write.length > 0) {
      // Nothing the agent was given answers these, so it flags the job with them.
      await kit.ok("flag_job", { agent: "browser", job_id: jobId, kind: "unknown-question", detail: "no fact for the question", url: browser.fake.url, questions: write });
      return false;
    }
    const answers = new FormData();
    (q["answers"] as { answer: string }[]).forEach((a, i) => answers.set(`question_${i + 1}`, a.answer));
    await postStep(browser, answers);
  }
  assert.match(browser.fake.html, /data-easy-apply-step="review"/);
  return true;
}

/** On the review step: ready_to_submit, then the modal's Submit button, the mock site's submission, and record_submission. */
async function submit(browser: AgentBrowser, handed: HandedJob): Promise<Record<string, unknown>> {
  assert.ok(handed.job);
  const p = posting(new URL(handed.job.applyUrl).pathname.split("/").at(-2) ?? "");
  assert.equal((await kit.ok("ready_to_submit", { agent: "browser", job_id: handed.job.id }))["submit"], true);
  const refs = await snapshot(browser, modalElements(p.company, [{ role: "button", name: "Submit application" }]));
  assert.doesNotMatch(await browser.call("browser_click", { element: "Submit application", ref: refs.get("Submit application") }), /Refused/);
  await postStep(browser, new FormData());
  return kit.ok("record_submission", { agent: "browser", job_id: handed.job.id });
}

describe("LinkedIn Easy Apply", () => {
  test("a posting recorded with the URL the agent saw on the configured board is handed out with that URL, the board path not doubled", async (t) => {
    await applyingRun(t, kit, { env: env(t), discover: () => record(["4004"], true, true), jobs: 1 });
    const handed = await next();
    assert.ok(handed.job);
    assert.equal(handed.job.applyUrl, `${site.url}/boards/linkedin/jobs/view/4004/`);
  });

  test("a LinkedIn-only posting is applied to through Easy Apply with the tailored CV, known questions answered and proof recorded", async (t) => {
    const { browser } = await applyingRun(t, kit, { env: env(t), discover: () => record(["4002"]), jobs: 1 });
    const handed = await next();
    assert.ok(handed.job);
    const jobId = handed.job.id;
    const postingUrl = `${site.url}/boards/linkedin/jobs/view/4002/`;
    assert.deepEqual([handed.job.system, handed.job.applyUrl, handed.job.landing?.status, handed.runbook], ["linkedin", postingUrl, "pending", null]);

    // Before classify_landing the posting is read only, Easy Apply included.
    await kit.ok("use_site", { site: "linkedin", action: "view" });
    await open(browser, postingUrl);
    let refs = await snapshot(browser, [{ role: "button", name: "Easy Apply to Working Student AI Engineering at Lindo Analytics GmbH" }]);
    assert.match(await browser.call("browser_click", { element: "Easy Apply", ref: "e10" }), /Refused by the autopilot: an apply button on LinkedIn/);

    const c = await classify(jobId);
    assert.deepEqual([c.kind, c.next, c.state, c.system, c.applyUrl, c.runbook?.system], ["linkedin-easy-apply", "apply", "applying", "linkedin-easy-apply", postingUrl, "linkedin-easy-apply"]);
    assert.deepEqual(c.runbook?.hosts, [], "the runbook covers no host: proof is taken on the posting's own");

    assert.equal(await walk(browser, handed), true);
    const review = reviewPage(browser);

    // Both sides of the guard on the open modal: inside it, yes; outside it, no.
    refs = await snapshot(browser, modalElements("Lindo Analytics GmbH", [{ role: "textbox", name: "Your answer" }, { role: "button", name: "Submit application" }]));
    const inside = refs.get("Your answer");
    assert.doesNotMatch(await browser.call("browser_type", { element: "answer", ref: inside, text: "Yes" }), /Refused/);
    assert.doesNotMatch(await browser.call("browser_fill_form", { fields: [{ name: "answer", type: "textbox", ref: inside, value: "Yes" }] }), /Refused/);
    assert.match(await browser.call("browser_type", { element: "Search", ref: refs.get("Search by title, skill, or company"), text: "AI" }), /outside the Easy Apply modal/);
    assert.match(await browser.call("browser_type", { element: "Write a message", ref: refs.get("Write a message"), text: "Hi" }), /outside the Easy Apply modal/);
    assert.match(
      await browser.call("browser_fill_form", { fields: [{ name: "a", type: "textbox", ref: inside, value: "x" }, { name: "b", type: "textbox", ref: refs.get("Write a message"), value: "x" }] }),
      /outside the Easy Apply modal/,
    );
    assert.match(await browser.call("browser_file_upload", { paths: ["/etc/passwd"] }), /only the job's own staged files/);
    assert.match(await browser.call("browser_press_key", { key: "Enter" }), /key Enter on LinkedIn/);
    assert.match(await browser.call("browser_click", { element: "Submit application", ref: refs.get("Submit application") }), /only after ready_to_submit/);

    // Another posting stays read only, its Easy Apply included.
    await open(browser, `${site.url}/boards/linkedin/jobs/view/4010/`);
    refs = await snapshot(browser, [{ role: "button", name: "Easy Apply to Werkstudent Data Science (m/w/d) at Easy Data Science GmbH" }]);
    assert.match(await browser.call("browser_click", { element: "Easy Apply", ref: "e10" }), /an apply button on LinkedIn/);
    assert.match(await browser.call("browser_navigate", { url: `${site.url}/boards/linkedin/jobs/view/4010/apply/?openSDUIApplyFlow=true` }), /apply flow is opened only for the job you hold/);
    await snapshot(browser, modalElements("Easy Data Science GmbH", [{ role: "textbox", name: "Email address" }]));
    assert.equal(browser.fake.url, `${site.url}/boards/linkedin/jobs/view/4010/`);
    assert.match(await browser.call("browser_type", { element: "Email address", ref: "e12", text: "x" }), /LinkedIn is read only outside the Easy Apply modal of the job being applied to/);
    assert.match(await browser.call("browser_file_upload", { paths: [staged(handed, "cv")?.path] }), /LinkedIn is read only/);
    assert.equal(site.recorder.submissions.length, 0);

    // Back on the held job's review step. (The staged files are deleted once the job is submitted.)
    const cv = staged(handed, "cv");
    assert.ok(cv);
    const cvHash = createHash("sha256").update(readFileSync(cv.path)).digest("hex");
    await open(browser, review);
    const done = await submit(browser, handed);
    assert.deepEqual([done["state"], done["by"]], ["submitted", "url"]);
    assert.match(String((await application(jobId))["submission"] && (done["proof"] as { folder: string }).folder), new RegExp(jobId));
    assert.deepEqual(await linkedinLimits().then((l) => l.applications), { used: 1, cap: 5, remaining: 4 });

    const [sub] = site.recorder.submissions;
    assert.ok(sub);
    assert.deepEqual([sub.flow, sub.job, sub.company], ["linkedin", "4002", "Lindo Analytics GmbH"]);
    assert.equal(sub.fields["stored_resume"], undefined, "LinkedIn's stored CV was not used");
    assert.equal(sub.fields["email"], "applicant@example.test");
    assert.equal(sub.fields["question_1"], "Yes");
    assert.deepEqual([sub.files[0]?.field, sub.files[0]?.filename], ["resume", cv.name]);
    assert.equal(sub.files[0]?.sha256, cvHash, "the tailored CV, byte for byte");
    const letter = staged(handed, "cover-letter");
    assert.ok(letter, "the tailored letter is staged");
    assert.deepEqual([sub.files[1]?.field, sub.files[1]?.filename], ["cover_letter", letter.name], "the letter, where the modal asks for one");
    assert.equal((await kit.jobs()).get(jobId)?.state, "submitted");

    // The job is no longer held: its own posting is read only again.
    await open(browser, `${site.url}/boards/linkedin/jobs/view/4002/apply/?openSDUIApplyFlow=true`);
    await snapshot(browser, modalElements("Lindo Analytics GmbH", [{ role: "textbox", name: "Email address" }]));
    assert.match(await browser.call("browser_type", { element: "Email address", ref: "e12", text: "x" }), /Refused by the autopilot/);
    assert.match(await browser.call("browser_file_upload", { paths: [cv.path] }), /Refused by the autopilot/);
  });

  test("a screening question nothing answers is flagged with its text, and nothing is submitted", async (t) => {
    const { browser } = await applyingRun(t, kit, { env: env(t), discover: () => record(["4004"]), jobs: 1 });
    const handed = await next();
    assert.ok(handed.job);
    await open(browser, handed.job.applyUrl);
    assert.equal((await classify(handed.job.id)).kind, "linkedin-easy-apply");
    assert.equal(await walk(browser, handed), false, "the agent flagged the job");

    const app = await application(handed.job.id);
    const flag = app["flag"] as { kind: string; questions: string[]; url: string };
    assert.equal(flag.kind, "unknown-question");
    assert.deepEqual(flag.questions, [EASY_APPLY_UNKNOWN_QUESTION]);
    assert.match(flag.url, /\/jobs\/view\/4004\/apply\//);
    refused(await kit.h.call("ready_to_submit", { agent: "browser", job_id: handed.job.id }), /no longer applying/);
    // The flagged job is no longer held, so its modal is closed to the agent.
    await snapshot(browser, modalElements("Quanta Labs GmbH", [{ role: "textbox", name: EASY_APPLY_UNKNOWN_QUESTION }]));
    assert.match(await browser.call("browser_type", { element: "answer", ref: "e12", text: "3" }), /Refused by the autopilot/);
    assert.equal(site.recorder.submissions.length, 0);
    assert.equal((await linkedinLimits()).applications.used, 0);
  });

  test("a CV LinkedIn has stored is never submitted: ready_to_submit reads the review step and wants the tailored CV", async (t) => {
    const { browser } = await applyingRun(t, kit, { env: env(t), discover: () => record(["4002"]), jobs: 1 });
    const handed = await next();
    assert.ok(handed.job);
    await open(browser, handed.job.applyUrl);
    await classify(handed.job.id);
    assert.equal(await walk(browser, handed, { stored: true }), true);
    assert.match(browser.fake.html, new RegExp(LINKEDIN_STORED_CV.replaceAll(".", "\\.")));
    const cv = staged(handed, "cv");
    assert.ok(cv);
    refused(await kit.h.call("ready_to_submit", { agent: "browser", job_id: handed.job.id }), new RegExp(`does not show the job's tailored CV ${cv.name.replaceAll(".", "\\.")}`));
    assert.equal((await linkedinLimits()).applications.used, 0, "a refused review counts nothing");
    assert.equal((await application(handed.job.id))["submitClickedAt"], null);

    // Back to the résumé step: the staged CV is uploaded, and the review now shows it.
    const back = reviewPage(browser).replace("step=review", "step=resume");
    await open(browser, back);
    const resume = new FormData();
    resume.set("resume", await openAsBlob(cv.path, { type: "application/pdf" }), cv.name);
    await postStep(browser, resume);
    const answers = new FormData();
    answers.set("question_1", "Yes");
    await postStep(browser, answers);
    const done = await submit(browser, handed);
    assert.equal(done["state"], "submitted");
    assert.equal(site.recorder.submissions[0]?.files[0]?.filename, cv.name);
    assert.equal(site.recorder.submissions[0]?.fields["stored_resume"], undefined);
  });

  test("five Easy Apply applications a night, counted at ready_to_submit: a sixth job waits, released, for the next night", async (t) => {
    const ids = ["4002", "4010", "4011", "4012", "4013", "4014"];
    const { browser } = await applyingRun(t, kit, { env: env(t), discover: () => record(ids), jobs: 6 });
    let submitted = 0;
    let last: HandedJob;
    for (last = await next(); last.job; last = await next()) {
      await kit.ok("use_site", { site: "linkedin", action: "view" });
      await open(browser, last.job.applyUrl);
      assert.equal((await classify(last.job.id)).kind, "linkedin-easy-apply");
      assert.equal(await walk(browser, last), true);
      assert.equal((await submit(browser, last))["state"], "submitted");
      submitted++;
    }
    assert.equal(submitted, 5);
    assert.deepEqual(await linkedinLimits().then((l) => l.applications), { used: 5, cap: 5, remaining: 0 });
    assert.equal(last.deferred.length, 1);
    assert.equal(last.deferred[0]?.site, "linkedin");
    assert.match(last.deferred[0]?.reason ?? "", /linkedin application cap reached: 5 of 5/);
    const jobs = await kit.jobs();
    assert.equal(jobs.get(last.deferred[0]?.id ?? "")?.state, "released", "it carries over to the next night");
    assert.equal([...jobs.values()].filter((j) => j.state === "submitted").length, 5);
    assert.equal(site.recorder.submissions.filter((s) => s.flow === "linkedin").length, 5);
  });

  test("pacing: a second Easy Apply application too soon after the first is refused at ready_to_submit", async (t) => {
    const { browser } = await applyingRun(t, kit, { env: env(t, ""), discover: () => record(["4002", "4010"]), jobs: 2 });
    const outcomes: string[] = [];
    for (let handed = await next(); handed.job; handed = await next()) {
      await open(browser, handed.job.applyUrl);
      await classify(handed.job.id);
      assert.equal(await walk(browser, handed), true);
      const res = await kit.h.call("ready_to_submit", { agent: "browser", job_id: handed.job.id });
      outcomes.push(res.isError ? (/Too soon on linkedin: wait \d+ s more.*between 20 and 60 s/.test(res.text) ? "too soon" : res.text) : "cleared");
      await kit.ok("flag_job", { agent: "browser", job_id: handed.job.id, kind: "error", detail: "test: not submitted" });
    }
    assert.deepEqual(outcomes, ["cleared", "too soon"]);
    assert.equal((await linkedinLimits()).applications.used, 1);
  });

  test("an unusual-activity notice stops LinkedIn for the night at once; the next LinkedIn job waits", async (t) => {
    const { browser } = await applyingRun(t, kit, { env: env(t), discover: () => record(["4002", "4010"]), jobs: 2 });
    const first = await next();
    assert.ok(first.job);
    await browser.show(first.job.applyUrl, "<html><body><h1>We've detected unusual activity from your account</h1><p>Let's do a quick security check.</p></body></html>");
    const c = await classify(first.job.id);
    assert.deepEqual([c.kind, c.state], ["site-warning", "needs-you"]);
    assert.equal(((await application(first.job.id))["flag"] as { kind: string }).kind, "captcha");
    assert.equal((await linkedinLimits()).stopped?.kind, "warning");

    assert.match(await browser.call("browser_navigate", { url: `${site.url}/boards/linkedin/jobs/view/4010/` }), /linkedin is stopped for the night/);
    const second = await next();
    assert.equal(second.job, null);
    assert.equal(second.deferred[0]?.site, "linkedin");
    assert.match(second.deferred[0]?.reason ?? "", /linkedin is stopped for the night/);
    assert.equal(site.recorder.submissions.length, 0);
  });

  test("a CAPTCHA in the modal: flag_job captcha stops LinkedIn for the night, and nothing more is done there", async (t) => {
    const { browser } = await applyingRun(t, kit, { env: env(t), discover: () => record(["4002", "4010"]), jobs: 2 });
    const first = await next();
    assert.ok(first.job);
    await open(browser, first.job.applyUrl);
    await classify(first.job.id);
    const modal = `${site.url}/boards/linkedin/jobs/view/${first.job.applyUrl.split("/").at(-2) ?? ""}/apply/?openSDUIApplyFlow=true`;
    await open(browser, modal);
    const flagged = await kit.ok("flag_job", { agent: "browser", job_id: first.job.id, kind: "captcha", detail: "security check in the Easy Apply modal", url: modal });
    assert.match(String((flagged["application"] as { flag: { detail: string } }).flag.detail), /linkedin is stopped for the night/);
    assert.equal((await linkedinLimits()).stopped?.kind, "verification");
    assert.match(await browser.call("browser_click", { element: "Next", ref: "e10" }), /linkedin is stopped for the night/);
    const second = await next();
    assert.equal(second.job, null);
    assert.match(second.deferred[0]?.reason ?? "", /linkedin is stopped for the night/);
  });

  test("a LinkedIn posting that links to the company's website is applied to there, not through Easy Apply", async (t) => {
    // Recorded without its company link, so the posting itself is handed out and read on screen.
    const { browser } = await applyingRun(t, kit, { env: env(t), discover: () => record(["4001"], false), jobs: 1 });
    const handed = await next();
    assert.ok(handed.job);
    assert.equal(handed.job.system, "linkedin");
    await open(browser, handed.job.applyUrl);
    refused(await kit.h.call("classify_landing", { agent: "browser", job_id: handed.job.id }), /links to the company's own application page, which is preferred/);
    // The agent follows "Apply on company website" (the mock Greenhouse page stands in for it).
    await open(browser, `${site.url}/greenhouse/mockco/jobs/1001`);
    const c = await classify(handed.job.id);
    assert.deepEqual([c.kind, c.system], ["runbook", "greenhouse"]);
    assert.equal((await kit.ok("ready_to_submit", { agent: "browser", job_id: handed.job.id }))["submit"], true);
    assert.equal((await linkedinLimits()).applications.used, 0, "an application on the company's page counts nothing on LinkedIn");
  });

  test("with a real Playwright MCP 0.0.84 snapshot, fields inside the modal can be filled by target and anything outside is refused", async (t) => {
    // test/fixtures/playwright/easy-apply-contact.md is browser_snapshot's answer from Playwright MCP 0.0.84 on the mock
    // site's Easy Apply contact step; 0.0.84 names the element an action is on `target`, not `ref`.
    const { browser } = await applyingRun(t, kit, { env: env(t), discover: () => record(["4002"]), jobs: 1 });
    const handed = await next();
    assert.ok(handed.job);
    await kit.ok("use_site", { site: "linkedin", action: "view" });
    await open(browser, handed.job.applyUrl);
    await classify(handed.job.id);
    const apply = await open(browser, `${site.url}/boards/linkedin/jobs/view/4002/apply/?openSDUIApplyFlow=true`);
    browser.fake.snapshotText = readFileSync(join(import.meta.dirname, "fixtures/playwright/easy-apply-contact.md"), "utf8").replaceAll("http://MOCK_SITE", site.url);
    await browser.call("browser_snapshot");
    assert.equal(browser.fake.url, apply);

    // e20 is the dialog's "Mobile phone number *", e14 its "First name *"; e9 is the posting's Easy Apply button, outside the dialog.
    assert.doesNotMatch(await browser.call("browser_type", { element: "Mobile phone number", target: "e20", text: "+49 000 000000" }), /Refused/);
    assert.doesNotMatch(await browser.call("browser_fill_form", { fields: [{ name: "First name", type: "textbox", target: "e14", value: "Harsh" }] }), /Refused/);
    assert.match(await browser.call("browser_type", { element: "Easy Apply", target: "e9", text: "x" }), /outside the Easy Apply modal/);
    assert.match(await browser.call("browser_type", { element: "First name", target: "#first_name", text: "x" }), /outside the Easy Apply modal/);
  });

  test("Submit in the modal stays shut until ready_to_submit, however the agent points at it", async (t) => {
    const { browser } = await applyingRun(t, kit, { env: env(t), discover: () => record(["4002"]), jobs: 1 });
    const handed = await next();
    assert.ok(handed.job);
    await kit.ok("use_site", { site: "linkedin", action: "view" });
    await open(browser, handed.job.applyUrl);
    await classify(handed.job.id);
    await open(browser, `${site.url}/boards/linkedin/jobs/view/4002/apply/?openSDUIApplyFlow=true`);
    browser.fake.tree = `- main [ref=e1]:
  - dialog "Apply to Lindo Analytics GmbH" [ref=e10]:
    - textbox "Mobile phone number" [ref=e12]
    - 'button "Submit application: final step" [ref=e11]'
    - button [ref=e13]:
      - generic [ref=e14]: Submit application
    - button [ref=e15]`;
    for (const args of [
      { target: "button[aria-label='Submit application']" },
      { target: ".footer button", element: "Next" },
      { target: "e11" },
      { target: "e13", element: "Next" },
      { target: "e14" },
      { target: "e10" },
      { target: "e15" },
      { target: "e99", element: "Easy Apply" },
    ]) {
      assert.match(await browser.call("browser_click", args), /Refused/, JSON.stringify(args));
    }
    await browser.call("browser_find", { text: "Requirements" });
    assert.match(await browser.call("browser_click", { target: "e11" }), /Refused/, "after browser_find");
    for (const args of [{ submit: true, text: "+49 000" }, { slowly: true, text: "+49 000\n" }]) {
      assert.match(await browser.call("browser_type", { target: "e12", ...args }), /Refused/, "Enter submits the form");
    }
    for (const args of [{ target: "e11", slowly: true, text: "a b" }, { target: "e12", slowly: true, text: "\t\t " }, { target: "e14", text: "x" }]) {
      assert.match(await browser.call("browser_type", args), /Refused/, "keys typed on or tabbed to a button press it");
    }
    assert.match(await browser.call("browser_fill_form", { fields: [{ name: "x", type: "checkbox", target: "e11", value: "true" }] }), /Refused/, "a button is no field");
    assert.match(await browser.call("browser_click", { target: "e12", doubleClick: true }), /Refused/, "a second click lands on the next step");
    assert.deepEqual([browser.fake.clicked, browser.fake.typed], [[], []]);
  });
});

/** The review step's URL of the draft the agent's tab last showed in the modal. */
function reviewPage(browser: AgentBrowser): string {
  const action = /<form method="post" action="([^"]+)"/.exec(browser.fake.html)?.[1];
  assert.ok(action, "a modal step is open");
  return new URL(action.replaceAll("&amp;", "&"), site.url).toString();
}
