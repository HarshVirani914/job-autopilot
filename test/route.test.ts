// Issue #108: with route_board_jobs, selection follows each top job found on a job board
// to its application form before it is tailored. The test plays the browser agent in
// phase selection: next_route hands it the job, it opens the posting in its tab (the fake
// Playwright MCP behind the real proxy), follows the mock site's pages, and record_route
// reads the page through the proxy itself. A job with no way to apply is skipped and the
// next best takes its place; the employer's own description replaces the board's for
// tailoring; applying starts on the form that was found.

import assert from "node:assert/strict";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { after, afterEach, before, describe, test, type TestContext } from "node:test";

import { BOARD_POSTINGS, canonicalUrl } from "../src/mock-site/boards.ts";
import { RunStore } from "../src/pipeline/store.ts";
import { startMockSite, type MockSite } from "../src/mock-site/server.ts";
import { applyingRun, refused, tempDir, type AgentBrowser, type Handed } from "./applying-kit.ts";
import { DiscoveryKit, NOW, SEARCH } from "./discovery-kit.ts";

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

interface NextRoute {
  job: { id: string; title: string; company: string; postingUrl: string; description: string | null } | null;
  done: boolean;
  selected: number;
  limit: number;
  pending: number;
}

/** The mock site's boards, search.yml with route_board_jobs on, and no pacing waits. */
function env(t: TestContext): Record<string, string> {
  const dir = tempDir(t, "autopilot-route-");
  const pipeline = join(dir, "pipeline.yml");
  writeFileSync(pipeline, "run_window:\n  enabled: false\npacing:\n  min_gap_seconds: 0\n  max_gap_seconds: 0\n");
  const search = join(dir, "search.yml");
  writeFileSync(search, `${readFileSync(SEARCH, "utf8")}\nroute_board_jobs: true\n`);
  return {
    AUTOPILOT_PIPELINE: pipeline,
    AUTOPILOT_SEARCH: search,
    AUTOPILOT_LINKEDIN_BOARDS: `${site.url}/boards/linkedin`,
    AUTOPILOT_XING_BOARDS: `${site.url}/boards/xing`,
    AUTOPILOT_GREENHOUSE_BOARDS: `${site.url}/greenhouse`,
    AUTOPILOT_PERSONIO_BOARDS: `${site.url}/personio/mockgmbh`,
  };
}

/** Reads XING postings' job pages as the discovery agent does, and records them. */
async function record(ids: string[]): Promise<void> {
  const postings = [];
  for (const id of ids) {
    const p = BOARD_POSTINGS.xing.find((x) => x.id === id);
    assert.ok(p, `mock posting xing ${id}`);
    const canonical = canonicalUrl("xing", p);
    const body = await (await fetch(`${site.url}/boards/xing${new URL(canonical).pathname}`)).text();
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
  await kit.ok("record_board_postings", { site: "xing", postings });
}

/** Opens `url` in the agent's tab, showing what the mock site serves there (after its redirects). */
async function open(browser: AgentBrowser, url: string): Promise<string> {
  const res = await fetch(url);
  await browser.show(res.url, await res.text());
  return res.url;
}

/** Opens the posting and follows its apply button to the page it leads to. */
async function follow(browser: AgentBrowser, postingUrl: string): Promise<string> {
  await open(browser, postingUrl);
  const href = /data-apply="(?:board|company|linkedin)" href="([^"]+)"/.exec(browser.fake.html)?.[1];
  assert.ok(href, `the page at ${postingUrl} has an apply button`);
  return open(browser, new URL(href.replaceAll("&amp;", "&"), postingUrl).toString());
}

async function nextRoute(limit?: number): Promise<NextRoute> {
  return (await kit.ok("next_route", { agent: "browser", ...(limit ? { limit } : {}) })) as unknown as NextRoute;
}

async function route(jobId: string, outcome: "page" | "found" | "none", detail?: string): Promise<Record<string, unknown>> {
  return kit.ok("record_route", { agent: "browser", job_id: jobId, outcome, ...(detail ? { detail } : {}) });
}

const EMPLOYER_TEXT = "Bei Nordlicht entwickelst du Bildverarbeitung für autonome Lagerroboter. ".repeat(12);
const FORM = `<html><body><h1>Bewerbung</h1><form action="/careers/nordlicht/jobs/88/submit" method="post"><input type="file" name="cv"><button type="submit">Bewerbung absenden</button></form></body></html>`;

