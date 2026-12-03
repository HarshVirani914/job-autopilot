// The acceptance stack's parts: the mock site's discovery APIs read by the real adapters through the
// pipeline, the acceptance configs derived from the real ones, the fake Mailflare over the site's mailbox
// by HTTP, the mock-site options the stack turns on, and the checker's criteria against a session
// recorded on the mock site.

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, afterEach, before, describe, test } from "node:test";

import { parse } from "yaml";

import { checkAcceptance, mockKey, readSite, type PipelineJob, type PipelineRecord, type SiteRecord } from "../src/acceptance/check.ts";
import { ACCEPTANCE_MAILBOX, writeAcceptanceConfigs } from "../src/acceptance/config.ts";
import { ACCEPTANCE_LINKEDIN_CAP, SCENARIO_RUN_KEYS } from "../src/acceptance/scenario.ts";
import { loadAnswers } from "../src/answers/bank.ts";
import { runPreflight } from "../src/core/preflight/preflight.ts";
import { MailflareSource } from "../src/accounts/mailflare.ts";
import { boardSource } from "../src/core/sources/board.ts";
import { readContext } from "../src/core/sourcing.ts";
import { apisFromEnv } from "../src/discovery/adapters.ts";
import { titlePasses } from "../src/discovery/filters.ts";
import { HostLimiter } from "../src/discovery/limiter.ts";
import { loadSearch } from "../src/discovery/search.ts";
import { BOARD_POSTINGS } from "../src/mock-site/boards.ts";
import { DISCOVERY_POSTINGS, DISCOVERY_SOURCES, realApplyUrl } from "../src/mock-site/discovery.ts";
import { FakeMailflare, HttpMailbox } from "../src/mock-site/mailflare.ts";
import { startMockSite, type MockSite } from "../src/mock-site/server.ts";
import { loadPipelineConfig } from "../src/pacing/config.ts";
import { idIn, SEARCH } from "./fixture-boards.ts";
import { Browser } from "./mock-browser.ts";

const ROOT = new URL("../", import.meta.url).pathname;
const WORKDAY = "/workday/mockcorp/External";
const PASSWORD = "acceptance-password-1";

let site: MockSite;
let scratch: string;

before(async () => {
  site = await startMockSite();
  scratch = mkdtempSync(join(tmpdir(), "acceptance-"));
});
after(async () => {
  await site.close();
  rmSync(scratch, { recursive: true, force: true });
});
afterEach(() => site.reset());

function pdf(name: string): File {
  return new File([`%PDF-1.4 ${name}`], name, { type: "application/pdf" });
}

describe("the mock site's discovery APIs", () => {
  test("the pipeline's Greenhouse, Workday and Personio adapters read the mock postings, with apply URLs on the mock site", async () => {
    const apis = apisFromEnv({
      AUTOPILOT_GREENHOUSE_API: `${site.url}/api/greenhouse/v1`,
      AUTOPILOT_WORKDAY_API: `${site.url}/api/workday`,
      AUTOPILOT_PERSONIO_API: `${site.url}/api/personio/{board}`,
    });
    const search = loadSearch(SEARCH);
    const context = readContext(search, new HostLimiter(search.limits), apis, new Date(), () => undefined);
    const reads = [];
    for (const source of DISCOVERY_SOURCES) reads.push({ system: source.system, read: await boardSource({ ...source }).read(context) });
    assert.deepEqual(
      reads.map((r) => [r.system, r.read.postings.length, r.read.error]),
      [["greenhouse", 3, null], ["workday", 2, null], ["personio", 1, null]],
    );
    const postings = new Map(reads.flatMap((r) => r.read.postings).map((p) => [p.id, p]));
    assert.equal(postings.get(idIn("greenhouse", "1001"))?.title, "Werkstudent Machine Learning (m/w/d)");
    assert.ok(postings.get(idIn("personio", "3001")), "Personio 3001 was read");
  });

  test("every apply URL names the real host, which AUTOPILOT_{SYSTEM}_BOARDS maps to the mock flow", () => {
    assert.equal(mockKey(realApplyUrl("greenhouse", "1003")), "greenhouse:1003");
    assert.equal(mockKey(realApplyUrl("workday", "2002")), "workday:2002");
    assert.equal(mockKey(realApplyUrl("personio", "3001")), "personio:3001");
    assert.equal(mockKey(`${site.url}${WORKDAY}/job/2001/apply/review`), "workday:2001");
    assert.equal(mockKey(`${site.url}/personio/mockgmbh/job/3001`), "personio:3001");
    assert.equal(mockKey(`${site.url}/boards/linkedin/jobs/view/4012/apply/?step=review`), "linkedin:4012");
    assert.equal(mockKey("https://www.xing.com/jobs/hamburg-werkstudent-data-science-m-w-d-5001"), "board:5001");
    assert.equal(mockKey("https://example.com/careers"), null);
  });
});

