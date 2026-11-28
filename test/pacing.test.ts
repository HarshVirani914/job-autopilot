// Issue #18: per-site daily caps, the 22:00 to 07:00 run window with carry-over of
// unfinished jobs, human-speed pacing, and a site stopped for the night at its first
// warning. The clock is injected with AUTOPILOT_NOW; moving it means restarting the
// server on the same state database, as the next tool call after a restart would see.

import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { after, afterEach, before, describe, test } from "node:test";

import { DiscoveryKit, PROFILE } from "./discovery-kit.ts";
import { PipelineHarness, type ToolResult } from "./harness.ts";

// November: Germany is at UTC+1.
const MON_2100 = "2026-11-16T20:00:00.000Z"; // Monday 16 November, 21:00: window closed
const MON_2300 = "2026-11-16T22:00:00.000Z"; // 23:00: the night of the 16th
const TUE_0130 = "2026-11-17T00:30:00.000Z"; // 01:30 on the 17th: still the night of the 16th
const TUE_0659 = "2026-11-17T05:59:00.000Z"; // 06:59: last minute of the window
const TUE_0730 = "2026-11-17T06:30:00.000Z"; // 07:30: window closed
const TUE_2230 = "2026-11-17T21:30:00.000Z"; // 22:30: the night of the 17th

interface Budget {
  used: number;
  cap: number | null;
  remaining: number | null;
}

interface SiteView {
  site: string;
  night: string;
  views: Budget;
  applications: Budget;
  stopped: { kind: string; detail: string; at: string } | null;
  nextAt: string | null;
}

interface Limits {
  window: {
    enabled: boolean;
    timezone: string;
    start: string;
    end: string;
    open: boolean;
    night: string;
    opensAt: string | null;
    closesAt: string | null;
  };
  sites: SiteView[];
}

let h: PipelineHarness | undefined;

afterEach(async () => {
  await h?.dispose();
  h = undefined;
});

/** Starts a server at `now` with `config` as its pipeline.yml; no config means no file, so the spec's values. */
async function serverAt(now: string, config?: string, env: Record<string, string> = {}): Promise<PipelineHarness> {
  h = new PipelineHarness();
  const path = join(h.dir, "pipeline.yml");
  if (config !== undefined) writeFileSync(path, config);
  // The fixture profile, so next_application never reads the Mac's ../Resumes (absent on CI).
  h.env = { AUTOPILOT_NOW: now, AUTOPILOT_PIPELINE: path, AUTOPILOT_PROFILE: PROFILE, ...env };
  await h.start();
  return h;
}

/** Restarts the server on the same state database with its clock at `now`. */
async function moveTo(now: string): Promise<void> {
  const harness = must();
  harness.env = { ...harness.env, AUTOPILOT_NOW: now };
  await harness.restart();
}

function must(): PipelineHarness {
  if (!h) throw new Error("no server");
  return h;
}

async function ok(name: string, args: Record<string, unknown> = {}): Promise<Record<string, unknown>> {
  const res = await must().call(name, args);
  assert.equal(res.isError, false, res.text);
  return res.data;
}

function refused(res: ToolResult, pattern: RegExp): void {
  assert.equal(res.isError, true, `expected a refusal, got ${res.text}`);
  assert.match(res.text, pattern);
}

async function use(site: string, action: string): Promise<SiteView> {
  return (await ok("use_site", { site, action }))["site"] as SiteView;
}

async function limits(): Promise<Limits> {
  return (await ok("get_site_limits")) as unknown as Limits;
}

async function site(name: string): Promise<SiteView> {
  const view = (await limits()).sites.find((s) => s.site === name);
  assert.ok(view, `no site ${name}`);
  return view;
}

const NO_PACING = "pacing:\n  min_gap_seconds: 0\n  max_gap_seconds: 0\n";

