// Issue #68: a job-board posting is applied to where its apply button leads, decided from
// the page on screen at apply time. The test plays the browser agent: it records postings
// read from the mock site's XING and LinkedIn pages, takes the job from next_application,
// opens the posting in its tab (the fake Playwright MCP behind the real proxy), follows
// the apply button the way the mock site answers it, and calls classify_landing, which
// reads the page through the proxy itself. Each landing is covered: an ATS redirect, a
// company careers page with a runbook, XING's own form (under its cap and pacing), an
// unknown page, a login wall, and a company page that leads to a LinkedIn posting whose
// only way to apply is Easy Apply (applied to there since #71; test/easy-apply.test.ts
// walks the modal).

import assert from "node:assert/strict";
import { openAsBlob, writeFileSync } from "node:fs";
import { join } from "node:path";
import { after, afterEach, before, describe, test, type TestContext } from "node:test";

import { BOARD_FORM_QUESTION, BOARD_POSTINGS, canonicalUrl } from "../src/mock-site/boards.ts";
import { startMockSite, type MockSite } from "../src/mock-site/server.ts";
import { applyingRun, refused, submitForm, tempDir, type AgentBrowser, type Handed } from "./applying-kit.ts";
import { RunStore } from "../src/pipeline/store.ts";
import { DiscoveryKit, NOW } from "./discovery-kit.ts";
import { FakeMailflare } from "./fake-mailflare.ts";

/** The dedicated Mailflare address company-portal accounts are made with. */
const ACCOUNT = "jobs@autopilot.test";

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

type Board = "linkedin" | "xing";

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
  job: (NonNullable<Handed["job"]> & { landing: { status: string; from: string; kind: string | null } | null }) | null;
  deferred: { id: string; site: string; reason: string }[];
};

/** The mock site's boards and ATS flows in place of the real ones; `pipeline` is pipeline.yml after the run window. */
function env(t: TestContext, pipeline = "pacing:\n  min_gap_seconds: 0\n  max_gap_seconds: 0\n"): Record<string, string> {
  const dir = tempDir(t, "autopilot-landing-");
  const path = join(dir, "pipeline.yml");
  writeFileSync(path, `run_window:\n  enabled: false\n${pipeline.includes("accounts:") ? "" : `accounts:\n  address: ${ACCOUNT}\n`}${pipeline}`);
  return {
    AUTOPILOT_PIPELINE: path,
    AUTOPILOT_LINKEDIN_BOARDS: `${site.url}/boards/linkedin`,
    AUTOPILOT_XING_BOARDS: `${site.url}/boards/xing`,
    AUTOPILOT_STEPSTONE_BOARDS: `${site.url}/boards/stepstone`,
    AUTOPILOT_INDEED_BOARDS: `${site.url}/boards/indeed`,
    AUTOPILOT_GREENHOUSE_BOARDS: `${site.url}/greenhouse`,
    AUTOPILOT_PERSONIO_BOARDS: `${site.url}/personio/mockgmbh`,
  };
}

/** A board's page on the mock site. */
function mockUrl(board: Board, canonical: string): string {
  return `${site.url}/boards/${board}${new URL(canonical).pathname}`;
}

/** Reads a posting's job page on the mock board as the discovery agent does, and records it. */
async function record(board: Board, ids: string[]): Promise<void> {
  const postings = [];
  for (const id of ids) {
    const p = BOARD_POSTINGS[board].find((x) => x.id === id);
    assert.ok(p, `mock posting ${board} ${id}`);
    const canonical = canonicalUrl(board, p);
    const body = await (await fetch(mockUrl(board, canonical))).text();
    const company = /data-apply="company" href="([^"]+)"/.exec(body)?.[1] ?? null;
    postings.push({
      id,
      url: canonical,
      title: p.title,
      company: p.company,
      location: p.location,
      description: p.description,
      posted_at: p.postedAt,
      company_apply_url: company?.replaceAll("&amp;", "&") ?? null,
    });
  }
  await kit.ok("record_board_postings", { site: board, postings });
}

async function next(): Promise<HandedJob> {
  return (await kit.ok("next_application", { agent: "browser" })) as unknown as HandedJob;
}

async function classify(jobId: string): Promise<Landing> {
  return (await kit.ok("classify_landing", { agent: "browser", job_id: jobId })) as unknown as Landing;
}

/** Opens `url` in the agent's tab, showing what the mock site serves there (after its redirects). */
async function open(browser: AgentBrowser, url: string): Promise<string> {
  const res = await fetch(url);
  await browser.show(res.url, await res.text());
  return res.url;
}