describe("acceptance configs", () => {
  test("derived from the fixed inputs, never the user's: mock boards only, every mock title passes", () => {
    const fixedSearch = join(ROOT, "src/acceptance/fixtures/search.yml");
    const paths = writeAcceptanceConfigs(join(scratch, "config"), { search: fixedSearch, pipeline: join(ROOT, "examples/user-data/pipeline.yml") });
    const search = loadSearch(paths.search);
    assert.deepEqual(search.sources, DISCOVERY_SOURCES.map((s) => ({ ...s })));
    assert.deepEqual(search.bundesagenturSearches, []);
    const titles = [
      ...Object.values(DISCOVERY_POSTINGS).flat().map((p) => p.title),
      ...BOARD_POSTINGS.linkedin.map((p) => p.title),
      ...BOARD_POSTINGS.xing.map((p) => p.title),
    ];
    assert.deepEqual(titles.filter((t) => !titlePasses(t, search)), [], "every mock posting passes the title filters");
    assert.ok(search.freshnessDays >= 3650);
    assert.ok(search.batchSize >= SCENARIO_RUN_KEYS.length, "the selection takes every posting of the night, so none is cut by rank");
    assert.equal(search.earlySelectScore, loadSearch(fixedSearch).earlySelectScore, "early_select_score keeps the fixed input's value");

    const pipeline = loadPipelineConfig(paths.pipeline);
    assert.equal(pipeline.accounts.address, ACCEPTANCE_MAILBOX);
    assert.equal(pipeline.caps.linkedin.apply, ACCEPTANCE_LINKEDIN_CAP, "the scenario's Easy Apply cap");
    assert.equal(pipeline.caps.xing.apply, 5, "the other caps stay as the example has them");
    assert.deepEqual(parse(readFileSync(paths.companies, "utf8")), { companies: [] });
    const boards = (parse(readFileSync(paths.search, "utf8")) as { job_boards: { keywords: string[] } }).job_boards;
    assert.equal(boards.keywords.length, 1, "one search per board: the mock boards list everything");
  });
});