describe("routes (#108)", () => {
  test("a board job is followed to its application form before it is tailored, and applied to there", async (t) => {
    let formUrl = "";
    const { browser, resumes } = await applyingRun(t, kit, {
      env: env(t),
      discover: () => record(["5006"]),
      jobs: 1,
      route: async (b) => {
        refused(await kit.h.call("complete_phase", { phase: "selection" }), /application page/);
        const next = await nextRoute(1);
        assert.ok(next.job, JSON.stringify(next));
        assert.deepEqual([next.selected, next.pending], [0, 1], "not selected before its form is found");
        const careers = await follow(b, next.job.postingUrl);
        assert.equal(careers, `${site.url}/careers/nordlicht/jobs/88`);
        refused(await kit.h.call("record_route", { agent: "browser", job_id: next.job.id, outcome: "found" }), /no application form.*follow/is);

        // The employer's own job page: its description is kept for tailoring.
        await b.show(careers, `<html><body><main><h1>Werkstudent Computer Vision</h1><p>${EMPLOYER_TEXT}</p><a href="${careers}/apply">Jetzt bewerben</a></main></body></html>`);
        const page = await route(next.job.id, "page");
        assert.ok((page["descriptionChars"] as number) > 400);

        formUrl = `${careers}/apply`;
        await b.show(formUrl, FORM);
        const found = await route(next.job.id, "found");
        assert.deepEqual([found["status"], found["kind"], found["url"]], ["found", "form", formUrl]);
        const done = await nextRoute(1);
        assert.deepEqual([done.job, done.done, done.selected], [null, true, 1]);
      },
    });

    const handed = (await kit.ok("next_application", { agent: "browser" })) as unknown as Handed & { job: { applyUrl: string; folder: string } };
    assert.ok(handed.job);
    assert.equal(handed.job.applyUrl, formUrl, "applying starts on the form selection found");
    const posting = readFileSync(join(resumes, "applications", handed.job.folder, "job_posting.md"), "utf8");
    assert.match(posting, /autonome Lagerroboter/, "tailored from the employer's own description");

    await browser.show(formUrl, FORM);
    const c = await kit.ok("classify_landing", { agent: "browser", job_id: handed.job.id });
    assert.deepEqual([c["kind"], c["next"], c["system"]], ["runbook", "apply", "generic"]);
  });

  test("a board job with no way to apply is skipped, and the next best takes its place", async (t) => {
    const routed: string[] = [];
    await applyingRun(t, kit, {
      env: env(t),
      discover: () => record(["5006", "5008"]),
      jobs: 1,
      route: async (b) => {
        const first = await nextRoute(1);
        assert.ok(first.job);
        routed.push(first.job.id);
        const res = await route(first.job.id, "none", "the careers page lists only an e-mail address");
        assert.equal(res["status"], "none");

        const second = await nextRoute(1);
        assert.ok(second.job, "the spare is handed out in its place");
        assert.notEqual(second.job.id, first.job.id);
        routed.push(second.job.id);
        await open(b, second.job.postingUrl);
        await b.show(`${site.url}/careers/somewhere/apply`, FORM);
        await route(second.job.id, "found");
        assert.equal((await nextRoute(1)).done, true);
      },
    });
    const first = (await kit.ok("get_status", { states: ["skipped"] }))["jobs"] as { id: string; reason: string | null }[];
    const skipped = first.find((j) => j.id === routed[0]);
    assert.match(skipped?.reason ?? "", /no application found: the careers page lists only an e-mail address/);
  });

  test("an approved queued job keeps the application page selection found when a later night releases it", async (t) => {
    let formUrl = "";
    const { browser } = await applyingRun(t, kit, {
      env: env(t),
      discover: () => record(["5006"]),
      jobs: 1,
      queued: 1,
      fixFirst: 1,
      route: async (b) => {
        const next = await nextRoute(1);
        assert.ok(next.job, JSON.stringify(next));
        const careers = await follow(b, next.job.postingUrl);
        formUrl = `${careers}/apply`;
        await b.show(formUrl, FORM);
        await route(next.job.id, "found");
      },
    });
    const first = ((await kit.ok("get_status"))["run"] as { id: string }).id;
    const [jobId] = [...(await kit.jobs()).keys()];
    assert.ok(jobId);
    await kit.ok("complete_phase", { phase: "applying" });
    await kit.ok("complete_phase", { phase: "reporting" });

    // The user approves it in the morning review (its own process; the review tests drive that API).
    const store = new RunStore(kit.h.dbPath);
    try {
      store.queue.decideQueued(first, jobId, "approved");
    } finally {
      store.close();
    }

    // Tonight's run releases it: the form found for it before is where applying starts, with no second trip through the board.
    await kit.restartAt(new Date(Date.parse(NOW) + 12 * 3_600_000).toISOString());
    await kit.ok("start_run");
    for (const phase of ["warm-up", "discovery", "selection", "tailoring"]) await kit.ok("complete_phase", { phase });
    const handed = (await kit.ok("next_application", { agent: "browser" })) as unknown as Handed & { job: { id: string; applyUrl: string; system: string } | null };
    assert.equal(handed.job?.id, jobId);
    assert.equal(handed.job?.applyUrl, formUrl);
    assert.notEqual(handed.job?.system, "xing");
    await browser.show(formUrl, FORM);
  });

  test("a job whose application page is already known is selected at once, without a route", async (t) => {
    await applyingRun(t, kit, {
      env: env(t),
      discover: () => record(["5003"]),
      jobs: 1,
      route: async () => {
        const next = await nextRoute(1);
        assert.deepEqual([next.job, next.done, next.selected], [null, true, 1], "its Greenhouse page is known from the posting");
      },
    });
  });
});
