// Issue #26: job-board discovery in the logged-in browser under the caps. The test plays
// the browser agent: it asks get_board_searches for the search pages, opens the mock
// site's LinkedIn-, XING-, StepStone- and Indeed-style pages (calling use_site before
// each), reads the job pages and hands them to record_board_postings. Then it follows
// the jobs to the gate and to applying: a posting that links to a company page is
// applied to there, a LinkedIn-only one is queued for Harsh and never applied to, and
// applications on XING's own form count against its nightly cap. The browser proxy's job-board
// rules are checked through a fake Playwright MCP.

import assert from "node:assert/strict";
import { cpSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { join } from "node:path";
import { after, afterEach, before, describe, test, type TestContext } from "node:test";

import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { generateX25519Identity } from "age-encryption";

import { RunStore } from "../src/pipeline/store.ts";
import { startMockSite, type MockSite } from "../src/mock-site/server.ts";
import { applyingRun, refused, tempDir, type Handed } from "./applying-kit.ts";
import { DiscoveryKit, NOW } from "./discovery-kit.ts";
import { FakeBrowser } from "./fake-browser.ts";
import { Browser } from "./mock-browser.ts";
import { startReviewUi } from "./review-kit.ts";

const RUNBOOKS = new URL("../runbooks/", import.meta.url).pathname;

const kit = new DiscoveryKit();
const fake = new FakeBrowser();
let site: MockSite;

before(async () => {
  await kit.before();
  site = await startMockSite({ now: () => new Date(NOW) });
  await fake.start();
});
after(async () => {
  await fake.close();
  await site.close();
  await kit.after();
});
afterEach(async () => {
  site.reset();
  fake.reset();
  await kit.afterEach();
});

type BoardSite = "linkedin" | "xing" | "stepstone" | "indeed";

interface SiteSearches {
  site: BoardSite;
  searches: { keywords: string; location: string; url: string }[];
  views: { used: number; cap: number | null; remaining: number | null };
  applications: { used: number; cap: number | null; remaining: number | null };
  stopped: { kind: string; detail: string } | null;
}

interface Recorded {
  site: string;
  found: number;
  added: number;
  merged: number;
  filtered: number;
  discovered: { system: string; board: string }[];
  rejected: { entry: string; reason: string }[];
  postings: { sourceId: string; id: string; jobId: string; state: string | null; applyOn: string; applyUrl: string; note: string | null }[];
}

/** The mock site's boards in place of the real ones, and a pipeline config (spec caps) with `extra`. */
function boardEnv(t: TestContext, pipeline = "pacing:\n  min_gap_seconds: 0\n  max_gap_seconds: 0\n"): Record<string, string> {
  const dir = tempDir(t, "autopilot-boards-");
  const path = join(dir, "pipeline.yml");
  writeFileSync(path, `run_window:\n  enabled: false\n${pipeline}`);
  return {
    AUTOPILOT_PIPELINE: path,
    AUTOPILOT_LINKEDIN_BOARDS: `${site.url}/boards/linkedin`,
    AUTOPILOT_XING_BOARDS: `${site.url}/boards/xing`,
    AUTOPILOT_STEPSTONE_BOARDS: `${site.url}/boards/stepstone`,
    AUTOPILOT_INDEED_BOARDS: `${site.url}/boards/indeed`,
    AUTOPILOT_GREENHOUSE_BOARDS: `${site.url}/greenhouse`,
  };
}

async function searches(): Promise<Map<BoardSite, SiteSearches>> {
  const sites = (await kit.ok("get_board_searches"))["sites"] as SiteSearches[];
  return new Map(sites.map((s) => [s.site, s]));
}

/** One job page as the agent reads it from the page. */
interface JobPage {
  id: string;
  url: string;
  title: string;
  company: string;
  location: string;
  description: string;
  posted_at: string;
  company_apply_url: string | null;
  apply: string;
}

const field = (body: string, name: string): string => {
  const m = new RegExp(`data-field="${name}"[^>]*>([\\s\\S]*?)</`).exec(body);
  return (m?.[1] ?? "").replace(/<[^>]+>/g, "").replaceAll("&amp;", "&").trim();
};

/**
 * Reads a board the way the agent does: use_site before the search page and before each
 * job page, then each job page's fields. Returns the pages read, or the page kind that
 * stopped it (a checkpoint, a login wall).
 */
async function readBoard(name: BoardSite): Promise<{ pages: JobPage[]; stoppedBy: string | null }> {
  const search = (await searches()).get(name)?.searches[0];
  assert.ok(search, `${name} has a search`);
  const browser = new Browser(site.url);
  await kit.ok("use_site", { site: name, action: "view" });
  const results = await browser.get(search.url);
  const kind = /data-page="([^"]+)"/.exec(results.body)?.[1] ?? "";
  if (kind !== "search-results") return { pages: [], stoppedBy: kind };
  const pages: JobPage[] = [];
  for (const [, href] of results.body.matchAll(/<li data-job-id="[^"]+"><a href="([^"]+)"/g)) {
    await kit.ok("use_site", { site: name, action: "view" });
    const body = (await browser.get(href as string)).body;
    const apply = /data-apply="([^"]+)"(?: href="([^"]+)")?/.exec(body);
    pages.push({
      id: /data-job-id="([^"]+)"/.exec(body)?.[1] ?? "",
      url: /data-canonical="([^"]+)"/.exec(body)?.[1] ?? "",
      title: field(body, "title"),
      company: field(body, "company"),
      location: field(body, "location"),
      description: field(body, "description"),
      posted_at: /datetime="([^"]+)"/.exec(body)?.[1] ?? "",
      company_apply_url: apply?.[1] === "company" ? (apply[2] ?? null) : null,
      apply: apply?.[1] ?? "",
    });
  }
  return { pages, stoppedBy: null };
}