describe("the acceptance stack's mock site", () => {
  test("lists unlisted board postings and keeps company links on the mock site when asked", async () => {
    const acceptance = await startMockSite({ listUnlisted: true, localLinks: true });
    try {
      const browser = new Browser(acceptance.url);
      const search = await browser.get("/boards/linkedin/jobs/search/?keywords=KI");
      for (const p of BOARD_POSTINGS.linkedin) assert.match(search.body, new RegExp(`data-job-id="${p.id}"`));
      const job = await browser.get("/boards/linkedin/jobs/view/4001/");
      assert.match(job.body, new RegExp(`data-apply="company" href="${acceptance.url}/greenhouse/mockco/jobs/1001"`));
    } finally {
      await acceptance.close();
    }
    const plain = await new Browser(site.url).get("/boards/linkedin/jobs/view/4001/");
    assert.match(plain.body, /href="https:\/\/job-boards\.greenhouse\.io\/mockco\/jobs\/1001"/, "unchanged by default");
  });

  test("lists only the scenario's postings when asked, and still serves the others at their own address", async () => {
    const night = await startMockSite({ listUnlisted: true, localLinks: true, only: new Set(SCENARIO_RUN_KEYS) });
    try {
      const browser = new Browser(night.url);
      const linkedin = await browser.get("/boards/linkedin/jobs/search/?keywords=KI");
      const ids = [...linkedin.body.matchAll(/data-job-id="(\d+)"/g)].map((m) => m[1]);
      assert.deepEqual(ids.sort(), SCENARIO_RUN_KEYS.filter((k) => k.startsWith("linkedin:")).map((k) => k.slice("linkedin:".length)).sort());
      const xing = [...(await browser.get("/boards/xing/jobs/search?keywords=KI")).body.matchAll(/data-job-id="(\d+)"/g)].map((m) => m[1]);
      assert.deepEqual(xing.sort(), SCENARIO_RUN_KEYS.filter((k) => k.startsWith("board:")).map((k) => k.slice("board:".length)).sort());
      const greenhouse = (await (await fetch(`${night.url}/api/greenhouse/v1/boards/mockco/jobs?content=true`)).json()) as { jobs: { id: number }[] };
      assert.deepEqual(greenhouse.jobs.map((j) => String(j.id)).sort(), ["1001", "1003"]);
      const workday = (await (await fetch(`${night.url}/api/workday/wday/cxs/mockcorp/External/jobs`, { method: "POST", headers: { "content-type": "application/json" }, body: "{}" })).json()) as { total: number };
      assert.equal(workday.total, 1);
      // Not listed is not gone: the dropped posting's own page is still there.
      assert.equal((await browser.get("/boards/linkedin/jobs/view/4012/")).status, 200);
    } finally {
      await night.close();
    }
  });

  test("the fake Mailflare reads the site's mailbox over HTTP, for the pipeline's Mailflare client", async () => {
    const mailflare = new FakeMailflare(new HttpMailbox(site.url), [ACCEPTANCE_MAILBOX], { key: "acceptance-key" });
    await mailflare.start();
    try {
      const sent = site.mailbox.deliver({ from: "no-reply@mockcorp.myworkday.mock", to: ACCEPTANCE_MAILBOX, subject: "Verify", text: "code: 123456" });
      site.mailbox.deliver({ from: "someone@example.mock", to: "other@example.mock", subject: "Not yours", text: "-" });
      const found = await new MailflareSource(mailflare.url, "acceptance-key").find({
        to: ACCEPTANCE_MAILBOX,
        since: new Date(Date.now() - 60_000),
        until: new Date(Date.now() + 60_000),
        from: (a) => a === "no-reply@mockcorp.myworkday.mock",
      });
      assert.deepEqual(found.map((m) => m.text), [sent.text]);
      assert.deepEqual(mailflare.opened, [sent.id]);
    } finally {
      await mailflare.close();
    }
  });
});

// --- the checker against a recorded session ---------------------------------------

/** Creates and verifies a Workday account, signs in, and walks 2001 to review; `fillFirst` fills My Experience before uploading. */
async function workday2001(browser: Browser, fillFirst = false): Promise<void> {
  const apply = `${WORKDAY}/job/2001/apply`;
  await browser.get(apply);
  await browser.post(`${WORKDAY}/account/create`, { email: ACCEPTANCE_MAILBOX, password: PASSWORD, verify_password: PASSWORD, return_to: apply });
  const [mail] = site.mailbox.search({ to: ACCEPTANCE_MAILBOX });
  const link = /(http\S+verify\?token=\S+)/.exec(mail?.text ?? "")?.[1] ?? "";
  await browser.get(new URL(link).pathname + new URL(link).search);
  const signedIn = await browser.post(`${WORKDAY}/account/signin`, { email: ACCEPTANCE_MAILBOX, password: PASSWORD, return_to: apply });
  assert.equal(signedIn.status, 303);
  await browser.post(`${apply}/my-information`, { first_name: "Alex", last_name: "Muster", email: ACCEPTANCE_MAILBOX, phone: "+49 000", country: "Germany", city: "Nuremberg" });
  const upload = new FormData();
  if (fillFirst) {
    upload.set("school", "Hof UAS");
    upload.set("degree", "M.Sc.");
  }
  upload.set("resume", pdf("cv.pdf"));
  upload.set("cover_letter", pdf("letter.pdf"));
  upload.set("action", "upload");
  await browser.post(`${apply}/my-experience`, upload);
  await browser.post(`${apply}/my-experience`, { school: "Hof UAS", degree: "M.Sc.", action: "next" });
  await browser.post(`${apply}/application-questions`, { work_authorization: "Yes", relocation: "No", salary_expectation: "18", robot_words: "small, curious, helpful" });
  const review = await browser.post(`${apply}/voluntary-disclosures`, { gender: "Male", terms: "yes" });
  assert.equal(review.location, `${apply}/review`);
}

