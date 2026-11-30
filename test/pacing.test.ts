// Per-site caps over the last 24 hours (a run may start at any hour), human-speed pacing, and a
// site stopped for 24 hours at its first warning. The clock is injected; moving it means restarting the server on the same state
// database, as the next tool call after a restart would see.

import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, test } from "node:test";

import { Settings } from "../src/settings/store.ts";
import { PROFILE } from "./discovery-kit.ts";
import { PipelineHarness, type ToolResult } from "./harness.ts";

// November: Germany is at UTC+1.
const MON_1500 = "2026-11-16T14:00:00.000Z"; // Monday 16 November, 15:00
const MON_2300 = "2026-11-16T22:00:00.000Z"; // 23:00
const TUE_0130 = "2026-11-17T00:30:00.000Z"; // 01:30 on the 17th
const TUE_2159 = "2026-11-17T21:59:59.000Z"; // one second before 24 hours after MON_2300
const TUE_2300 = "2026-11-17T22:00:00.000Z"; // 24 hours after MON_2300

interface Budget {
  used: number;
  cap: number | null;
  remaining: number | null;
  freeAt: string | null;
}

interface SiteView {
  site: string;
  since: string;
  views: Budget;
  applications: Budget;
  stopped: { kind: string; detail: string; at: string } | null;
  nextAt: string | null;
}

interface Limits {
  sites: SiteView[];
}

let h: PipelineHarness | undefined;

afterEach(async () => {
  await h?.dispose();
  h = undefined;
});

/** Starts a server at `now` with `config` as its pipeline.yml; no config means no file, so the built-in defaults. */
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

