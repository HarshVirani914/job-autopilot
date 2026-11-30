// Discovery from a Greenhouse board and selection, driven through the pipeline server's tools:
// normalised jobs with stable ids, hard filters, paging, bot walls, and the top-N selection.

import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, afterEach, before, describe, test } from "node:test";

import { DiscoveryKit, PROFILE, expectedId, type BoardView, type JobView } from "./discovery-kit.ts";

const kit = new DiscoveryKit();
before(() => kit.before());
after(() => kit.after());
afterEach(() => kit.afterEach());

const startServer = (env: Record<string, string> = {}): Promise<void> => kit.startServer(env);
const ok = (name: string, args: Record<string, unknown> = {}): Promise<Record<string, unknown>> => kit.ok(name, args);
const startInDiscovery = (): Promise<void> => kit.startInDiscovery();
const discover = (...boards: string[]): Promise<BoardView[]> => kit.discover(...boards);
const jobs = (): Promise<Map<string, JobView>> => kit.jobs();

describe("discovery from a Greenhouse board", () => {
  test("is refused outside the discovery phase", async () => {
    await startServer();
    await ok("start_run");
    const res = await kit.h.call("run_discovery", { sources: [{ system: "greenhouse", board: "acme" }] });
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
    assert.equal(acme?.filtered, 4);

    const all = await jobs();
    const state = (id: string): [string, string | null] | undefined => {
      const j = all.get(expectedId(id));
      return j && [j.state, j.reason];
    };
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
    // Hours never filter (25–30 h passes), a remote role in Germany and full-time roles pass; "founded in
    // March 2015" is not read as a start date, and a director role whose description
    // mentions a working student programme is not a working student role.
    for (const id of ["7001001", "7001002", "7001006", "7001007", "7001009"]) assert.deepEqual(state(id), ["discovered", null], id);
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
    kit.fixtures.requests.length = 0;
    const [paged] = await discover("paged");

    assert.equal(paged?.found, 3);
    assert.deepEqual(kit.fixtures.requests, [
      "/v1/boards/paged/jobs?content=true",
      "/v1/boards/paged/jobs?content=true&page=2",
    ]);
    const ids = [...(await jobs()).keys()].sort();
    assert.deepEqual(ids, ["8001001", "8001002", "8001003"].map(expectedId).sort());
  });

  test("reports a missing board or a bot wall without failing the others", async () => {
    await startServer();
    await startInDiscovery();
    // The wall comes last: it stops the host for the rest of the run (test/limiter.test.ts).
    const [missing, acme, wall] = await discover("missing", "acme", "wall");

    assert.deepEqual([missing?.found, missing?.error], [0, "board not found (HTTP 404)"]);
    assert.equal(wall?.found, 0);
    assert.match(wall?.error ?? "", /^bot wall at 127\.0\.0\.1:\d+: HTML page instead of JSON \(HTTP 200\)$/);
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
    await kit.finishRun();

    await startInDiscovery();
    await discover("acme");
    assert.deepEqual([...(await jobs()).keys()], first);
  });

  test("a profile that cannot be read is reported as a tool error", async () => {
    await startServer({ AUTOPILOT_PROFILE: "/nonexistent/profile.yml" });
    await startInDiscovery();
    const res = await kit.h.call("run_discovery", { sources: [{ system: "greenhouse", board: "acme" }] });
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

  test("keeps the top N by score and skips the rest", async () => {
    await discoveredAcme();
    const scores = new Map([...(await jobs()).values()].map((j) => [j.id, j.score]));
    const sel = await ok("select_jobs", { limit: 2 });
    // All three working-student roles name no known must-have (0.5 coverage) and rank
    // first on role type; freshness and angle order them. Full-time roles follow.
    assert.deepEqual(sel["selected"], [expectedId("7001001"), expectedId("7001002")]);
    assert.deepEqual(sel["skipped"], ["7001007", "7001006", "7001009"].map(expectedId));
    const ranked = [...(sel["selected"] as string[]), ...(sel["skipped"] as string[])].map((id) => scores.get(id) ?? 0);
    assert.deepEqual(ranked, [...ranked].sort((a, b) => b - a), "ranked by descending score");

    const all = await jobs();
    const byState = (state: string): string[] =>
      [...all.values()].filter((j) => j.state === state).map((j) => j.id).sort();
    assert.deepEqual(byState("selected"), [expectedId("7001001"), expectedId("7001002")].sort());
    assert.equal(byState("filtered").length, 4);
    assert.deepEqual(all.get(expectedId("7001007"))?.reason, "selection: ranked 3 (score 0.6), below the top 2");
    const status = await ok("get_status");
    assert.deepEqual(status["jobCounts"], {
      ...Object.fromEntries(Object.keys(status["jobCounts"] as object).map((k) => [k, 0])),
      selected: 2,
      filtered: 4,
      skipped: 3,
    });
  });

  test("a job found on a job board is selected before better-scoring jobs from company boards", async () => {
    await startServer();
    await startInDiscovery();
    await discover("acme");
    await ok("record_board_postings", {
      site: "xing",
      postings: [
        {
          id: "x1",
          url: "https://www.xing.com/jobs/berlin-software-engineer-x1",
          title: "Software Engineer (m/w/d)",
          company: "Board Co GmbH",
          location: "Berlin, Germany",
          description: "Requirements: Kotlin, Scala, Rust, Golang, C++, C#.",
          posted_at: "2026-10-17T08:00:00Z",
          company_apply_url: null,
        },
      ],
    });
    await ok("complete_phase", { phase: "discovery" });
    const scores = new Map([...(await jobs()).values()].map((j) => [j.id, j.score]));
    const onBoard = [...(await jobs()).values()].find((j) => j.sources.some((s) => s.board === "xing"));
    assert.ok(onBoard);
    const best = Math.max(...[...scores].filter(([id]) => id !== onBoard.id).map(([, v]) => v ?? 0));
    assert.ok((scores.get(onBoard.id) ?? 1) < best, "a company-board job scores higher");
    const sel = await ok("select_jobs", { limit: 1 });
    assert.deepEqual(sel["selected"], [onBoard.id]);
  });

  test("an agent can drop a selected job only with a reason, for a few jobs, and not once it is drafting", async () => {
    await discoveredAcme();
    await ok("select_jobs", { limit: 3 });
    const [a, b] = [expectedId("7001001"), expectedId("7001002")];
    const refused = async (args: Record<string, unknown>, pattern: RegExp): Promise<void> => {
      const res = await kit.h.call("drop_job", args);
      assert.equal(res.isError, true);
      assert.match(res.text, pattern);
    };
    await refused({ job_id: a, kind: "posting-closed", detail: "closed" }, /at least 30 characters/);
    await refused({ job_id: a, kind: "already-applied", detail: "The user applied to this job by hand last week." }, /needs evidence/);
    await refused({ job_id: a, kind: "duplicate", detail: "The same role is listed twice on this board." }, /needs kept_job_id/);
    await refused({ job_id: expectedId("nope"), kind: "posting-closed", detail: "The posting page now says it is closed." }, /not part of run/);
    assert.equal((await kit.job("7001001")).state, "selected", "refused calls change nothing");

    const dropped = await ok("drop_job", { job_id: a, kind: "already-applied", detail: "The user applied to this job by hand last week.", evidence: "the user said so in chat" });
    assert.deepEqual([dropped["state"], dropped["dropped"], dropped["tracker"]], ["skipped", 1, null]);
    const job = await kit.job("7001001");
    assert.deepEqual(job.state, "skipped");
    assert.match(job.reason ?? "", /^dropped by agent \(already-applied\): .*evidence: the user said so in chat/);

    await ok("drop_job", { job_id: b, kind: "posting-closed", detail: "The posting page now says the position is filled." });
    const filtered = [...(await jobs()).values()].find((j) => j.state === "filtered");
    assert.ok(filtered);
    await refused({ job_id: filtered.id, kind: "posting-closed", detail: "The posting page now says the position is filled." }, /only a discovered or selected job/);
  });

  test("selects up to 15 by default, and a repeated call changes nothing", async () => {
    await discoveredAcme();
    const sel = await ok("select_jobs");
    assert.equal(sel["limit"], 15);
    assert.equal((sel["selected"] as string[]).length, 5);
    const again = await ok("select_jobs");
    assert.deepEqual([again["selected"], again["skipped"]], [[], []]);
    assert.equal([...(await jobs()).values()].filter((j) => j.state === "selected").length, 5);
  });

  test("is refused outside the selection phase", async () => {
    await startServer();
    await startInDiscovery();
    const res = await kit.h.call("select_jobs", {});
    assert.equal(res.isError, true);
    assert.match(res.text, /works in phase selection/);
  });
});
