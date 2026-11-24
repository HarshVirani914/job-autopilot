// Issue #26: job-board discovery in the logged-in browser under the caps. The test plays
// the browser agent: it asks get_board_searches for the search pages, opens the mock
// site's LinkedIn-, XING-, StepStone- and Indeed-style pages (calling use_site before
// each), reads the job pages and hands them to record_board_postings. Then it follows
// the jobs to the gate and to applying: a posting that links to a company page is
// applied to there, a LinkedIn-only one is released like any other and classified on
// screen (Easy Apply itself is test/easy-apply.test.ts), and applications on XING's own
// form count against its nightly cap. The browser proxy's job-board rules are checked
// through a fake Playwright MCP.

import assert from "node:assert/strict";
import { cpSync, mkdirSync, symlinkSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { basename, join } from "node:path";
import { after, afterEach, before, describe, test, type TestContext } from "node:test";

import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { generateX25519Identity } from "age-encryption";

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
  lastAt: string | null;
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
    assert.deepEqual(linkedin.applications, { used: 0, cap: 5, remaining: 5 }, "5 Easy Apply applications a night (#71)");
    assert.equal(linkedin.searches[0]?.url, `${site.url}/boards/linkedin/jobs/search/?keywords=Werkstudent+Machine+Learning&location=Deutschland&f_TPR=r604800`);
    assert.equal(s.get("xing")?.applications.cap, 5);
    assert.equal(s.get("stepstone")?.applications.cap, 10);
    assert.equal(s.get("indeed")?.applications.cap, 10);
    assert.equal(s.get("xing")?.views.cap, null, "views are not capped on XING");
    assert.equal(s.get("stepstone")?.searches[0]?.url, `${site.url}/boards/stepstone/jobs/werkstudent-machine-learning/in-deutschland?ag=age_7`);
    assert.equal(s.get("indeed")?.searches[0]?.url, `${site.url}/boards/indeed/jobs?q=Werkstudent+Machine+Learning&l=Deutschland&fromage=7`);
  });

  test("get_board_searches lists the board read longest ago first and a stopped board last, so the agent takes turns between them", async (t) => {
    // 2026-11-23: the boards were read in their fixed order at 20 to 60 s a page, and
    // every round ended while XING was still being read: StepStone and Indeed never were.
    await kit.startServer(boardEnv(t));
    await kit.startInDiscovery();
    await kit.ok("use_site", { site: "linkedin", action: "view" });
    await kit.ok("use_site", { site: "xing", action: "view" });
    let s = await searches();
    assert.deepEqual([...s.keys()], ["stepstone", "indeed", "linkedin", "xing"], "boards not read yet come first");
    assert.equal(s.get("stepstone")?.lastAt, null);
    assert.ok(s.get("xing")?.lastAt);

    await kit.ok("use_site", { site: "stepstone", action: "view" });
    await kit.ok("report_site_warning", { site: "linkedin", kind: "login", detail: "authwall" });
    s = await searches();
    assert.deepEqual([...s.keys()], ["indeed", "xing", "stepstone", "linkedin"], "a board stopped for the night goes last");
  });

  test("postings read on the boards become jobs: company pages resolve, LinkedIn-only ones apply on LinkedIn, and warnings stop a board", async (t) => {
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
    // 4002 has only Easy Apply: applied to on LinkedIn (#71); its apply URL stays the LinkedIn page.
    assert.equal(byId(fromLinkedIn, "4002").applyOn, "board");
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
    assert.equal(byId(res, "9003").applyOn, "board");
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
  test("the morning review approves a queued LinkedIn-only job like any other (#25, #71)", async (t) => {
    const env = boardEnv(t);
    const { resumes } = await applyingRun(t, kit, {
      env,
      discover: async () => record("linkedin", (await readBoard("linkedin")).pages.filter((p) => p.id === "4002")),
      jobs: 1,
      fixFirst: 1,
      queued: 1,
    });
    const review = await startReviewUi(t, { ...env, AUTOPILOT_STATE_DB: kit.h.dbPath, AUTOPILOT_RESUMES: resumes });
    const items = (await review.json<{ items: Record<string, unknown>[] }>("/api/queued")).items;
    assert.equal(items.length, 1);
    const item = items[0];
    assert.ok(item);
    assert.equal(item["company"], "Lindo Analytics GmbH");
    assert.match(String(item["reason"]), /fit verdict fix-first/, "queued for its fit, not for being on LinkedIn");
    assert.doesNotMatch(String(item["reason"]), /LinkedIn/);
    assert.equal("applyByHand" in item, false);
    const res = await review.post(`/api/queued/${encodeURIComponent(String(item["id"]))}/approve`);
    assert.equal(res.status, 200);
    assert.equal((res.data["item"] as { decision: string }).decision, "approved");
  });

  test("a LinkedIn posting with a company page is applied to there; a LinkedIn-only one is released and applied to on LinkedIn", async (t) => {
    const env = boardEnv(t);
    await applyingRun(t, kit, {
      env,
      discover: async () => record("linkedin", (await readBoard("linkedin")).pages),
      jobs: 2,
    });
    const jobs = [...(await kit.jobs()).values()];
    assert.deepEqual(jobs.map((j) => j.state), ["released", "released"], "the gate queues no LinkedIn-only job");

    const seen = new Map<string, Handed>();
    for (let handed = (await kit.ok("next_application", { agent: "browser" })) as unknown as Handed; handed.job; ) {
      seen.set(handed.job.system, handed);
      await kit.ok("flag_job", { agent: "browser", job_id: handed.job.id, kind: "error", detail: "test: not submitted" });
      handed = (await kit.ok("next_application", { agent: "browser" })) as unknown as Handed;
    }
    // The employer's channel: 4001 links to MockCo's Greenhouse page.
    const greenhouse = seen.get("greenhouse");
    assert.ok(greenhouse?.job);
    assert.equal(greenhouse.job.applyUrl, `${site.url}/greenhouse/mockco/jobs/1001`);
    assert.equal(greenhouse.job.openCheck?.status, "open");
    assert.equal(greenhouse.runbook?.system, "greenhouse");
    // 4002 has only Easy Apply: handed out on its LinkedIn page, classified on screen.
    const linkedin = seen.get("linkedin") as (Handed & { job: { landing: { status: string } | null } | null }) | undefined;
    assert.ok(linkedin?.job);
    assert.equal(linkedin.job.applyUrl, `${site.url}/boards/linkedin/jobs/view/4002/`);
    assert.equal(linkedin.job.landing?.status, "pending");
    assert.equal(linkedin.runbook, null);
  });

  test("a LinkedIn-only job is classified on screen whatever runbooks exist: a linkedin.yml is never used", async (t) => {
    const runbooks = tempDir(t, "autopilot-runbooks-");
    cpSync(RUNBOOKS, runbooks, { recursive: true });
    // A runbook named after LinkedIn that would cover the posting's page: never used for it.
    writeFileSync(
      join(runbooks, "linkedin.yml"),
      "system: linkedin\nhosts: [www.linkedin.com]\nclosed:\n  statuses: [404]\nsuccess:\n  url_pattern: \"/jobs/view\"\nstep_cap: 5\n",
    );
    const env = { ...boardEnv(t), AUTOPILOT_RUNBOOKS: runbooks };
    await applyingRun(t, kit, {
      env,
      discover: async () => record("linkedin", (await readBoard("linkedin")).pages.filter((p) => p.id === "4002")),
      jobs: 1,
    });
    const handed = (await kit.ok("next_application", { agent: "browser" })) as unknown as Handed & { job: { landing: { status: string } | null } | null };
    assert.ok(handed.job);
    const jobId = handed.job.id;
    assert.equal(handed.job.system, "linkedin");
    assert.equal(handed.runbook, null, "no runbook until classify_landing has read the posting");
    assert.equal(handed.job.landing?.status, "pending");
    assert.deepEqual(handed.setAside, []);
    // Nothing is submitted before the posting is classified.
    refused(await kit.h.call("ready_to_submit", { agent: "browser", job_id: jobId }), /classify_landing first/);
    refused(await kit.h.call("record_submission", { agent: "browser", job_id: jobId }), /never cleared to submit/);
    const app = (await kit.ok("get_application", { job_id: jobId }))["application"] as { flag: unknown; submitClickedAt: string | null };
    assert.deepEqual([app.flag, app.submitClickedAt], [null, null]);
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

  type AgentBrowser = ((name: string, args?: Record<string, unknown>) => Promise<{ isError: boolean; text: string }>) & { tools: () => Promise<string[]> };

  async function proxied(t: TestContext, extra: Record<string, string> = {}): Promise<AgentBrowser> {
    const port = await freePort();
    const root = tempDir(t, "autopilot-proxy-");
    await kit.startServer({
      ...boardEnv(t),
      ...extra,
      AUTOPILOT_VAULT: join(root, "vault.age"),
      AUTOPILOT_VAULT_KEY: await generateX25519Identity(),
      AUTOPILOT_BROWSER_UPSTREAM: fake.origin,
      AUTOPILOT_BROWSER_PROXY: `127.0.0.1:${port}`,
    });
    const client = new Client({ name: "agent", version: "0" });
    await client.connect(new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${port}/mcp`)));
    t.after(() => client.close());
    const call = async (name: string, args: Record<string, unknown> = {}) => {
      const res = (await client.callTool({ name, arguments: args })) as CallToolResult;
      return { isError: res.isError === true, text: res.content.map((c) => (c.type === "text" ? c.text : "")).join("\n") };
    };
    return Object.assign(call, { tools: async () => (await client.listTools()).tools.map((x) => x.name) });
  }

  // The pipeline's own browser_evaluate (capture, probe, banner) goes through BrowserProxy.callTool
  // and is covered by the accounts and Easy Apply tests; the agent's HTTP traffic is limited here.
  test("the agent sees and may call only the allowed Playwright tools", async (t) => {
    const browser = await proxied(t);
    const names = await browser.tools();
    assert.ok(names.includes("browser_snapshot") && names.includes("browser_click"));
    for (const gone of ["browser_evaluate", "browser_run_code_unsafe", "browser_drop", "browser_network_requests", "browser_install"]) {
      assert.ok(!names.includes(gone), `${gone} is listed to the agent`);
    }
    fake.calls.length = 0;
    for (const name of ["browser_evaluate", "browser_run_code_unsafe", "browser_drop", "browser_network_requests", "browser_made_up"]) {
      const res = await browser(name, { function: "() => 1", code: "x" });
      assert.equal(res.isError, true, name);
      assert.match(res.text, /not one of the browser tools the agent may use/);
    }
    assert.deepEqual(fake.calls, [], "nothing reached the browser");
    assert.equal((await browser("browser_snapshot")).isError, false);
  });

  test("on every site only files under the staging folder are uploaded (no other path, no .., no link out of it) and only http(s) pages opened", async (t) => {
    const staging = tempDir(t, "autopilot-staging-");
    const outside = tempDir(t, "autopilot-private-");
    writeFileSync(join(outside, "passport.pdf"), "private");
    mkdirSync(join(staging, "job-1"));
    writeFileSync(join(staging, "job-1", "cv.pdf"), "cv");
    symlinkSync(join(outside, "passport.pdf"), join(staging, "job-1", "linked.pdf"));
    const browser = await proxied(t, { AUTOPILOT_STAGING: staging });
    await browser("browser_navigate", { url: "https://job-boards.greenhouse.io/mockco/jobs/1001" });
    fake.uploaded.length = 0;
    for (const path of [join(outside, "passport.pdf"), join(staging, "..", basename(outside), "passport.pdf"), join(staging, "job-1", "linked.pdf"), "job-1/cv.pdf", staging]) {
      const res = await browser("browser_file_upload", { paths: [join(staging, "job-1", "cv.pdf"), path] });
      assert.equal(res.isError, true, path);
      assert.match(res.text, /Only the job's own staged files/, path);
    }
    assert.deepEqual(fake.uploaded, [], "nothing outside the staging folder reached the browser");
    assert.equal((await browser("browser_file_upload", { paths: [join(staging, "job-1", "cv.pdf")] })).isError, false);
    assert.deepEqual(fake.uploaded, [[join(staging, "job-1", "cv.pdf")]]);

    // Nor is a local file, or a browser page, ever opened.
    for (const url of [`file://${join(outside, "passport.pdf")}`, "FILE:///etc/passwd", "chrome://settings/passwords", "view-source:file:///etc/hosts", "javascript:alert(1)"]) {
      const res = await browser("browser_navigate", { url });
      assert.equal(res.isError, true, url);
      assert.match(res.text, /Only http and https pages are opened/, url);
    }
    assert.equal((await browser("browser_navigate", { url: "about:blank" })).isError, false);
  });

  test("the agent's browser never opens the review UI, whose Vault page shows passwords", async (t) => {
    const browser = await proxied(t, { AUTOPILOT_REVIEW_URL: "http://127.0.0.1:6090/", AUTOPILOT_FRONT_PORTS: "18930:8930,16090:6090" });
    for (const url of [
      "http://127.0.0.1:6090/",
      "http://localhost:6090/#vault",
      "http://127.0.0.1:16090/api/vault/accounts",
      "http://[::1]:6090/",
      "http://[::ffff:127.0.0.1]:6090/",
      "http://127.1.2.3:6090/",
      "http://0.0.0.0:6090/",
    ]) {
      const res = await browser("browser_navigate", { url });
      assert.equal(res.isError, true, url);
      assert.match(res.text, /The review UI is the user's/, url);
    }
    const tab = await browser("browser_tabs", { action: "new", url: "http://127.0.0.1:6090/" });
    assert.equal(tab.isError, true);
    // Reached anyway (a link or a redirect on some page): nothing acts on it.
    fake.html = "<html><body><button>Show password</button></body></html>";
    fake.url = "http://127.0.0.1:6090/#vault";
    fake.elements = [{ role: "button", name: "Show password" }];
    await browser("browser_snapshot");
    for (const [tool, args] of [
      ["browser_click", { element: "Show password", ref: "e2" }],
      ["browser_type", { element: "Search", ref: "e3", text: "x" }],
      ["browser_press_key", { key: "Meta+c" }],
    ] as const) {
      const res = await browser(tool, args);
      assert.equal(res.isError, true, tool);
      assert.match(res.text, /this tab shows the review UI/, tool);
    }
    // Other local pages (the mock site in tests) and the web stay open.
    assert.equal((await browser("browser_navigate", { url: "http://127.0.0.1:6091/" })).isError, false);
    assert.equal((await browser("browser_navigate", { url: "https://job-boards.greenhouse.io/mockco/jobs/1001" })).isError, false);
  });

  test("the browser proxy refuses requests from web pages, so no site open on the Mac can drive the agent's Chrome", async (t) => {
    const port = await freePort();
    const root = tempDir(t, "autopilot-proxy-");
    await kit.startServer({
      ...boardEnv(t),
      AUTOPILOT_VAULT: join(root, "vault.age"),
      AUTOPILOT_VAULT_KEY: await generateX25519Identity(),
      AUTOPILOT_BROWSER_UPSTREAM: fake.origin,
      AUTOPILOT_BROWSER_PROXY: `127.0.0.1:${port}`,
    });
    fake.calls.length = 0;
    const res = await fetch(`http://127.0.0.1:${port}/mcp`, {
      method: "POST",
      headers: { "content-type": "application/json", accept: "application/json, text/event-stream", origin: "https://evil.example" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "browser_navigate", arguments: { url: "https://evil.example" } } }),
    });
    assert.equal(res.status, 403);
    assert.deepEqual(fake.calls, [], "nothing reached the browser");
  });

  test("with no job applied to through Easy Apply, LinkedIn stays read only: no Easy Apply, typing, messaging or connecting", async (t) => {
    const browser = await proxied(t);
    fake.elements = [
      { role: "button", name: "Easy Apply to Working Student AI Engineering at Lindo Analytics GmbH" },
      { role: "link", name: "Apply on company website" },
      { role: "button", name: "Save" },
      { role: "textbox", name: "Search by title" },
      { role: "button", name: "Connect" },
      { role: "button", name: "Message Lindo's recruiter" },
    ];
    await browser("browser_navigate", { url: "https://www.linkedin.com/jobs/view/4002/" });
    await browser("browser_snapshot");

    // By its label in the snapshot, whatever the agent calls it.
    for (const element of ["Easy Apply button", "the blue button"]) {
      const res = await browser("browser_click", { element, ref: "e10" });
      assert.equal(res.isError, true);
      assert.match(res.text, /an apply button on LinkedIn\. Easy Apply is clicked only on the posting of the job you hold/);
    }
    assert.equal((await browser("browser_click", { element: "Save", ref: "e12" })).isError, false);
    assert.equal((await browser("browser_click", { element: "Apply on company website", ref: "e11" })).isError, false);

    const typed = await browser("browser_type", { element: "Search by title", ref: "e13", text: "AI" });
    assert.match(typed.text, /LinkedIn is read only/);
    for (const ref of ["e14", "e15"]) {
      assert.match((await browser("browser_click", { element: "button", ref })).text, /connecting, messaging, following and profile edits are never done/);
    }
    assert.match((await browser("browser_file_upload", { paths: ["/staging/x/cv.pdf"] })).text, /LinkedIn is read only/);
    assert.match((await browser("browser_navigate", { url: "https://www.linkedin.com/messaging/thread/1/" })).text, /messaging, the network and profile pages/);
    assert.match((await browser("browser_navigate", { url: "https://www.linkedin.com/in/alex/edit/intro/" })).text, /messaging, the network and profile pages/);
    assert.match((await browser("browser_press_key", { key: "Enter" })).text, /key Enter on LinkedIn/);
    assert.equal((await browser("browser_press_key", { key: "PageDown" })).isError, false);
    assert.match((await browser("browser_navigate", { url: "https://www.linkedin.com/jobs/view/4002/apply/?openSDUIApplyFlow=true" })).text, /apply flow is opened only for the job you hold/);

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