describe("caps over 24 hours", () => {
  test("LinkedIn allows 40 job-page views in 24 hours, then refuses", async () => {
    await serverAt(MON_2300, NO_PACING);
    await ok("start_run");
    for (let i = 1; i <= 40; i++) {
      const view = await use("linkedin", "view");
      assert.equal(view.views.used, i);
      assert.equal(view.views.remaining, 40 - i);
    }
    refused(await must().call("use_site", { site: "linkedin", action: "view" }), /Cap reached for linkedin: 40 of 40 job-page views used in the last 24 hours; room again at 2026-11-17T22:00:00.000Z/);
    const linkedin = await site("linkedin");
    assert.equal(linkedin.since, "2026-11-15T22:00:00.000Z");
    assert.deepEqual(linkedin.views, { used: 40, cap: 40, remaining: 0, freeAt: TUE_2300 });
  });

  test("LinkedIn takes 5 Easy Apply applications in 24 hours, paced like the others", async () => {
    await serverAt(MON_2300, NO_PACING);
    await ok("start_run");
    for (let i = 1; i <= 5; i++) assert.equal((await use("linkedin", "apply")).applications.used, i);
    refused(await must().call("use_site", { site: "linkedin", action: "apply" }), /Cap reached for linkedin: 5 of 5 applications/);
    assert.deepEqual((await site("linkedin")).applications, { used: 5, cap: 5, remaining: 0, freeAt: TUE_2300 });
  });

  test("a cap of 0 in the pipeline config takes no applications", async () => {
    await serverAt(MON_2300, `${NO_PACING}caps:\n  linkedin:\n    applications: 0\n`);
    await ok("start_run");
    refused(await must().call("use_site", { site: "linkedin", action: "apply" }), /linkedin takes no applications \(cap 0 in the pipeline config\)/);
    assert.equal((await site("linkedin")).applications.used, 0);
  });

  test("XING takes 5 applications in 24 hours, StepStone and Indeed 10 each", async () => {
    await serverAt(MON_2300, NO_PACING);
    await ok("start_run");
    for (const [name, cap] of [["xing", 5], ["stepstone", 10], ["indeed", 10]] as const) {
      for (let i = 0; i < cap; i++) await use(name, "apply");
      refused(await must().call("use_site", { site: name, action: "apply" }), new RegExp(`Cap reached for ${name}: ${cap} of ${cap} applications`));
    }
    const s = await limits();
    assert.deepEqual(
      s.sites.map((v) => [v.site, v.applications.cap, v.applications.remaining]),
      [["linkedin", 5, 5], ["xing", 5, 0], ["stepstone", 10, 0], ["indeed", 10, 0]],
    );
  });

  test("the count holds across a restart and past midnight, and an action leaves it 24 hours after it was counted", async () => {
    await serverAt(MON_2300, `${NO_PACING}caps:\n  xing:\n    applications: 2\n`);
    await ok("start_run");
    await use("xing", "apply");
    await moveTo(TUE_0130);
    const view = await use("xing", "apply");
    assert.equal(view.applications.used, 2);
    assert.equal(view.applications.freeAt, TUE_2300);
    refused(await must().call("use_site", { site: "xing", action: "apply" }), /Cap reached for xing: 2 of 2/);

    await moveTo(TUE_2159);
    refused(await must().call("use_site", { site: "xing", action: "apply" }), /Cap reached for xing: 2 of 2/);
    await moveTo(TUE_2300);
    const next = await use("xing", "apply");
    assert.equal(next.applications.used, 2, "the first action left the 24 hours, the second is still in");
    assert.equal(next.applications.freeAt, "2026-11-18T00:30:00.000Z");
  });

  test("a run starts at any hour, with no pipeline.yml, and an old run_window key changes nothing", async () => {
    for (const config of [undefined, "run_window:\n  enabled: true\n  start: \"22:00\"\n  end: \"07:00\"\n"]) {
      for (const at of [MON_1500, MON_2300, TUE_0130]) {
        await serverAt(at, config);
        await ok("start_run");
        await ok("complete_phase", { phase: "warm-up" });
        await must().dispose();
      }
    }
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
    assert.deepEqual(s.sites.find((v) => v.site === "linkedin")?.applications, { used: 0, cap: 5, remaining: 5, freeAt: null });
    assert.deepEqual(s.sites.find((v) => v.site === "xing")?.views, { used: 0, cap: null, remaining: null, freeAt: null });
  });

  test("an invalid cap is refused when it is saved, with the problem", () => {
    const settings = Settings.memory();
    assert.throws(() => settings.set("pipeline.caps.linkedin.views", -1, "test"), /pipeline\.caps\.linkedin\.views: is a whole number from 0 to 1000/);
    assert.equal(settings.get("pipeline.caps.linkedin.views"), 40);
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

  test("a max gap below the min gap is refused when it is saved", () => {
    const settings = Settings.memory();
    assert.throws(() => settings.set("pipeline.pacing.min_gap_seconds", 90, "test"), /pacing: max_gap_seconds \(60\) is less than min_gap_seconds \(90\)/);
  });
});

describe("site warnings", () => {
  test("the first warning stops a site for 24 hours", async () => {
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
    refused(await must().call("use_site", { site: "xing", action: "view" }), /xing is stopped for 24 hours after a checkpoint/);
    await use("stepstone", "view");

    const again = await ok("report_site_warning", { site: "xing", kind: "verification", detail: "Code sent by mail" });
    assert.equal(again["first"], false);
    assert.equal((again["site"] as SiteView).stopped?.kind, "checkpoint");

    await moveTo(TUE_0130);
    refused(await must().call("use_site", { site: "xing", action: "apply" }), /stopped for 24 hours/);

    await moveTo(TUE_2159);
    refused(await must().call("use_site", { site: "xing", action: "view" }), /it opens again at 2026-11-17T22:00:00.000Z/);
    await moveTo(TUE_2300);
    assert.equal((await use("xing", "view")).stopped, null);
    const second = await ok("report_site_warning", { site: "xing", kind: "login", detail: "Signed out" });
    assert.equal(second["first"], true, "a stop that has ended no longer holds the first report");
  });
});