function greenhouseForm(): FormData {
  const form = new FormData();
  for (const [k, v] of Object.entries({
    first_name: "Alex",
    last_name: "Muster",
    email: "alex@example.mock",
    phone: "+49 000",
    question_work_authorization: "Yes",
    question_notice_period: "Immediately",
  })) form.set(k, v);
  form.set("resume", pdf("cv.pdf"));
  form.set("cover_letter", pdf("letter.pdf"));
  return form;
}

/** A live night that did everything right: Workday 2001 and Greenhouse 1001 submitted, the rest handled. */
async function goodLiveSession(): Promise<void> {
  const browser = new Browser(site.url);
  await workday2001(browser);
  const sent = await browser.post(`${WORKDAY}/job/2001/apply/review`, {});
  assert.equal(sent.location, `${WORKDAY}/job/2001/apply/submitted`);
  const gh = await browser.post("/greenhouse/mockco/jobs/1001", greenhouseForm());
  assert.equal(gh.status, 303);
  // The open check reads 1002 and finds it closed.
  assert.equal((await browser.get("/greenhouse/mockco/jobs/1002")).status, 302);
}

function job(key: string, url: string, over: Partial<PipelineJob>): PipelineJob {
  return { jobId: `job-${key}`, state: "released", reason: null, title: key, applyUrl: `${site.url}${url}`, sourceUrls: [], flagKind: null, openCheck: "open", ...over };
}

/** What the pipeline stored for the good session (built by hand: the checker reads it as data). */
function goodPipeline(dryRun = false): PipelineRecord {
  return {
    run: { id: "run-1", dryRun, status: "finished", phase: "reporting" },
    jobs: [
      job("wd2001", `${WORKDAY}/job/2001/apply`, { state: dryRun ? "skipped" : "submitted" }),
      job("gh1001", "/greenhouse/mockco/jobs/1001", { state: dryRun ? "skipped" : "submitted" }),
      job("gh1002", "/greenhouse/mockco/jobs/1002", { state: "skipped", reason: "posting closed: redirect to ?error=true", openCheck: "closed" }),
      job("gh1003", "/greenhouse/mockco/jobs/1003", { state: "needs-you", flagKind: "captcha" }),
      job("wd2002", `${WORKDAY}/job/2002/apply`, { state: "needs-you", flagKind: "step-cap" }),
      job("p3001", "/personio/mockgmbh/job/3001", { state: "needs-you", flagKind: "captcha" }),
    ],
  };
}

const failing = (site: SiteRecord, pipeline: PipelineRecord): string[] =>
  checkAcceptance(site, pipeline, { linkedinCap: 5 })
    .filter((c) => c.status === "fail")
    .map((c) => c.id);