async function record(name: BoardSite, pages: JobPage[]): Promise<Recorded> {
  return (await kit.ok("record_board_postings", {
    site: name,
    postings: pages.map(({ apply: _a, ...p }) => p),
  })) as unknown as Recorded;
}

const byId = (r: Recorded, sourceId: string) => {
  const p = r.postings.find((x) => x.sourceId === sourceId);
  assert.ok(p, `posting ${sourceId} was recorded`);
  return p;
};

describe("job-board discovery", () => {
  test("get_board_searches hands out each board's search pages and its budget for the night", async (t) => {
    await kit.startServer(boardEnv(t));
    const s = await searches();
    assert.deepEqual([...s.keys()], ["linkedin", "xing", "stepstone", "indeed"]);
    const linkedin = s.get("linkedin");
    assert.ok(linkedin);
    assert.deepEqual(linkedin.views, { used: 0, cap: 40, remaining: 40 });
    assert.deepEqual(linkedin.applications, { used: 0, cap: 0, remaining: 0 });
    assert.equal(linkedin.searches[0]?.url, `${site.url}/boards/linkedin/jobs/search/?keywords=Werkstudent+Machine+Learning&location=Deutschland&f_TPR=r604800`);
    assert.equal(s.get("xing")?.applications.cap, 5);
    assert.equal(s.get("stepstone")?.applications.cap, 10);
    assert.equal(s.get("indeed")?.applications.cap, 10);
    assert.equal(s.get("xing")?.views.cap, null, "views are not capped on XING");
    assert.equal(s.get("stepstone")?.searches[0]?.url, `${site.url}/boards/stepstone/jobs/werkstudent-machine-learning/in-deutschland?ag=age_7`);
    assert.equal(s.get("indeed")?.searches[0]?.url, `${site.url}/boards/indeed/jobs?q=Werkstudent+Machine+Learning&l=Deutschland&fromage=7`);
  });

  test("postings read on the boards become jobs: company pages resolve, LinkedIn-only ones are left for Harsh, and warnings stop a board", async (t) => {
    await kit.startServer(boardEnv(t));
    await kit.startInDiscovery();

    const linkedin = await readBoard("linkedin");
    assert.equal(linkedin.stoppedBy, null);
    assert.deepEqual(linkedin.pages.map((p) => p.apply), ["company", "easy-apply"]);
    const fromLinkedIn = await record("linkedin", linkedin.pages);
    assert.equal(fromLinkedIn.added, 2);
    // 4001 links to MockCo's Greenhouse page: applied to there, and the board joins the registry.
    assert.equal(byId(fromLinkedIn, "4001").applyOn, "company");
    assert.equal(byId(fromLinkedIn, "4001").applyUrl, "https://job-boards.greenhouse.io/mockco/jobs/1001");
    assert.deepEqual(fromLinkedIn.discovered, [{ system: "greenhouse", board: "mockco" }]);
    // 4002 has only Easy Apply: Harsh applies by hand; its apply URL stays the LinkedIn page.
    assert.equal(byId(fromLinkedIn, "4002").applyOn, "manual");
    assert.equal(byId(fromLinkedIn, "4002").applyUrl, "https://www.linkedin.com/jobs/view/4002/");
    assert.equal(byId(fromLinkedIn, "4002").state, "discovered");

    const xing = await readBoard("xing");
    const fromXing = await record("xing", xing.pages);
    assert.deepEqual(
      fromXing.postings.map((p) => [p.sourceId, p.applyOn]),
      [["5001", "board"], ["5002", "board"], ["5003", "company"]],
    );

    // The company board's own posting of 4001 merges into the same job (one job per posting, spec 17a).
    await kit.discover("mockco");
    const jobs = await kit.jobs();
    const job4001 = jobs.get(byId(fromLinkedIn, "4001").jobId);
    assert.ok(job4001);
    assert.deepEqual(job4001.sources.map((s) => s.source).sort(), ["greenhouse", "linkedin"]);
    assert.equal(job4001.state, "discovered");
    assert.ok(job4001.score !== null && job4001.score > 0, "the board posting was scored");

    // StepStone shows a security checkpoint on its first page: reported, the board is stopped for the night.
    const stepstone = await readBoard("stepstone");
    assert.equal(stepstone.stoppedBy, "checkpoint");
    await kit.ok("report_site_warning", { site: "stepstone", kind: "checkpoint", detail: "Sicherheitsüberprüfung on the search page" });
    refused(await kit.h.call("use_site", { site: "stepstone", action: "view" }), /stepstone is stopped for the night/);
    // Indeed shows a login wall: reported as login, never typed into.
    const indeed = await readBoard("indeed");
    assert.equal(indeed.stoppedBy, "sign-in");
    await kit.ok("report_site_warning", { site: "indeed", kind: "login", detail: "Sign in to continue" });
    const after = await searches();
    assert.deepEqual(after.get("stepstone")?.searches, []);
    assert.equal(after.get("indeed")?.stopped?.kind, "login");
    assert.equal(after.get("linkedin")?.views.used, 3, "LinkedIn: the search page and two job pages");
    assert.equal(after.get("linkedin")?.stopped, null, "a warning on one board leaves the others alone");
  });

  test("a posting that is not the board's own page is rejected, and a board link is no company page", async (t) => {
    await kit.startServer(boardEnv(t));
    await kit.startInDiscovery();
    const base = {
      title: "Werkstudent Machine Learning (m/w/d)",
      company: "Acme Vision GmbH",
      location: "Berlin, Germany",
      description: "You build machine learning pipelines in Python with us during the semester. Start: ab sofort.",
      posted_at: "2026-11-12",
    };
    const res = (await kit.ok("record_board_postings", {
      site: "linkedin",
      postings: [
        { ...base, id: "9001", url: "https://www.xing.com/jobs/berlin-9001" },
        { ...base, id: "9002", url: "https://www.linkedin.com/jobs/view/9002/", posted_at: "last week" },
        { ...base, id: "9003", url: "https://www.linkedin.com/jobs/view/9003/", company_apply_url: "https://www.linkedin.com/redir/redirect?url=x" },
      ],
    })) as unknown as Recorded;
    assert.deepEqual(
      res.rejected.map((r) => r.entry),
      ["linkedin 9001", "linkedin 9002"],
    );
    assert.match(res.rejected[0]?.reason ?? "", /not a linkedin page/);
    assert.equal(byId(res, "9003").applyOn, "manual");
    assert.match(byId(res, "9003").note ?? "", /is a linkedin page, not the company's own/);
  });

  test("job-page views are paced and capped per board", async (t) => {
    await kit.startServer(boardEnv(t, "caps:\n  linkedin:\n    views: 1\npacing:\n  min_gap_seconds: 0\n  max_gap_seconds: 0\n"));
    await kit.startInDiscovery();
    await kit.ok("use_site", { site: "linkedin", action: "view" });
    refused(await kit.h.call("use_site", { site: "linkedin", action: "view" }), /Daily cap reached for linkedin: 1 of 1 job-page views/);
    await kit.ok("use_site", { site: "xing", action: "view" });
    await kit.ok("use_site", { site: "xing", action: "view" });
    await kit.afterEach();
    // With the spec's pacing (20 to 60 s), the next page on a board waits.
    await kit.startServer(boardEnv(t, ""));
    await kit.startInDiscovery();
    await kit.ok("use_site", { site: "xing", action: "view" });
    refused(await kit.h.call("use_site", { site: "xing", action: "view" }), /Too soon on xing/);
  });
});

describe("applying to job-board postings", () => {
  test("the morning review lists a LinkedIn-only queued job as apply-by-hand and refuses to approve it (#25)", async (t) => {
    const env = boardEnv(t);
    const { resumes } = await applyingRun(t, kit, {
      env,
      discover: async () => record("linkedin", (await readBoard("linkedin")).pages),
      jobs: 2,
      queued: 1,
    });
    const review = await startReviewUi(t, { ...env, AUTOPILOT_STATE_DB: kit.h.dbPath, AUTOPILOT_RESUMES: resumes });
    const items = (await review.json<{ items: { id: string; applyByHand: string | null }[] }>("/api/queued")).items;
    assert.equal(items.length, 1);
    const item = items[0];
    assert.ok(item);
    assert.match(item.applyByHand ?? "", /apply by hand on LinkedIn/);
    const res = await review.post(`/api/queued/${encodeURIComponent(item.id)}/approve`);
    assert.equal(res.status, 409);
    assert.match(String(res.data["error"]), /Apply on LinkedIn yourself/);
    assert.equal((await kit.jobs()).get(item.id)?.state, "queued");
    assert.equal((await review.post(`/api/queued/${encodeURIComponent(item.id)}/skip`)).status, 200);
  });

  test("a LinkedIn posting with a company page is applied to there; a LinkedIn-only one is queued for Harsh", async (t) => {
    const env = boardEnv(t);
    await applyingRun(t, kit, {
      env,
      discover: async () => record("linkedin", (await readBoard("linkedin")).pages),
      jobs: 2,
      queued: 1,
    });
    const jobs = [...(await kit.jobs()).values()];
    const queued = jobs.find((j) => j.state === "queued");
    assert.ok(queued);
    assert.equal(queued.company, "Lindo Analytics GmbH");
    assert.match(queued.reason ?? "", /LinkedIn-only posting with no company application page: apply by hand on LinkedIn \(https:\/\/www\.linkedin\.com\/jobs\/view\/4002\/\)/);

    const handed = (await kit.ok("next_application", { agent: "browser" })) as unknown as Handed;
    assert.ok(handed.job);
    assert.equal(handed.job.system, "greenhouse");
    assert.equal(handed.job.applyUrl, `${site.url}/greenhouse/mockco/jobs/1001`);
    assert.equal(handed.job.openCheck?.status, "open");
    assert.equal(handed.runbook?.system, "greenhouse");
  });

  test("no code path applies on LinkedIn: a released LinkedIn-only job is flagged for Harsh even with a LinkedIn runbook", async (t) => {
    const runbooks = tempDir(t, "autopilot-runbooks-");
    cpSync(RUNBOOKS, runbooks, { recursive: true });
    // A LinkedIn runbook that would cover the posting's page, were LinkedIn ever applied to.
    writeFileSync(
      join(runbooks, "linkedin.yml"),
      "system: linkedin\nhosts: [www.linkedin.com]\nclosed:\n  statuses: [404]\nsuccess:\n  url_pattern: \"/post-apply\"\nstep_cap: 5\n",
    );
    const env = { ...boardEnv(t), AUTOPILOT_RUNBOOKS: runbooks };
    await applyingRun(t, kit, {
      env,
      discover: async () => record("linkedin", (await readBoard("linkedin")).pages.filter((p) => p.id === "4002")),
      jobs: 1,
      queued: 1,
    });
    refused(await kit.h.call("use_site", { site: "linkedin", action: "apply" }), /linkedin takes no applications .*discovery only/);

    // Seeded through the store: no tool releases a LinkedIn-only queued job (the morning review refuses to approve one, #25).
    const jobId = [...(await kit.jobs()).values()][0]?.id;
    assert.ok(jobId);
    const store = new RunStore(kit.h.dbPath);
    store.moveJob(jobId, "released");
    store.close();

    const handed = (await kit.ok("next_application", { agent: "browser" })) as unknown as Handed;
    assert.equal(handed.job, null, "the LinkedIn-only job is never handed out");
    assert.deepEqual(
      handed.setAside.map((s) => [s.id, s.state]),
      [[jobId, "needs-you"]],
    );
    assert.match(handed.setAside[0]?.reason ?? "", /apply by hand on LinkedIn/);
    const app = (await kit.ok("get_application", { job_id: jobId }))["application"] as { flag: { kind: string } | null; submitClickedAt: string | null };
    assert.equal(app.flag?.kind, "apply-by-hand");
    assert.equal(app.submitClickedAt, null);
    refused(await kit.h.call("ready_to_submit", { agent: "browser", job_id: jobId }), /no longer applying/);
  });

  test("applications on XING's own form count against its nightly cap; a job past the cap waits, released", async (t) => {
    const runbooks = tempDir(t, "autopilot-runbooks-");
    cpSync(RUNBOOKS, runbooks, { recursive: true });
    // A runbook named after XING: never used, every board posting is classified on screen (#68).
    writeFileSync(
      join(runbooks, "xing.yml"),
      "system: xing\nhosts: [www.xing.com]\nclosed:\n  statuses: [404, 410]\nsuccess:\n  url_pattern: \"/confirmation\"\nstep_cap: 6\n",
    );
    const env = { ...boardEnv(t, "caps:\n  xing:\n    applications: 1\npacing:\n  min_gap_seconds: 0\n  max_gap_seconds: 0\n"), AUTOPILOT_RUNBOOKS: runbooks };
    const { browser } = await applyingRun(t, kit, {
      env,
      discover: async () => record("xing", (await readBoard("xing")).pages.filter((p) => p.apply === "board")),
      jobs: 2,
    });
    /** Opens the posting in the agent's tab, follows its apply button and classifies the page it opens. */
    const followAndClassify = async (applyUrl: string, jobId: string): Promise<Record<string, unknown>> => {
      const posting = await fetch(applyUrl);
      await browser.show(posting.url, await posting.text());
      const href = /data-apply="board" href="([^"]+)"/.exec(browser.fake.html)?.[1];
      assert.ok(href, "the posting has an apply button");
      const form = await fetch(new URL(href, applyUrl));
      await browser.show(form.url, await form.text());
      return kit.ok("classify_landing", { agent: "browser", job_id: jobId });
    };

    const first = (await kit.ok("next_application", { agent: "browser" })) as unknown as Handed & { deferred: unknown[] };
    assert.ok(first.job);
    assert.equal(first.job.system, "xing");
    assert.match(first.job.applyUrl, new RegExp(`^${site.url}/boards/xing/jobs/hamburg-`));
    assert.equal(first.runbook, null, "the XING runbook is not used: the landing decides");
    assert.deepEqual(first.deferred, []);
    const landing = await followAndClassify(first.job.applyUrl, first.job.id);
    assert.equal(landing["kind"], "board-form");
    assert.equal(landing["system"], "board-form");

    const cleared = await kit.ok("ready_to_submit", { agent: "browser", job_id: first.job.id });
    assert.equal(cleared["submit"], true);
    const limits = (await kit.ok("get_site_limits"))["sites"] as SiteSearches[];
    assert.deepEqual(limits.find((s) => s.site === "xing")?.applications, { used: 1, cap: 1, remaining: 0 });
    await kit.ok("flag_job", { agent: "browser", job_id: first.job.id, kind: "error", detail: "test: not submitted" });

    // The second posting is not held back before it is followed (its button might lead to an
    // ATS); once it leads to XING's own form at the cap, it waits.
    const second = (await kit.ok("next_application", { agent: "browser" })) as unknown as Handed;
    assert.ok(second.job);
    const atCap = await followAndClassify(second.job.applyUrl, second.job.id);
    assert.equal(atCap["kind"], "board-form");
    assert.equal(atCap["state"], "released");

    const third = (await kit.ok("next_application", { agent: "browser" })) as unknown as Handed & {
      deferred: { id: string; site: string; reason: string }[];
    };
    assert.equal(third.job, null);
    assert.equal(third.deferred.length, 1);
    assert.equal(third.deferred[0]?.site, "xing");
    assert.match(third.deferred[0]?.reason ?? "", /xing application cap reached: 1 of 1/);
    const waiting = (await kit.jobs()).get(third.deferred[0]?.id ?? "");
    assert.equal(waiting?.state, "released", "it carries over to the next night");
  });
});