describe("daily caps", () => {
  test("LinkedIn allows 40 job-page views a night, then refuses", async () => {
    await serverAt(MON_2300, NO_PACING);
    await ok("start_run");
    for (let i = 1; i <= 40; i++) {
      const view = await use("linkedin", "view");
      assert.equal(view.views.used, i);
      assert.equal(view.views.remaining, 40 - i);
    }
    refused(await must().call("use_site", { site: "linkedin", action: "view" }), /Daily cap reached for linkedin: 40 of 40 job-page views/);
    const linkedin = await site("linkedin");
    assert.equal(linkedin.night, "2026-11-16");
    assert.deepEqual(linkedin.views, { used: 40, cap: 40, remaining: 0 });
  });

  test("LinkedIn takes 5 Easy Apply applications a night (#71), paced like the others", async () => {
    await serverAt(MON_2300, NO_PACING);
    await ok("start_run");
    for (let i = 1; i <= 5; i++) assert.equal((await use("linkedin", "apply")).applications.used, i);
    refused(await must().call("use_site", { site: "linkedin", action: "apply" }), /Daily cap reached for linkedin: 5 of 5 applications/);
    assert.deepEqual((await site("linkedin")).applications, { used: 5, cap: 5, remaining: 0 });
  });

  test("a cap of 0 in the pipeline config takes no applications", async () => {
    await serverAt(MON_2300, `${NO_PACING}caps:\n  linkedin:\n    applications: 0\n`);
    await ok("start_run");
    refused(await must().call("use_site", { site: "linkedin", action: "apply" }), /linkedin takes no applications \(cap 0 in the pipeline config\)/);
    assert.equal((await site("linkedin")).applications.used, 0);
  });

  test("XING takes 5 applications a night, StepStone and Indeed 10 each", async () => {
    await serverAt(MON_2300, NO_PACING);
    await ok("start_run");
    for (const [name, cap] of [["xing", 5], ["stepstone", 10], ["indeed", 10]] as const) {
      for (let i = 0; i < cap; i++) await use(name, "apply");
      refused(await must().call("use_site", { site: name, action: "apply" }), new RegExp(`Daily cap reached for ${name}: ${cap} of ${cap} applications`));
    }
    const s = await limits();
    assert.deepEqual(
      s.sites.map((v) => [v.site, v.applications.cap, v.applications.remaining]),
      [["linkedin", 5, 5], ["xing", 5, 0], ["stepstone", 10, 0], ["indeed", 10, 0]],
    );
  });

  test("a night's count holds past midnight and across a restart, and the next night starts at zero", async () => {
    await serverAt(MON_2300, `${NO_PACING}caps:\n  xing:\n    applications: 2\n`);
    await ok("start_run");
    await use("xing", "apply");
    await moveTo(TUE_0130);
    const view = await use("xing", "apply");
    assert.equal(view.night, "2026-11-16");
    assert.equal(view.applications.used, 2);
    refused(await must().call("use_site", { site: "xing", action: "apply" }), /Daily cap reached for xing: 2 of 2/);

    await moveTo(TUE_2230);
    await ok("resume_run");
    const next = await use("xing", "apply");
    assert.equal(next.night, "2026-11-17");
    assert.equal(next.applications.used, 1);
  });

  test("caps come from the pipeline config; a missing key keeps the spec's value", async () => {
    await serverAt(MON_2300, `${NO_PACING}caps:\n  linkedin:\n    views: 2\n  indeed:\n    views: 1\n`);
    await ok("start_run");
    await use("linkedin", "view");
    await use("linkedin", "view");
    refused(await must().call("use_site", { site: "linkedin", action: "view" }), /2 of 2 job-page views/);
    await use("indeed", "view");
    refused(await must().call("use_site", { site: "indeed", action: "view" }), /1 of 1 job-page views/);
    const s = await limits();
    assert.deepEqual(s.sites.find((v) => v.site === "linkedin")?.applications, { used: 0, cap: 5, remaining: 5 });
    assert.deepEqual(s.sites.find((v) => v.site === "xing")?.views, { used: 0, cap: null, remaining: null });
  });

  test("an invalid pipeline config is refused with the problem", async () => {
    await serverAt(MON_2300, "caps:\n  linkedin:\n    views: -1\n");
    refused(await must().call("get_site_limits"), /pipeline config .* is invalid: caps\.linkedin\.views/);
    refused(await must().call("start_run"), /is invalid/);
  });

  test("site work needs a running run", async () => {
    await serverAt(MON_2300);
    refused(await must().call("use_site", { site: "xing", action: "view" }), /No run is open/);
    await ok("start_run");
    await ok("stop_run");
    refused(await must().call("use_site", { site: "xing", action: "view" }), /stopped; resume it first/);
  });
});

