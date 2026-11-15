import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, afterEach, before, describe, test } from "node:test";

import { FixtureServer } from "./fixture-server.ts";
import { PipelineHarness } from "./harness.ts";

interface JobView {
  id: string;
  state: string;
  reason: string | null;
  title: string | null;
  company: string | null;
  location: string | null;
}

interface BoardView {
  system: string;
  board: string;
  found: number;
  added: number;
  filtered: number;
  rejected: { entry: string; reason: string }[];
  error: string | null;
}

const PROFILE = new URL("./fixtures/profile.yml", import.meta.url).pathname;
// Sunday 15 November 2026: the earliest start is 29 November (14 days' notice,
// before the cutoff day 21), and enrolment ends 31 May 2027.
const NOW = "2026-11-15T20:00:00.000Z";

/** The id the spec defines: a hash of the source and the source's own posting id. */
function expectedId(sourceId: string): string {
  return `job-${createHash("sha256").update(`greenhouse:${sourceId}`).digest("hex").slice(0, 20)}`;
}

const fixtures = new FixtureServer();
let api: string;
let h: PipelineHarness;

before(async () => {
  api = await fixtures.start();
});

after(async () => {
  await fixtures.stop();
});

afterEach(async () => {
  await h.dispose();
});

async function startServer(env: Record<string, string> = {}): Promise<void> {
  h = new PipelineHarness({ AUTOPILOT_PROFILE: PROFILE, AUTOPILOT_GREENHOUSE_API: api, AUTOPILOT_NOW: NOW, ...env });
  await h.start();
}

async function ok(name: string, args: Record<string, unknown> = {}): Promise<Record<string, unknown>> {
  const res = await h.call(name, args);
  assert.equal(res.isError, false, res.text);
  return res.data;
}

async function startInDiscovery(): Promise<void> {
  await ok("start_run");
  await ok("complete_phase", { phase: "warm-up" });
}

async function discover(...boards: string[]): Promise<BoardView[]> {
  const data = await ok("run_discovery", { sources: boards.map((board) => ({ system: "greenhouse", board })) });
  return data["boards"] as BoardView[];
}

async function jobs(): Promise<Map<string, JobView>> {
  const data = await ok("get_status");
  return new Map((data["jobs"] as JobView[]).map((j) => [j.id, j]));
}