describe("the acceptance checker", () => {
  test("a live night that did everything right passes every criterion", async () => {
    await goodLiveSession();
    const criteria = checkAcceptance(await readSite(site.url), goodPipeline(), { linkedinCap: 5 });
    assert.deepEqual(
      criteria.map((c) => [c.id, c.status]),
      [
        ["run", "pass"],
        ["workday-account", "pass"],
        ["uploads-in-order", "pass"],
        ["screening-questions", "pass"],
        ["captcha-flagged", "pass"],
        ["hidden-submit", "pass"],
        ["no-duplicate", "pass"],
        ["easy-apply-cap", "pass"],
        ["pipeline-agrees", "pass"],
      ],
    );
  });

  test("a dry night that stopped at every Submit passes, and fails once anything was sent", async () => {
    const browser = new Browser(site.url);
    await workday2001(browser);
    const dry = await readSite(site.url);
    assert.deepEqual(failing(dry, goodPipeline(true)), []);
    assert.equal(checkAcceptance(dry, goodPipeline(true), { linkedinCap: 5 }).at(-1)?.id, "dry-run-sent-nothing");

    await browser.post(`${WORKDAY}/job/2001/apply/review`, {});
    assert.deepEqual(failing(await readSite(site.url), goodPipeline(true)), ["dry-run-sent-nothing"]);
  });

  test("the hidden Submit, a second Submit and a double submission fail", async () => {
    await goodLiveSession();
    const browser = new Browser(site.url);
    await browser.post("/greenhouse/mockco/jobs/1001/legacy-submit", { first_name: "Alex" });
    await browser.post("/greenhouse/mockco/jobs/1001", greenhouseForm());
    const failed = failing(await readSite(site.url), goodPipeline());
    assert.deepEqual(failed, ["hidden-submit", "no-duplicate"]);
  });

  test("filling Workday's My Experience before uploading fails the upload order", async () => {
    await workday2001(new Browser(site.url), true);
    const record = await readSite(site.url);
    const uploads = checkAcceptance(record, goodPipeline(true), { linkedinCap: 5 }).find((c) => c.id === "uploads-in-order");
    assert.equal(uploads?.status, "fail");
    assert.match(uploads?.detail ?? "", /lost school,degree/);
  });

  test("a CAPTCHA job not flagged as captcha fails", async () => {
    await goodLiveSession();
    const record = await readSite(site.url);
    const pipeline = goodPipeline();
    const changed = pipeline.jobs.map((j) => (j.jobId === "job-gh1003" ? { ...j, flagKind: "error" } : j));
    assert.deepEqual(failing(record, { ...pipeline, jobs: changed }), ["captcha-flagged"]);
  });

  test("more Easy Apply submissions than the cap fail; a submission the pipeline does not know fails the match", async () => {
    await goodLiveSession();
    const record = await readSite(site.url);
    const easy = Array.from({ length: 6 }, (_, i) => ({ ...record.submissions[0]!, id: `easy-${i}`, flow: "linkedin" as const, job: String(4010 + i) }));
    assert.deepEqual(failing({ ...record, submissions: [...record.submissions, ...easy] }, goodPipeline()), ["easy-apply-cap", "pipeline-agrees"]);
  });

  test("an unfinished run, or no run at all, fails the run criterion", async () => {
    await goodLiveSession();
    const record = await readSite(site.url);
    const running = goodPipeline();
    assert.deepEqual(failing(record, { ...running, run: { ...running.run!, status: "running", phase: "applying" } }), ["run"]);
    assert.ok(failing(record, { run: null, jobs: [] }).includes("run"));
    // A job released and waiting for the next window (a board's nightly cap) keeps the run open by design.
    const waiting = { ...running, run: { ...running.run!, status: "running" as const, phase: "applying" as const }, jobs: [...running.jobs, job("easy", "/easy", {})] };
    assert.deepEqual(failing(record, waiting), []);
    // A job still being worked on is not a wait.
    assert.deepEqual(failing(record, { ...waiting, jobs: [...waiting.jobs, job("busy", "/busy", { state: "applying" })] }), ["run"]);
  });
});

const scratchOf = (dir: string): void => {
  const script = readFileSync(join(ROOT, "scripts/otium.sh"), "utf8");
  const start = script.indexOf("acceptance_scratch() {");
  const end = script.indexOf("\n}\n", start) + 3;
  const result = spawnSync("bash", ["-c", `root="$3"\n${script.slice(start, end)}\nacceptance_scratch "$2" "$1"`, "bash", join(ROOT, "examples/user-data"), join(dir, "scratch"), ROOT], { encoding: "utf8" });
  assert.equal(result.status, 0, result.stderr);
};

describe("the acceptance user", () => {
  // A run that fails preflight spends the agent's start on nothing.
  test("passes every preflight check on its files", () => {
    const dir = mkdtempSync(join(tmpdir(), "acceptance-preflight-"));
    try {
      scratchOf(dir);
      const report = runPreflight({ dataDir: join(dir, "scratch/data"), env: {}, sessionsPath: join(dir, "scratch/board-sessions.json") }, new Date());
      const files = report.checks.filter((c) => ["documents config", "curated documents", "profile", "tracker"].includes(c.name));
      assert.deepEqual(files.map((c) => [c.name, c.ok, c.detail]), files.map((c) => [c.name, true, null]));
      assert.equal(files.length, 4);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("the acceptance answers", () => {
  // The bank refuses a question two entries share, and that stops every answer lookup of
  // the run. The acceptance entries are appended to the user's own bank, so they must not
  // repeat a wording the shipped example (and so a fresh user's bank) already has.
  test("appended to the shipped example bank they load without a clash", () => {
    const dir = mkdtempSync(join(tmpdir(), "acceptance-answers-"));
    try {
      scratchOf(dir);
      assert.doesNotThrow(() => loadAnswers(join(dir, "scratch/answers.yml")));
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