describe("pacing", () => {
  test("each action draws a gap between 20 and 60 s before the next one on that site; other sites are not held", async () => {
    // Half-way between the bounds: 40 s.
    await serverAt(MON_2300, undefined, { AUTOPILOT_PACING_RANDOM: "0.5" });
    await ok("start_run");
    const first = await use("linkedin", "view");
    assert.equal(first.nextAt, "2026-11-16T22:00:40.000Z");
    refused(await must().call("use_site", { site: "linkedin", action: "view" }), /Too soon on linkedin: wait 40 s more, until 2026-11-16T22:00:40.000Z \(a pacing gap drawn between 20 and 60 s\)/);
    await use("xing", "view");
    const linkedin = await site("linkedin");
    assert.equal(linkedin.views.used, 1);
    assert.equal(linkedin.nextAt, "2026-11-16T22:00:40.000Z");

    await moveTo("2026-11-16T22:00:39.000Z");
    refused(await must().call("use_site", { site: "linkedin", action: "view" }), /wait 1 s more/);
    await moveTo("2026-11-16T22:00:40.000Z");
    assert.equal((await site("linkedin")).nextAt, null);
    const second = await use("linkedin", "view");
    assert.equal(second.views.used, 2);
    assert.equal(second.nextAt, "2026-11-16T22:01:20.000Z");
  });

  test("the gap's bounds come from the pipeline config", async () => {
    const bounds = "pacing:\n  min_gap_seconds: 5\n  max_gap_seconds: 15\n";
    await serverAt(MON_2300, bounds, { AUTOPILOT_PACING_RANDOM: "0" });
    await ok("start_run");
    assert.equal((await use("indeed", "view")).nextAt, "2026-11-16T22:00:05.000Z");
    await must().dispose();
    await serverAt(MON_2300, bounds, { AUTOPILOT_PACING_RANDOM: "1" });
    await ok("start_run");
    assert.equal((await use("indeed", "view")).nextAt, "2026-11-16T22:00:15.000Z");
  });

  test("a config whose max gap is below its min gap is refused", async () => {
    await serverAt(MON_2300, "pacing:\n  min_gap_seconds: 90\n");
    refused(await must().call("get_site_limits"), /pacing: max_gap_seconds \(60\) is less than min_gap_seconds \(90\)/);
  });
});

describe("site warnings", () => {
  test("the first warning stops a site for the rest of the night", async () => {
    await serverAt(MON_2300, NO_PACING);
    await ok("start_run");
    await use("xing", "view");
    const report = await ok("report_site_warning", { site: "xing", kind: "checkpoint", detail: "Security check page after login" });
    assert.equal(report["first"], true);
    assert.deepEqual((report["site"] as SiteView).stopped, {
      kind: "checkpoint",
      detail: "Security check page after login",
      at: MON_2300,
    });
    refused(await must().call("use_site", { site: "xing", action: "view" }), /xing is stopped for the night of 2026-11-16 after a checkpoint/);
    await use("stepstone", "view");

    const again = await ok("report_site_warning", { site: "xing", kind: "verification", detail: "Code sent by mail" });
    assert.equal(again["first"], false);
    assert.equal((again["site"] as SiteView).stopped?.kind, "checkpoint");

    await moveTo(TUE_0130);
    refused(await must().call("use_site", { site: "xing", action: "apply" }), /stopped for the night of 2026-11-16/);

    await moveTo(TUE_2230);
    await ok("resume_run");
    assert.equal((await use("xing", "view")).stopped, null);
  });

  test("a warning can be reported outside the window", async () => {
    await serverAt(TUE_0730);
    const report = await ok("report_site_warning", { site: "linkedin", kind: "warning", detail: "Unusual activity notice" });
    assert.equal((report["site"] as SiteView).night, "2026-11-17");
  });
});