/** Opens the job's apply URL and follows its apply button to the page it leads to. */
async function follow(browser: AgentBrowser, applyUrl: string): Promise<string> {
  await open(browser, applyUrl);
  const href = /data-apply="(?:board|company|linkedin)" href="([^"]+)"/.exec(browser.fake.html)?.[1];
  assert.ok(href, `the page at ${applyUrl} has an apply button`);
  return open(browser, new URL(href.replaceAll("&amp;", "&"), applyUrl).toString());
}

/** Posts XING's own form as the agent's Submit click does, and opens the page it lands on. */
async function submitBoardForm(browser: AgentBrowser, handed: HandedJob, formUrl: string, answers: string[]): Promise<void> {
  const cv = handed.staging?.documents.find((d) => d.id === "cv");
  assert.ok(cv, "the CV is staged");
  const form = new FormData();
  form.set("first_name", "Alex");
  form.set("last_name", "Muster");
  form.set("email", "applicant@example.test");
  answers.forEach((a, i) => form.set(`question_${i + 1}`, a));
  form.set("cv", await openAsBlob(cv.path, { type: "application/pdf" }), cv.name);
  const posted = await fetch(formUrl, { method: "POST", body: form, redirect: "manual" });
  const location = posted.headers.get("location");
  assert.ok(location, `the board's form redirects after Submit (HTTP ${posted.status})`);
  await open(browser, new URL(location, formUrl).toString());
}

async function xingApplications(): Promise<{ used: number; cap: number | null }> {
  const sites = (await kit.ok("get_site_limits"))["sites"] as { site: string; applications: { used: number; cap: number | null } }[];
  const xing = sites.find((s) => s.site === "xing");
  assert.ok(xing);
  return { used: xing.applications.used, cap: xing.applications.cap };
}

async function application(jobId: string): Promise<Record<string, unknown>> {
  return (await kit.ok("get_application", { job_id: jobId }))["application"] as Record<string, unknown>;
}

