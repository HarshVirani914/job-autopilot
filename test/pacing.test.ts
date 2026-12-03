// Per-site caps over the last 24 hours, human-speed pacing, and a site stopped for 24 hours at
// its first warning. The clock is injected; moving it means opening the counts again on the same
// database, as another process would.

import assert from "node:assert/strict";
import { join } from "node:path";
import { describe, test, type TestContext } from "node:test";

import { parse } from "yaml";

import { parsePipeline, SITES, type Site, type SiteAction } from "../src/pacing/config.ts";
import { PacingError, SiteLimits, type SiteView } from "../src/pacing/limits.ts";
import { Settings } from "../src/settings/store.ts";
import { tempDir } from "./temp.ts";

// November: Germany is at UTC+1.
const MON_2300 = "2026-11-16T22:00:00.000Z"; // Monday 16 November, 23:00
const TUE_0130 = "2026-11-17T00:30:00.000Z"; // 01:30 on the 17th
const TUE_2159 = "2026-11-17T21:59:59.000Z"; // one second before 24 hours after MON_2300
const TUE_2300 = "2026-11-17T22:00:00.000Z"; // 24 hours after MON_2300

const NO_PACING = "pacing:\n  min_gap_seconds: 0\n  max_gap_seconds: 0\n";

/** The counts of one database under a pipeline.yml body (none: the defaults), with the clock at `now`. */
function sitesAt(t: TestContext, now: string, yaml = "", random = 0.5) {
  const db = join(tempDir(t, "autopilot-pacing-"), "state.db");
  const config = parsePipeline(parse(yaml) ?? {}, "pipeline.yml");
  let limits = new SiteLimits(db, () => new Date(now), () => random);
  t.after(() => limits.close());
  return {
    use: (site: Site, action: SiteAction): SiteView => limits.use(config, site, action),
    view: (site: Site): SiteView => limits.view(config, site),
    report: (site: Site, kind: "checkpoint" | "verification" | "login", detail: string) => limits.report(config, site, kind, detail),
    moveTo(later: string): void {
      limits.close();
      limits = new SiteLimits(db, () => new Date(later), () => random);
    },
  };
}

const refused = (work: () => unknown, pattern: RegExp): void => assert.throws(work, (error) => error instanceof PacingError && pattern.test(error.message));

describe("caps over 24 hours", () => {
  test("LinkedIn allows 40 job-page views in 24 hours, then refuses", (t) => {
    const s = sitesAt(t, MON_2300, NO_PACING);
    for (let i = 1; i <= 40; i++) {
      const view = s.use("linkedin", "view");
      assert.equal(view.views.used, i);
      assert.equal(view.views.remaining, 40 - i);
    }
    refused(() => s.use("linkedin", "view"), /Cap reached for linkedin: 40 of 40 job-page views used in the last 24 hours; room again at 2026-11-17T22:00:00.000Z/);
    const linkedin = s.view("linkedin");
    assert.equal(linkedin.since, "2026-11-15T22:00:00.000Z");
    assert.deepEqual(linkedin.views, { used: 40, cap: 40, remaining: 0, freeAt: TUE_2300 });
  });

  test("LinkedIn takes 5 Easy Apply applications in 24 hours, paced like the others", (t) => {
    const s = sitesAt(t, MON_2300, NO_PACING);
    for (let i = 1; i <= 5; i++) assert.equal(s.use("linkedin", "apply").applications.used, i);
    refused(() => s.use("linkedin", "apply"), /Cap reached for linkedin: 5 of 5 applications/);
    assert.deepEqual(s.view("linkedin").applications, { used: 5, cap: 5, remaining: 0, freeAt: TUE_2300 });
  });

  test("a cap of 0 in the pipeline config takes no applications", (t) => {
    const s = sitesAt(t, MON_2300, `${NO_PACING}caps:\n  linkedin:\n    applications: 0\n`);
    refused(() => s.use("linkedin", "apply"), /linkedin takes no applications \(cap 0 in the pipeline config\)/);
    assert.equal(s.view("linkedin").applications.used, 0);
  });

  test("XING takes 5 applications in 24 hours, StepStone and Indeed 10 each", (t) => {
    const s = sitesAt(t, MON_2300, NO_PACING);
    for (const [name, cap] of [["xing", 5], ["stepstone", 10], ["indeed", 10]] as const) {
      for (let i = 0; i < cap; i++) s.use(name, "apply");
      refused(() => s.use(name, "apply"), new RegExp(`Cap reached for ${name}: ${cap} of ${cap} applications`));
    }
    assert.deepEqual(
      SITES.map((name) => [name, s.view(name).applications.cap, s.view(name).applications.remaining]),
      [["linkedin", 5, 5], ["xing", 5, 0], ["stepstone", 10, 0], ["indeed", 10, 0]],
    );
  });

  test("the count holds across a restart and past midnight, and an action leaves it 24 hours after it was counted", (t) => {
    const s = sitesAt(t, MON_2300, `${NO_PACING}caps:\n  xing:\n    applications: 2\n`);
    s.use("xing", "apply");
    s.moveTo(TUE_0130);
    const view = s.use("xing", "apply");
    assert.equal(view.applications.used, 2);
    assert.equal(view.applications.freeAt, TUE_2300);
    refused(() => s.use("xing", "apply"), /Cap reached for xing: 2 of 2/);

    s.moveTo(TUE_2159);
    refused(() => s.use("xing", "apply"), /Cap reached for xing: 2 of 2/);
    s.moveTo(TUE_2300);
    const next = s.use("xing", "apply");
    assert.equal(next.applications.used, 2, "the first action left the 24 hours, the second is still in");
    assert.equal(next.applications.freeAt, "2026-11-18T00:30:00.000Z");
  });

  test("caps come from the pipeline config; a missing key keeps the spec's value", (t) => {
    const s = sitesAt(t, MON_2300, `${NO_PACING}caps:\n  linkedin:\n    views: 2\n  indeed:\n    views: 1\n`);
    s.use("linkedin", "view");
    s.use("linkedin", "view");
    refused(() => s.use("linkedin", "view"), /2 of 2 job-page views/);
    s.use("indeed", "view");
    refused(() => s.use("indeed", "view"), /1 of 1 job-page views/);
    assert.deepEqual(s.view("linkedin").applications, { used: 0, cap: 5, remaining: 5, freeAt: null });
    assert.deepEqual(s.view("xing").views, { used: 0, cap: null, remaining: null, freeAt: null });
  });

  test("an invalid cap is refused when it is saved, with the problem", () => {
    const settings = Settings.memory();
    assert.throws(() => settings.set("pipeline.caps.linkedin.views", -1, "test"), /pipeline\.caps\.linkedin\.views: is a whole number from 0 to 1000/);
    assert.equal(settings.get("pipeline.caps.linkedin.views"), 40);
  });
});