describe("run window", () => {
  test("defaults to 22:00 to 07:00 in Germany", async () => {
    await serverAt(MON_2100);
    const w = (await limits()).window;
    assert.deepEqual(w, {
      enabled: true,
      timezone: "Europe/Berlin",
      start: "22:00",
      end: "07:00",
      open: false,
      night: "2026-11-16",
      opensAt: "2026-11-16T21:00:00.000Z",
      closesAt: null,
    });
    await moveTo(TUE_0659);
    const open = (await limits()).window;
    assert.equal(open.open, true);
    assert.equal(open.night, "2026-11-16");
    assert.equal(open.closesAt, "2026-11-17T06:00:00.000Z");
  });

  test("the window closes at 07:00 local time across a daylight-saving change", async () => {
    // Saturday 27 March 2027, 22:00 CET; the clocks go forward at 02:00, so 07:00 is 05:00 UTC.
    await serverAt("2027-03-27T21:00:00.000Z");
    const w = (await limits()).window;
    assert.equal(w.open, true);
    assert.equal(w.closesAt, "2027-03-28T05:00:00.000Z");
  });

  test("work outside the window is refused; reading status is not", async () => {
    await serverAt(MON_2100);
    refused(await must().call("start_run"), /Outside the run window \(22:00 to 07:00 Europe\/Berlin\): start_run .* opens at 2026-11-16T21:00:00.000Z/);
    const status = await ok("get_status");
    assert.equal(status["run"], null);
    await moveTo(MON_2300);
    await ok("start_run");
  });

  test("an apply-only run (Apply now, #104) works outside the window; a normal run there is still refused", async () => {
    await serverAt(MON_2100);
    refused(await must().call("start_run"), /Outside the run window/);
    const run = (await ok("start_run", { apply_only: true }))["run"] as { phase: string; applyOnly: boolean };
    assert.deepEqual([run.phase, run.applyOnly], ["applying", true]);
    await ok("next_application", { agent: "browser" });
    await ok("complete_phase", { phase: "applying" });
    await ok("complete_phase", { phase: "reporting" });
    refused(await must().call("start_run"), /Outside the run window/);
  });

  test("the window can be turned off", async () => {
    await serverAt(MON_2100, "run_window:\n  enabled: false\n");
    await ok("start_run");
    await ok("complete_phase", { phase: "warm-up" });
  });

  test("a configured window replaces the default", async () => {
    await serverAt(MON_2100, 'run_window:\n  start: "20:30"\n  end: "06:00"\n');
    await ok("start_run");
    await moveTo(TUE_0659);
    refused(await must().call("complete_phase", { phase: "warm-up" }), /Outside the run window \(20:30 to 06:00/);
  });
});

describe("carry-over", () => {
  const kit = new DiscoveryKit();
  before(() => kit.before());
  after(() => kit.after());
  afterEach(() => kit.afterEach());

  test("when the window closes the run stops, and its unfinished jobs carry over to the next night", async () => {
    await kit.startServer({ AUTOPILOT_NOW: MON_2300, AUTOPILOT_PIPELINE: "does-not-exist/pipeline.yml" });
    await kit.startInDiscovery();
    await kit.discover("acme");
    const before = await kit.ok("get_status", { states: ["discovered", "filtered"] });
    const jobs = before["jobs"] as { id: string; state: string }[];
    assert.ok(jobs.length > 0);

    await kit.restartAt(TUE_0730);
    refused(await kit.h.call("complete_phase", { phase: "discovery" }), /Outside the run window.*was stopped in phase discovery; resume_run in the next window/);
    const stopped = await kit.ok("get_status", { states: ["discovered", "filtered"] });
    const run = stopped["run"] as { status: string; phase: string; stopReason: string };
    assert.equal(run.status, "stopped");
    assert.equal(run.phase, "discovery");
    assert.match(run.stopReason, /run window closed/);
    assert.deepEqual(stopped["jobs"], before["jobs"]);
    refused(await kit.h.call("resume_run"), /Outside the run window.*is stopped in phase discovery/);

    await kit.restartAt(TUE_2230);
    refused(await kit.h.call("start_run"), /resume or finish it/);
    const resumed = (await kit.ok("resume_run"))["run"] as { status: string; phase: string };
    assert.deepEqual([resumed.status, resumed.phase], ["running", "discovery"]);
    const after = await kit.ok("get_status", { states: ["discovered", "filtered"] });
    assert.deepEqual(after["jobs"], before["jobs"]);
    await kit.ok("complete_phase", { phase: "discovery" });
  });
});