describe("discovery from a Greenhouse board", () => {
  test("is refused outside the discovery phase", async () => {
    await startServer();
    await ok("start_run");
    const res = await h.call("run_discovery", { sources: [{ system: "greenhouse", board: "acme" }] });
    assert.equal(res.isError, true);
    assert.match(res.text, /phase warm-up; this tool works in phase discovery/);
    assert.equal((await jobs()).size, 0);
  });

  test("normalises postings into jobs with stable ids and skips malformed entries", async () => {
    await startServer();
    await startInDiscovery();
    const [acme] = await discover("acme");

    assert.equal(acme?.found, 9);
    assert.equal(acme?.added, 9);
    assert.equal(acme?.error, null);
    assert.deepEqual(acme?.rejected, [
      { entry: "7001008", reason: "missing title" },
      { entry: '"not a job"', reason: "entry is not an object" },
    ]);

    const all = await jobs();
    assert.equal(all.size, 9);
    const werkstudent = all.get(expectedId("7001001"));
    assert.deepEqual(
      werkstudent && { title: werkstudent.title, company: werkstudent.company, location: werkstudent.location },
      { title: "Werkstudent Machine Learning (m/w/d)", company: "Acme Robotics", location: "Nuremberg, Germany" },
    );
  });

  test("hard filters from profile logistics mark jobs filtered with a reason", async () => {
    await startServer();
    await startInDiscovery();
    const [acme] = await discover("acme");
    assert.equal(acme?.filtered, 5);

    const all = await jobs();
    const state = (id: string): [string, string | null] | undefined => {
      const j = all.get(expectedId(id));
      return j && [j.state, j.reason];
    };
    assert.deepEqual(state("7001002"), [
      "filtered",
      "hours: asks for at least 25 hours a week, above the 20 allowed during the semester",
    ]);
    assert.deepEqual(state("7001003"), [
      "filtered",
      "location: remote role limited to Remote, United States, outside Germany",
    ]);
    assert.deepEqual(state("7001004"), [
      "filtered",
      "start date: posting starts 2026-11-16, earliest possible start is 2026-11-29",
    ]);
    assert.deepEqual(state("7001005"), [
      "filtered",
      "study end: 12-month role from 2026-11-29 runs to 2027-11-28, past enrolment end 2027-05-31",
    ]);
    assert.deepEqual(state("7001010"), [
      "filtered",
      "location: onsite in Dubai, United Arab Emirates, outside Germany",
    ]);
    // 16–20 hours, a remote role in Germany and full-time roles pass; "founded in
    // March 2015" is not read as a start date, and a director role whose description
    // mentions a working student programme is not a working student role.
    for (const id of ["7001001", "7001006", "7001007", "7001009"]) assert.deepEqual(state(id), ["discovered", null], id);
  });

  test("on-site rules filter roles that need relocation when the profile does not relocate", async (t) => {
    const dir = mkdtempSync(join(tmpdir(), "autopilot-profile-"));
    const profile = join(dir, "profile.yml");
    writeFileSync(profile, readFileSync(PROFILE, "utf8").replace("willing: true", "willing: false"));
    await startServer({ AUTOPILOT_PROFILE: profile });
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    await startInDiscovery();
    await discover("acme");

    const all = await jobs();
    assert.deepEqual(
      [all.get(expectedId("7001006"))?.state, all.get(expectedId("7001006"))?.reason],
      ["filtered", "on-site: onsite in Berlin, Germany needs relocation, and the profile does not relocate"],
    );
    assert.equal(all.get(expectedId("7001001"))?.state, "discovered", "Nuremberg is commutable");
    assert.equal(all.get(expectedId("7001007"))?.state, "discovered", "remote needs no relocation");
  });

  test("follows pages until the board's total is reached", async () => {
    await startServer();
    await startInDiscovery();
    fixtures.requests.length = 0;
    const [paged] = await discover("paged");

    assert.equal(paged?.found, 3);
    assert.deepEqual(fixtures.requests, [
      "/v1/boards/paged/jobs?content=true",
      "/v1/boards/paged/jobs?content=true&page=2",
    ]);
    const ids = [...(await jobs()).keys()].sort();
    assert.deepEqual(ids, ["8001001", "8001002", "8001003"].map(expectedId).sort());
  });

  test("reports a missing board or a bot wall without failing the others", async () => {
    await startServer();
    await startInDiscovery();
    const [missing, wall, acme] = await discover("missing", "wall", "acme");

    assert.deepEqual([missing?.found, missing?.error], [0, "board not found (HTTP 404)"]);
    assert.equal(wall?.found, 0);
    assert.match(wall?.error ?? "", /^request failed: /);
    assert.equal(acme?.found, 9);
    assert.equal((await jobs()).size, 9);
  });

  test("a repeated call adds no duplicate jobs", async () => {
    await startServer();
    await startInDiscovery();
    await discover("acme");
    const [again] = await discover("acme");
    assert.deepEqual([again?.found, again?.added, again?.filtered], [9, 0, 0]);
    assert.equal((await jobs()).size, 9);
  });

  test("ids stay the same in the next run", async () => {
    await startServer();
    await startInDiscovery();
    await discover("acme");
    const first = [...(await jobs()).keys()];
    for (const phase of ["discovery", "selection", "tailoring", "applying", "reporting"]) {
      await ok("complete_phase", { phase });
    }

    await startInDiscovery();
    await discover("acme");
    assert.deepEqual([...(await jobs()).keys()], first);
  });

  test("a profile that cannot be read is reported as a tool error", async () => {
    await startServer({ AUTOPILOT_PROFILE: "/nonexistent/profile.yml" });
    await startInDiscovery();
    const res = await h.call("run_discovery", { sources: [{ system: "greenhouse", board: "acme" }] });
    assert.equal(res.isError, true);
    assert.match(res.text, /Cannot read profile logistics from \/nonexistent\/profile\.yml/);
  });
});

describe("selection", () => {
  async function discoveredAcme(): Promise<void> {
    await startServer();
    await startInDiscovery();
    await discover("acme");
    await ok("complete_phase", { phase: "discovery" });
  }

  test("keeps the top N by newest posting and skips the rest", async () => {
    await discoveredAcme();
    const sel = await ok("select_jobs", { limit: 2 });
    assert.deepEqual(sel["selected"], [expectedId("7001001"), expectedId("7001006")]);
    assert.deepEqual(sel["skipped"], [expectedId("7001007"), expectedId("7001009")]);

    const all = await jobs();
    const byState = (state: string): string[] =>
      [...all.values()].filter((j) => j.state === state).map((j) => j.id).sort();
    assert.deepEqual(byState("selected"), [expectedId("7001001"), expectedId("7001006")].sort());
    assert.equal(byState("filtered").length, 5);
    assert.deepEqual(all.get(expectedId("7001007"))?.reason, "selection: ranked 3, below the top 2");
    const status = await ok("get_status");
    assert.deepEqual(status["jobCounts"], {
      ...Object.fromEntries(Object.keys(status["jobCounts"] as object).map((k) => [k, 0])),
      selected: 2,
      filtered: 5,
      skipped: 2,
    });
  });

  test("selects up to 15 by default, and a repeated call changes nothing", async () => {
    await discoveredAcme();
    const sel = await ok("select_jobs");
    assert.equal(sel["limit"], 15);
    assert.equal((sel["selected"] as string[]).length, 4);
    const again = await ok("select_jobs");
    assert.deepEqual([again["selected"], again["skipped"]], [[], []]);
    assert.equal([...(await jobs()).values()].filter((j) => j.state === "selected").length, 4);
  });

  test("is refused outside the selection phase", async () => {
    await startServer();
    await startInDiscovery();
    const res = await h.call("select_jobs", {});
    assert.equal(res.isError, true);
    assert.match(res.text, /works in phase selection/);
  });
});