describe("browser proxy job-board rules", () => {
  async function freePort(): Promise<number> {
    const server = createServer();
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const { port } = server.address() as { port: number };
    await new Promise<void>((resolve) => server.close(() => resolve()));
    return port;
  }

  async function proxied(t: TestContext): Promise<(name: string, args?: Record<string, unknown>) => Promise<{ isError: boolean; text: string }>> {
    const port = await freePort();
    const root = tempDir(t, "autopilot-proxy-");
    await kit.startServer({
      ...boardEnv(t),
      AUTOPILOT_VAULT: join(root, "vault.age"),
      AUTOPILOT_VAULT_KEY: await generateX25519Identity(),
      AUTOPILOT_BROWSER_UPSTREAM: fake.origin,
      AUTOPILOT_BROWSER_PROXY: `127.0.0.1:${port}`,
    });
    const client = new Client({ name: "agent", version: "0" });
    await client.connect(new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${port}/mcp`)));
    t.after(() => client.close());
    return async (name, args = {}) => {
      const res = (await client.callTool({ name, arguments: args })) as CallToolResult;
      return { isError: res.isError === true, text: res.content.map((c) => (c.type === "text" ? c.text : "")).join("\n") };
    };
  }

  test("Easy Apply is never clicked and nothing is typed or applied to on LinkedIn", async (t) => {
    const browser = await proxied(t);
    fake.elements = [
      { role: "button", name: "Easy Apply to Working Student AI Engineering at Lindo Analytics GmbH" },
      { role: "link", name: "Apply on company website" },
      { role: "button", name: "Save" },
      { role: "textbox", name: "Search by title" },
    ];
    await browser("browser_navigate", { url: "https://www.linkedin.com/jobs/view/4002/" });
    await browser("browser_snapshot");

    // By its label in the snapshot, whatever the agent calls it.
    for (const element of ["Easy Apply button", "the blue button"]) {
      const res = await browser("browser_click", { element, ref: "e10" });
      assert.equal(res.isError, true);
      assert.match(res.text, /Easy Apply is never clicked/);
    }
    assert.equal((await browser("browser_click", { element: "Save", ref: "e12" })).isError, false);
    assert.equal((await browser("browser_click", { element: "Apply on company website", ref: "e11" })).isError, false);

    const typed = await browser("browser_type", { element: "Search by title", ref: "e13", text: "AI" });
    assert.match(typed.text, /LinkedIn is read only/);
    assert.match((await browser("browser_press_key", { key: "Enter" })).text, /key Enter on LinkedIn/);
    assert.equal((await browser("browser_press_key", { key: "PageDown" })).isError, false);
    assert.match(
      (await browser("browser_evaluate", { function: "() => document.querySelector('.jobs-apply-button').click()" })).text,
      /acts on a LinkedIn page/,
    );
    assert.match((await browser("browser_navigate", { url: "https://www.linkedin.com/jobs/view/4002/apply/?openSDUIApplyFlow=true" })).text, /apply flow is never opened/);

    // The browser saw only the allowed calls.
    assert.deepEqual(fake.clicked, ["button Save", "link Apply on company website"]);
    assert.deepEqual(fake.typed, []);
    assert.equal(fake.url, "https://www.linkedin.com/jobs/view/4002/");
  });

  test("a stopped board is not opened again, and no board's login page is typed into", async (t) => {
    const browser = await proxied(t);
    fake.elements = [{ role: "textbox", name: "E-Mail" }];
    await browser("browser_navigate", { url: "https://login.xing.com/" });
    await browser("browser_snapshot");
    assert.match((await browser("browser_type", { element: "E-Mail", ref: "e10", text: "x" })).text, /logging in is never automated/);

    await kit.ok("report_site_warning", { site: "xing", kind: "login", detail: "Login wall" });
    const res = await browser("browser_navigate", { url: "https://www.xing.com/jobs/search?keywords=KI" });
    assert.equal(res.isError, true);
    assert.match(res.text, /xing is stopped for the night of 2026-11-15 after a login/);
    assert.equal(fake.url, "https://login.xing.com/");
    // Other boards and company pages are untouched.
    assert.equal((await browser("browser_navigate", { url: "https://www.stepstone.de/jobs/ki" })).isError, false);
    assert.equal((await browser("browser_navigate", { url: "https://job-boards.greenhouse.io/mockco/jobs/1001" })).isError, false);
    assert.deepEqual(fake.typed, []);
  });
});