describe("pacing", () => {
  test("each action draws a gap between 20 and 60 s before the next one on that site; other sites are not held", (t) => {
    // Half-way between the bounds: 40 s.
    const s = sitesAt(t, MON_2300);
    assert.equal(s.use("linkedin", "view").nextAt, "2026-11-16T22:00:40.000Z");
    refused(() => s.use("linkedin", "view"), /Too soon on linkedin: wait 40 s more, until 2026-11-16T22:00:40.000Z \(a pacing gap drawn between 20 and 60 s\)/);
    s.use("xing", "view");
    assert.equal(s.view("linkedin").views.used, 1);
    assert.equal(s.view("linkedin").nextAt, "2026-11-16T22:00:40.000Z");

    s.moveTo("2026-11-16T22:00:39.000Z");
    refused(() => s.use("linkedin", "view"), /wait 1 s more/);
    s.moveTo("2026-11-16T22:00:40.000Z");
    assert.equal(s.view("linkedin").nextAt, null);
    const second = s.use("linkedin", "view");
    assert.equal(second.views.used, 2);
    assert.equal(second.nextAt, "2026-11-16T22:01:20.000Z");
  });

  test("the gap's bounds come from the pipeline config", (t) => {
    const bounds = "pacing:\n  min_gap_seconds: 5\n  max_gap_seconds: 15\n";
    assert.equal(sitesAt(t, MON_2300, bounds, 0).use("indeed", "view").nextAt, "2026-11-16T22:00:05.000Z");
    assert.equal(sitesAt(t, MON_2300, bounds, 1).use("indeed", "view").nextAt, "2026-11-16T22:00:15.000Z");
  });

  test("a max gap below the min gap is refused when it is saved", () => {
    const settings = Settings.memory();
    assert.throws(() => settings.set("pipeline.pacing.min_gap_seconds", 90, "test"), /max_gap_seconds \(60\) is less than min_gap_seconds \(90\)/);
  });
});

describe("site warnings", () => {
  test("the first warning stops a site for 24 hours", (t) => {
    const s = sitesAt(t, MON_2300, NO_PACING);
    s.use("xing", "view");
    const report = s.report("xing", "checkpoint", "Security check page after login");
    assert.equal(report.first, true);
    assert.deepEqual(report.site.stopped, { kind: "checkpoint", detail: "Security check page after login", at: MON_2300 });
    refused(() => s.use("xing", "view"), /xing is stopped for 24 hours after a checkpoint/);
    s.use("stepstone", "view");

    const again = s.report("xing", "verification", "Code sent by mail");
    assert.equal(again.first, false);
    assert.equal(again.site.stopped?.kind, "checkpoint");

    s.moveTo(TUE_0130);
    refused(() => s.use("xing", "apply"), /stopped for 24 hours/);

    s.moveTo(TUE_2159);
    refused(() => s.use("xing", "view"), /it opens again at 2026-11-17T22:00:00.000Z/);
    s.moveTo(TUE_2300);
    assert.equal(s.use("xing", "view").stopped, null);
    assert.equal(s.report("xing", "login", "Signed out").first, true, "a stop that has ended no longer holds the first report");
  });
});