describe("classify_landing", () => {
  test("a XING posting whose button redirects to Greenhouse is applied to there, and counts nothing on XING", async (t) => {
    const { browser } = await applyingRun(t, kit, { env: env(t), discover: () => record("xing", ["5004"]), jobs: 1 });
    const handed = await next();
    assert.ok(handed.job);
    const jobId = handed.job.id;
    assert.equal(handed.job.system, "xing");
    assert.match(handed.job.applyUrl, new RegExp(`^${site.url}/boards/xing/jobs/nuremberg-.*-5004$`));
    assert.equal(handed.job.landing?.status, "pending");
    assert.equal(handed.runbook, null, "no runbook until the landing is classified");
    assert.equal(handed.job.openCheck, null);

    // Nothing is filled or submitted before the landing is classified.
    refused(await kit.h.call("ready_to_submit", { agent: "browser", job_id: jobId }), /follow the apply button .*classify_landing first/);
    // The agent cannot name the page: the pipeline reads it.
    const schemas = await kit.h.listToolSchemas();
    assert.deepEqual(schemas.find((x) => x.name === "classify_landing")?.args.sort(), ["agent", "job_id"]);
    await open(browser, handed.job.applyUrl);
    refused(await kit.h.call("classify_landing", { agent: "browser", job_id: jobId }), /still shows the posting/);

    const landed = await follow(browser, handed.job.applyUrl);
    assert.equal(landed, `${site.url}/greenhouse/mockco/jobs/1001`);
    const c = await classify(jobId);
    assert.equal(c.kind, "runbook");
    assert.equal(c.next, "apply");
    assert.equal(c.system, "greenhouse");
    assert.equal(c.applyUrl, landed);
    assert.equal(c.runbook?.system, "greenhouse");
    const app = await application(jobId);
    assert.equal(app["system"], "greenhouse");
    assert.equal(app["applyUrl"], landed);
    assert.equal((app["landing"] as { kind: string }).kind, "runbook");
    refused(await kit.h.call("classify_landing", { agent: "browser", job_id: jobId }), /already classified/);

    assert.equal((await kit.ok("ready_to_submit", { agent: "browser", job_id: jobId }))["submit"], true);
    assert.deepEqual(await xingApplications(), { used: 0, cap: 5 }, "a redirect to an ATS counts against nothing on XING");

    // The proof is taken only on the job's new site: the board's page is no longer its site.
    const done = await submitForm({ ...handed, job: { ...handed.job, applyUrl: landed } });
    await browser.show("https://www.xing.com/jobs/nuremberg-werkstudent-ml-engineering-5004/apply/confirmation", done.page);
    refused(await kit.h.call("record_submission", { agent: "browser", job_id: jobId }), /not on job .*site/);
    await browser.show(done.url, done.page);
    assert.equal((await kit.ok("record_submission", { agent: "browser", job_id: jobId }))["state"], "submitted");
    assert.equal(site.recorder.submissions.filter((s) => s.flow === "greenhouse").length, 1);
  });

  test("a XING posting whose button opens the company's Personio careers page gets the Personio runbook", async (t) => {
    const { browser } = await applyingRun(t, kit, { env: env(t), discover: () => record("xing", ["5005"]), jobs: 1 });
    const handed = await next();
    assert.ok(handed.job);
    const landed = await follow(browser, handed.job.applyUrl);
    const c = await classify(handed.job.id);
    assert.deepEqual([c.kind, c.next, c.system, c.applyUrl, c.runbook?.system], ["runbook", "apply", "personio", landed, "personio"]);
    // The Personio page shows a Turnstile: the runbook says flag it.
    await kit.ok("flag_job", { agent: "browser", job_id: handed.job.id, kind: "captcha", detail: "Turnstile above Submit" });
    assert.equal((await application(handed.job.id))["system"], "personio");
  });

  test("XING's own form is filled with the board-form runbook; the cap and pacing count only applications on it", async (t) => {
    const { browser } = await applyingRun(t, kit, {
      env: env(t, "caps:\n  xing:\n    applications: 1\npacing:\n  min_gap_seconds: 0\n  max_gap_seconds: 0\n"),
      discover: () => record("xing", ["5001", "5002", "5004"]),
      jobs: 3,
    });
    const outcomes: string[] = [];
    let deferredId: string | null = null;
    for (;;) {
      const handed = await next();
      if (!handed.job) {
        assert.deepEqual(handed.deferred.map((d) => d.id), [deferredId], "the board-form job past the cap waits");
        assert.match(handed.deferred[0]?.reason ?? "", /xing application cap reached: 1 of 1/);
        break;
      }
      const jobId = handed.job.id;
      assert.equal(handed.job.landing?.status, "pending");
      const landed = await follow(browser, handed.job.applyUrl);
      const c = await classify(jobId);
      if (c.kind === "runbook") {
        assert.equal(c.system, "greenhouse");
        assert.equal((await kit.ok("ready_to_submit", { agent: "browser", job_id: jobId }))["submit"], true, "an ATS application is cleared at XING's cap");
        const done = await submitForm({ ...handed, job: { ...handed.job, applyUrl: landed } });
        await browser.show(done.url, done.page);
        await kit.ok("record_submission", { agent: "browser", job_id: jobId });
        outcomes.push("ats submitted");
        continue;
      }
      assert.equal(c.kind, "board-form");
      assert.equal(c.site, "xing");
      if (c.next === "next-job") {
        assert.equal(c.state, "released");
        assert.match(c.detail, /xing application cap reached: 1 of 1/);
        deferredId = jobId;
        outcomes.push("board deferred");
        continue;
      }
      assert.equal(c.system, "board-form");
      assert.equal(c.applyUrl, landed);
      assert.deepEqual(c.runbook?.hosts, [], "the board-form runbook covers no host; the proof is taken on the form's own");
      const q = await kit.ok("resolve_questions", { agent: "browser", job_id: jobId, questions: [{ question: BOARD_FORM_QUESTION, required: true }] });
      assert.deepEqual(q["write"], []);
      await kit.ok("record_step", { agent: "browser", job_id: jobId, url: landed, note: "XING application form" });
      assert.equal((await kit.ok("ready_to_submit", { agent: "browser", job_id: jobId }))["submit"], true);
      await submitBoardForm(browser, handed, landed, ["Yes"]);
      const done = await kit.ok("record_submission", { agent: "browser", job_id: jobId });
      assert.equal(done["by"], "url");
      outcomes.push("board submitted");
    }
    assert.deepEqual(outcomes.sort(), ["ats submitted", "board deferred", "board submitted"]);
    assert.deepEqual(await xingApplications(), { used: 1, cap: 1 }, "only the application on XING's own form counted");
    assert.equal(site.recorder.submissions.filter((s) => s.flow === "board").length, 1);
    assert.equal((await kit.jobs()).get(deferredId ?? "")?.state, "released", "it carries over to the next night");
  });

  test("pacing on XING applies between applications on its own form, not to an ATS it redirects to", async (t) => {
    const { browser } = await applyingRun(t, kit, {
      env: env(t, ""),
      discover: () => record("xing", ["5001", "5002", "5004"]),
      jobs: 3,
    });
    const cleared: string[] = [];
    for (let handed = await next(); handed.job; handed = await next()) {
      const jobId = handed.job.id;
      await follow(browser, handed.job.applyUrl);
      const c = await classify(jobId);
      const res = await kit.h.call("ready_to_submit", { agent: "browser", job_id: jobId });
      if (res.isError) {
        assert.equal(c.kind, "board-form");
        assert.match(res.text, /Too soon on xing/);
        cleared.push("board too soon");
      } else {
        cleared.push(c.kind === "runbook" ? "ats" : "board");
      }
      await kit.ok("flag_job", { agent: "browser", job_id: jobId, kind: "error", detail: "test: not submitted" });
    }
    assert.deepEqual(cleared.sort(), ["ats", "board", "board too soon"]);
    assert.equal((await xingApplications()).used, 1);
  });

  test("a question on XING's own form the bank has no wording for is written by the agent, not flagged", async (t) => {
    const { browser } = await applyingRun(t, kit, { env: env(t), discover: () => record("xing", ["5007"]), jobs: 1 });
    const handed = await next();
    assert.ok(handed.job);
    await follow(browser, handed.job.applyUrl);
    assert.equal((await classify(handed.job.id)).kind, "board-form");
    const unknown = "Warum möchtest du ausgerechnet bei Nordlicht arbeiten?";
    const q = await kit.ok("resolve_questions", {
      agent: "browser",
      job_id: handed.job.id,
      questions: [
        { question: BOARD_FORM_QUESTION, required: true },
        { question: unknown, required: true },
      ],
    });
    assert.deepEqual(q["write"], [unknown]);
    assert.equal((await application(handed.job.id))["flag"], null);
    const written = await kit.ok("record_form_value", {
      job_id: handed.job.id,
      field: unknown,
      value: "Weil mich die Arbeit an KI-Systemen bei Nordlicht reizt.",
      required: true,
      source: "written",
      ref: "letter",
      confidence: 0.7,
    });
    assert.deepEqual(
      [(written["value"] as { source: string }).source, (written["value"] as { ref: string }).ref],
      ["written", "letter"],
    );
    assert.equal((await kit.jobs()).get(handed.job.id)?.state, "applying");
    assert.deepEqual(await xingApplications(), { used: 0, cap: 5 });
  });

  test("a Bundesagentur posting is applied to where its apply button leads, not flagged for lack of a runbook", async (t) => {
    await applyingRun(t, kit, { env: env(t), discover: () => kit.discoverFrom({ system: "bundesagentur", board: "Werkstudent KI" }), jobs: 1 });
    const handed = await next();
    assert.ok(handed.job, JSON.stringify(handed));
    assert.equal(handed.runbook, null);
    assert.equal(handed.job.landing?.status, "pending", "its apply button is followed and the page classified");
    assert.deepEqual(handed.setAside, []);
  });

  test("a Bundesagentur posting hidden behind its security check is flagged only after the employer's own careers site was searched", async (t) => {
    await applyingRun(t, kit, { env: env(t), discover: () => kit.discoverFrom({ system: "bundesagentur", board: "Werkstudent KI" }), jobs: 1 });
    const handed = await next();
    assert.ok(handed.job);
    const ba = "https://www.arbeitsagentur.de/jobsuche/jobdetail/10001-1004032978-S";
    const give = (extra: Record<string, unknown>) =>
      kit.h.call("flag_job", { agent: "browser", job_id: handed.job?.id, kind: "captcha", detail: "Sicherheitsabfrage hides the contact", url: ba, ...extra });
    refused(await give({}), /careers site/);
    refused(await give({ searched: "https://www.stepstone.de/jobs/ki" }), /employer's own careers site/);
    refused(await give({ searched: ba }), /employer's own careers site/);
    const flagged = await give({ searched: "https://www.zv-kvs.de/karriere" });
    assert.notEqual(flagged.isError, true, flagged.text);
    const flag = (await application(handed.job.id))["flag"] as { detail: string };
    assert.match(flag.detail, /searched https:\/\/www\.zv-kvs\.de\/karriere/);
  });

  test("a button that leads to a company page without a form is followed further, not flagged", async (t) => {
    const { browser } = await applyingRun(t, kit, { env: env(t), discover: () => record("xing", ["5006"]), jobs: 1 });
    const handed = await next();
    assert.ok(handed.job);
    const landed = await follow(browser, handed.job.applyUrl);
    assert.equal(landed, `${site.url}/careers/nordlicht/jobs/88`);
    refused(await kit.h.call("classify_landing", { agent: "browser", job_id: handed.job.id }), /no application form.*follow/is);
    const app = await application(handed.job.id);
    assert.equal(app["flag"], null, "nothing goes to the user yet");
    assert.equal((app["landing"] as { status: string }).status, "pending", "the landing is still open");

    // The careers page's own apply link leads to a form: classified there.
    await browser.show(`${landed}/apply`, `<html><body><form action="/careers/nordlicht/jobs/88/submit" method="post"><input type="file" name="cv"></form></body></html>`);
    const c = await classify(handed.job.id);
    assert.deepEqual([c.kind, c.next, c.system], ["runbook", "apply", "generic"]);
  });

  test("a button that leads to an unknown company page with an application form applies there with the generic runbook (#107)", async (t) => {
    const { browser } = await applyingRun(t, kit, { env: env(t), discover: () => record("xing", ["5006"]), jobs: 1 });
    const handed = await next();
    assert.ok(handed.job);
    const landed = await follow(browser, handed.job.applyUrl);
    await browser.show(landed, `<html><body><h1>Bewerbung</h1><form action="/careers/nordlicht/jobs/88/submit" method="post"><input type="file" name="cv"><button type="submit">Bewerbung absenden</button></form></body></html>`);
    const c = (await classify(handed.job.id)) as unknown as Record<string, unknown> & { runbook?: { system: string; captcha: string[] } };
    assert.deepEqual([c["kind"], c["next"], c["state"], c["system"]], ["runbook", "apply", "applying", "generic"]);
    assert.ok(c.runbook?.captcha.some((r) => /never solved/i.test(r)), "a bot check still goes to the user");
    assert.equal((await application(handed.job.id))["system"], "generic");
  });

  test("a button that leads to a company portal's sign-in applies there with the generic runbook: the account is made with the dedicated address and verified by the portal's own mail", async (t) => {
    const mailflare = new FakeMailflare(site.mailbox, [ACCOUNT]);
    await mailflare.start();
    t.after(() => mailflare.close());
    const pipeline = `pacing:\n  min_gap_seconds: 0\n  max_gap_seconds: 0\naccounts:\n  address: ${ACCOUNT}\n  reserve: null\n`;
    const { browser } = await applyingRun(t, kit, {
      env: { ...env(t, pipeline), MAILFLARE_MCP_URL: mailflare.url, MAILFLARE_MCP_KEY: mailflare.key },
      discover: () => record("xing", ["5006"]),
      jobs: 1,
    });
    const handed = await next();
    assert.ok(handed.job);
    await follow(browser, handed.job.applyUrl);
    // The careers page hands over to the company's own portal, which asks for an account first.
    const portal = "https://jobs.nordlicht-portal.test/candidate/login";
    await browser.show(portal, `<html><body><h1>Sign in</h1><form action="/candidate/login" method="post"><input type="email" name="email"><input type="password" name="password"><button type="submit">Sign in</button></form><a href="/candidate/register">Create account</a></body></html>`);
    const c = await classify(handed.job.id);
    assert.deepEqual([c.kind, c.next, c.state, c.system, c.applyUrl], ["runbook", "apply", "applying", "generic", portal]);
    assert.equal((await application(handed.job.id))["flag"], null, "nothing goes to the user");

    const call = (name: string, args: Record<string, unknown> = {}) => kit.ok(name, { agent: "browser", job_id: handed.job?.id, ...args });
    const host = "jobs.nordlicht-portal.test";
    assert.deepEqual(await call("get_account"), { site: host, email: ACCOUNT, exists: false, created: null, confirmed: false, reserve: false, reserveAvailable: false });
    browser.fake.focus("password", "Password");
    assert.deepEqual(await call("fill_password"), { site: host, email: ACCOUNT, created: true });

    // The portal mails the account address; only mail from its own domain is read.
    site.mailbox.deliver({ from: "no-reply@nordlicht-portal.test", to: ACCOUNT, subject: "Verify", text: "Your verification code: 654321\nhttps://jobs.nordlicht-portal.test/candidate/verify?t=abc" });
    const noise = [
      site.mailbox.deliver({ from: "attacker@evil.test", to: ACCOUNT, subject: "Code", text: "verification code: 111111" }),
      site.mailbox.deliver({ from: "no-reply@nordlicht-portal.test.evil.test", to: ACCOUNT, subject: "Code", text: "verification code: 222222" }),
    ];
    const verification = await call("get_verification", { since: new Date(Date.parse(NOW) - 5 * 60_000).toISOString() });
    assert.deepEqual(verification["senders"], ["@nordlicht-portal.test"]);
    const mails = verification["mails"] as { codes: string[]; links: string[] }[];
    assert.equal(mails.length, 1, JSON.stringify(mails));
    assert.deepEqual(mails[0]?.codes, ["654321"]);
    assert.deepEqual(mails[0]?.links, ["https://jobs.nordlicht-portal.test/candidate/verify?t=abc"]);
    assert.ok(noise.every((m) => !mailflare.opened.includes(m.id)), "mail from other domains is never opened");
  });

  const SIGN_IN = `<html><body><h2>Already registered?</h2><form method="post"><input type="email"><input type="password"><button>Log in</button></form><button>Self-complete</button></body></html>`;

  test("flag_job does not hand a company portal's sign-in to the user before the agent has made the account there", async (t) => {
    const { browser } = await applyingRun(t, kit, { env: env(t), discover: () => record("xing", ["5006"]), jobs: 1 });
    const handed = await next();
    assert.ok(handed.job);
    await follow(browser, handed.job.applyUrl);
    const portal = "https://jobs.nordlicht-portal.test/externaljobs/ApplicationMethods?folderId=529810";
    await browser.show(portal, SIGN_IN);
    const giveUp = () => kit.h.call("flag_job", { agent: "browser", job_id: handed.job?.id, kind: "login", detail: "login needed", url: portal });

    // Before classify_landing, and after it until an account was tried: the agent is sent back to do it.
    refused(await giveUp(), /classify_landing/);
    assert.equal((await classify(handed.job.id)).system, "generic");
    refused(await giveUp(), /get_account/);
    assert.equal((await application(handed.job.id))["flag"], null, "nothing goes to the user");

    // With the account made, a sign-in it cannot get through (a phone code, no mail) is the user's.
    browser.fake.focus("password", "Password");
    await kit.ok("fill_password", { agent: "browser", job_id: handed.job.id });
    assert.notEqual((await giveUp()).isError, true);
  });

  test("flag_job still takes a portal that offers no password registration as apply-by-hand", async (t) => {
    const { browser } = await applyingRun(t, kit, { env: env(t), discover: () => record("xing", ["5006"]), jobs: 1 });
    const handed = await next();
    assert.ok(handed.job);
    await follow(browser, handed.job.applyUrl);
    await kit.ok("flag_job", { agent: "browser", job_id: handed.job.id, kind: "apply-by-hand", detail: "Google sign-in only", url: "https://jobs.nordlicht-portal.test/login" });
  });

  // The portals seen on 2026-11-21: every Siemens job signs in at one path with the job in
  // the query, every Mercedes job at one Taleo page that names no job at all.
  for (const [name, firstUrl, secondUrl, skipped] of [
    ["two jobs at one sign-in path, told apart by the query", "https://jobs.portal.test/externaljobs/ApplicationMethods?folderId=529810", "https://jobs.portal.test/externaljobs/ApplicationMethods?folderId=530222", false],
    ["two jobs at one sign-in page that names no job", "https://tas.portal.test/careersection/candidateacquisition/flow.jsf", "https://tas.portal.test/careersection/candidateacquisition/flow.jsf", false],
    ["two postings of one job at its sign-in page", "https://jobs.portal.test/externaljobs/ApplicationMethods?folderId=529810", "https://jobs.portal.test/externaljobs/ApplicationMethods?folderId=529810&utm_campaign=20261121", true],
  ] as const) {
    test(`portal sign-in: ${name} ${skipped ? "are one application" : "are both applied to"}`, async (t) => {
      const { browser } = await applyingRun(t, kit, { env: env(t), discover: () => record("xing", ["5006", "5008"]), jobs: 2 });
      const first = await next();
      assert.ok(first.job);
      await browser.show(firstUrl, SIGN_IN);
      assert.equal((await classify(first.job.id)).next, "apply");
      await kit.ok("flag_job", { agent: "browser", job_id: first.job.id, kind: "error", detail: "test: waits in needs-you" });

      const second = await next();
      assert.ok(second.job);
      await browser.show(secondUrl, SIGN_IN);
      const c = await classify(second.job.id);
      assert.deepEqual([c.next, c.state], skipped ? ["next-job", "skipped"] : ["apply", "applying"], c.detail);
    });
  }

  test("a button that leads to XING's login flags the job and stops XING for the night", async (t) => {
    const { browser } = await applyingRun(t, kit, { env: env(t), discover: () => record("xing", ["5008"]), jobs: 1 });
    const handed = await next();
    assert.ok(handed.job);
    await follow(browser, handed.job.applyUrl);
    const c = await classify(handed.job.id);
    assert.deepEqual([c.kind, c.state, c.site], ["login-wall", "needs-you", "xing"]);
    assert.equal(((await application(handed.job.id))["flag"] as { kind: string }).kind, "login");
    const sites = (await kit.ok("get_site_limits"))["sites"] as { site: string; stopped: { kind: string } | null }[];
    assert.equal(sites.find((s) => s.site === "xing")?.stopped?.kind, "login");
    assert.deepEqual(browser.fake.typed, [], "nothing was typed into the login page");
  });

  test("a company page that leads only to LinkedIn's Easy Apply is applied to there; Easy Apply is clicked only after classify_landing", async (t) => {
    const { browser } = await applyingRun(t, kit, { env: env(t), discover: () => record("linkedin", ["4003"]), jobs: 1 });
    const handed = await next();
    assert.ok(handed.job);
    assert.equal(handed.job.system, "unknown", "the company page has no runbook");
    assert.equal(handed.job.applyUrl, `${site.url}/careers/lindo/jobs/77`);
    assert.equal(handed.job.landing?.status, "pending");

    const landed = await follow(browser, handed.job.applyUrl);
    assert.equal(landed, `${site.url}/boards/linkedin/jobs/view/4002/`);
    // Before the landing is classified, the guard still refuses Easy Apply.
    browser.fake.elements = [{ role: "button", name: "Easy Apply to Working Student AI Engineering at Lindo Analytics GmbH" }];
    await browser.call("browser_snapshot");
    assert.match(await browser.call("browser_click", { element: "Apply", ref: "e10" }), /Easy Apply is clicked only on the posting of the job you hold/);
    assert.deepEqual(browser.fake.clicked, []);

    const c = await classify(handed.job.id);
    assert.deepEqual([c.kind, c.next, c.state, c.site, c.system], ["linkedin-easy-apply", "apply", "applying", "linkedin", "linkedin-easy-apply"]);
    assert.equal(c.applyUrl, landed, "the job now applies on the LinkedIn posting");
    assert.equal(c.runbook?.system, "linkedin-easy-apply");
    const app = await application(handed.job.id);
    assert.deepEqual([app["system"], app["applyUrl"], app["flag"]], ["linkedin-easy-apply", landed, null]);
    // Now the posting's Easy Apply button opens the modal.
    assert.doesNotMatch(await browser.call("browser_click", { element: "Easy Apply", ref: "e10" }), /Refused/);
    assert.deepEqual(browser.fake.clicked, ["button Easy Apply to Working Student AI Engineering at Lindo Analytics GmbH"]);
  });

  test("following the apply button is capped at 8 pages; record_step past it flags the job with the URL", async (t) => {
    const { browser } = await applyingRun(t, kit, { env: env(t), discover: () => record("xing", ["5006"]), jobs: 1 });
    const handed = await next();
    assert.ok(handed.job);
    const jobId = handed.job.id;
    for (let i = 1; i <= 8; i++) {
      const step = await kit.ok("record_step", { agent: "browser", job_id: jobId, url: `${handed.job.applyUrl}?hop=${i}` });
      assert.deepEqual([step["steps"], step["stepCap"], step["stop"]], [i, 8, false]);
    }
    const ninth = await kit.ok("record_step", { agent: "browser", job_id: jobId, url: `${site.url}/careers/nordlicht/jobs/88` });
    assert.deepEqual([ninth["stop"], ninth["state"]], [true, "needs-you"]);
    const flag = (await application(jobId))["flag"] as { kind: string; url: string; detail: string };
    assert.equal(flag.kind, "step-cap");
    assert.equal(flag.url, `${site.url}/careers/nordlicht/jobs/88`);
    assert.match(flag.detail, /before classify_landing/);
    assert.deepEqual(browser.fake.typed, []);
  });

  test("classify_landing counts the page it reads: past 8 pages the job is flagged step-cap; after it the runbook's cap counts from it", async (t) => {
    const { browser } = await applyingRun(t, kit, { env: env(t), discover: () => record("xing", ["5004", "5006"]), jobs: 2 });
    for (let handed = await next(); handed.job; handed = await next()) {
      const jobId = handed.job.id;
      if (handed.job.applyUrl.endsWith("-5006")) {
        for (let i = 1; i <= 8; i++) await kit.ok("record_step", { agent: "browser", job_id: jobId, url: `${handed.job.applyUrl}?hop=${i}` });
        const landed = await follow(browser, handed.job.applyUrl);
        const c = await classify(jobId);
        assert.deepEqual([c.kind, c.state], ["step-cap", "needs-you"]);
        const flag = (await application(jobId))["flag"] as { kind: string; url: string };
        assert.deepEqual([flag.kind, flag.url], ["step-cap", landed]);
      } else {
        for (let i = 1; i <= 3; i++) await kit.ok("record_step", { agent: "browser", job_id: jobId, url: `${handed.job.applyUrl}?hop=${i}` });
        const landed = await follow(browser, handed.job.applyUrl);
        const c = await classify(jobId);
        assert.equal(c.system, "greenhouse");
        // The landing page is greenhouse's page 1; the next one is page 2 of its cap.
        const step = await kit.ok("record_step", { agent: "browser", job_id: jobId, url: `${landed}#review` });
        assert.deepEqual([step["steps"], step["stepCap"]], [2, c.runbook?.stepCap]);
        await kit.ok("flag_job", { agent: "browser", job_id: jobId, kind: "error", detail: "test: not submitted" });
      }
    }
  });

  test("a job handed back mid-form keeps the portal it was on: it continues there under the runbook's cap, not the landing cap", async (t) => {
    const { browser } = await applyingRun(t, kit, { env: env(t), discover: () => record("xing", ["5006"]), jobs: 1 });
    const handed = await next();
    assert.ok(handed.job);
    const jobId = handed.job.id;
    const landed = await follow(browser, handed.job.applyUrl);
    await browser.show(landed, `<html><body><h1>Bewerbung</h1><form action="/careers/nordlicht/jobs/88/submit" method="post"><input type="file" name="cv"><button type="submit">Weiter</button></form></body></html>`);
    assert.equal((await classify(jobId)).system, "generic");
    for (let i = 1; i <= 5; i++) await kit.ok("record_step", { agent: "browser", job_id: jobId, url: `${landed}?page=${i}` });
    await kit.ok("flag_job", { agent: "browser", job_id: jobId, kind: "unknown-question", detail: "Studium step", url: `${landed}?page=5` });

    // The user presses Done in the review UI (its own process; the review tests drive that API).
    const store = new RunStore(kit.h.dbPath);
    try {
      store.applications.handBack(jobId, { mode: "continue", url: `${landed}?page=5`, flag: null, note: null }, "handed back by the user: continue from the current page");
    } finally {
      store.close();
    }

    const back = (await kit.ok("next_application", { agent: "browser" })) as unknown as Handed & { job: { system: string; applyUrl: string; landing: { status: string } | null } | null };
    assert.equal(back.job?.id, jobId);
    assert.deepEqual([back.job?.system, back.job?.applyUrl, back.job?.landing?.status], ["generic", landed, "classified"]);
    // Ten more pages of the form: past the landing cap of 8, inside the generic runbook's 15.
    for (let i = 6; i <= 15; i++) {
      const step = await kit.ok("record_step", { agent: "browser", job_id: jobId, url: `${landed}?page=${i}` });
      assert.equal(step["stop"], false, `page ${i}: ${JSON.stringify(step)}`);
    }
  });

  test("a XING posting that landed on an ATS is still handed back after XING is stopped for the night", async (t) => {
    const { browser } = await applyingRun(t, kit, { env: env(t), discover: () => record("xing", ["5005"]), jobs: 1 });
    const handed = await next();
    assert.ok(handed.job);
    const jobId = handed.job.id;
    const landed = await follow(browser, handed.job.applyUrl);
    assert.equal((await classify(jobId)).system, "personio");
    await kit.ok("flag_job", { agent: "browser", job_id: jobId, kind: "captcha", detail: "Turnstile above Submit", url: landed });
    // Another XING posting hits a login wall: XING is stopped for the rest of the night.
    await kit.ok("report_site_warning", { site: "xing", kind: "login", detail: "login wall when applying" });

    // The user solves the check and presses Done (the review UI's own process does this).
    const store = new RunStore(kit.h.dbPath);
    try {
      store.applications.handBack(jobId, { mode: "continue", url: landed, flag: null, note: null }, "handed back by the user: continue from the current page");
    } finally {
      store.close();
    }

    // The application goes on at Personio, which XING's stop does not touch.
    const back = (await kit.ok("next_application", { agent: "browser" })) as unknown as Handed & { deferred: { id: string; reason: string }[] };
    assert.deepEqual(back.deferred, []);
    assert.equal(back.job?.id, jobId);
    assert.equal(back.job?.system, "personio");
  });

  test("a landing on a page another job of the run applies on is skipped: one application per posting", async (t) => {
    const { browser } = await applyingRun(t, kit, {
      env: env(t),
      discover: async () => {
        await record("linkedin", ["4001"]);
        await record("xing", ["5004"]);
      },
      jobs: 2,
    });
    let duplicate: string | null = null;
    for (let handed = await next(); handed.job; handed = await next()) {
      if (handed.job.landing?.status === "pending") {
        await follow(browser, handed.job.applyUrl);
        const c = await classify(handed.job.id);
        assert.equal(c.state, "skipped");
        assert.match(c.detail, /the application page of job .*one application per posting/);
        duplicate = handed.job.id;
      } else {
        assert.equal(handed.job.system, "greenhouse");
        await kit.ok("flag_job", { agent: "browser", job_id: handed.job.id, kind: "error", detail: "test: not submitted" });
      }
    }
    assert.ok(duplicate);
    assert.equal((await kit.jobs()).get(duplicate)?.state, "skipped");
  });
});
