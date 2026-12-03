// A board page is opened only with a permit: counting a search page or a job page against the
// board's caps and pacing gives one permit, and the browser guard takes it when the agent
// navigates. So the caps hold whatever the agent forgets, and search pages have a budget of their
// own next to the job-page views.

import assert from "node:assert/strict";
import { join } from "node:path";
import { describe, test, type TestContext } from "node:test";

import { applyOrigins } from "../src/applying/runbook.ts";
import { boardGuard } from "../src/boards/guard.ts";
import { pageKind } from "../src/boards/sites.ts";
import { loadPipelineConfig, type Site, type SiteAction } from "../src/pacing/config.ts";
import { SiteLimits } from "../src/pacing/limits.ts";
import { Settings } from "../src/settings/store.ts";
import { tempDir } from "./temp.ts";

const SEARCH = "https://www.linkedin.com/jobs/search/?keywords=KI&location=Deutschland";
const JOB = "https://www.linkedin.com/jobs/view/4002/";

/** The guard with the permit rule on, over fresh counts and the default settings with no pacing. */
function guarded(t: TestContext, caps: Record<string, number> = {}) {
  const settings = Settings.memory();
  settings.set("pipeline.pacing.min_gap_seconds", 0, "test");
  settings.set("pipeline.pacing.max_gap_seconds", 0, "test");
  for (const [key, value] of Object.entries(caps)) settings.set(`pipeline.caps.${key}`, value, "test");
  const limits = new SiteLimits(join(tempDir(t, "autopilot-permits-"), "state.db"));
  t.after(() => limits.close());
  const guard = boardGuard({ limits, configPath: settings, origins: applyOrigins({}) });
  const blank = { url: "about:blank", elements: new Map(), humanCheck: false } as never;
  return {
    open: (url: string, tool = "browser_navigate"): string | null => guard(tool, tool === "browser_tabs" ? { action: "new", url } : { url }, blank),
    use: (site: Site, action: SiteAction) => limits.use(loadPipelineConfig(settings), site, action),
  };
}

describe("which page is which", () => {
  test("search results pages and job pages are told apart on every board", () => {
    assert.equal(pageKind("linkedin", SEARCH), "search");
    assert.equal(pageKind("linkedin", JOB), "view");
    assert.equal(pageKind("xing", "https://www.xing.com/jobs/search?keywords=KI"), "search");
    assert.equal(pageKind("xing", "https://www.xing.com/jobs/hamburg-werkstudent-5001"), "view");
    assert.equal(pageKind("stepstone", "https://www.stepstone.de/jobs/werkstudent-ki/in-deutschland?ag=age_7"), "search");
    assert.equal(pageKind("stepstone", "https://www.stepstone.de/stellenangebote--Werkstudent-123-inline.html"), "view");
    assert.equal(pageKind("indeed", "https://de.indeed.com/jobs?q=KI&l=Deutschland"), "search");
    assert.equal(pageKind("indeed", "https://de.indeed.com/viewjob?jk=abc"), "view");
  });
});

describe("opening a board page needs a permit", () => {
  test("without one the page is refused", (t) => {
    assert.match(guarded(t).open(JOB) ?? "", /opened only after open_board_page \(open_portal_page while reading a portal\) with action view/);
  });

  test("one counted page opens exactly one page of its kind", (t) => {
    const g = guarded(t);
    g.use("linkedin", "view");
    assert.equal(g.open(JOB), null);
    // The permit is spent: the next page needs its own.
    assert.notEqual(g.open("https://www.linkedin.com/jobs/view/4003/"), null);
  });

  test("a job-page permit does not open a search page, so the two budgets stay apart", (t) => {
    const g = guarded(t);
    g.use("linkedin", "view");
    assert.match(g.open(SEARCH) ?? "", /a search results page on linkedin/);
    g.use("linkedin", "search");
    assert.equal(g.open(SEARCH), null);
  });

  test("a new tab is held to the same rule, and another board's permit does not carry over", (t) => {
    const g = guarded(t);
    g.use("xing", "view");
    assert.notEqual(g.open(JOB, "browser_tabs"), null);
    assert.equal(g.open("https://www.xing.com/jobs/hamburg-werkstudent-5001", "browser_tabs"), null);
  });

  test("pages that are not a board's are opened freely", (t) => {
    assert.equal(guarded(t).open("https://job-boards.greenhouse.io/mockco/jobs/1001"), null);
  });

  test("LinkedIn's search pages cannot use up the job-page views, and each is capped", (t) => {
    const g = guarded(t, { "linkedin.views": 2, "linkedin.searches": 1 });
    g.use("linkedin", "search");
    assert.throws(() => g.use("linkedin", "search"), /Cap reached for linkedin: 1 of 1 search-page views/);
    const seen = g.use("linkedin", "view");
    assert.deepEqual([seen.views.used, seen.views.remaining, seen.searchViews.used], [1, 1, 1]);
  });
});
