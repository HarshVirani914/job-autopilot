// Issue #39: the pipelined overnight run. Discovery reads in the background
// (start_discovery) while jobs selected early are drafted and released jobs applied to,
// one at a time; selection fills the rest at the end; a time budget stops discovery and
// carries unread sources over to the next run; stop and restart continue mid-pipeline.
// Sources are fixture servers (one per system, so one host each), tailoring runs the
// fixture Resumes scripts, and applying runs against the mock application site in a dry
// run. The Lever fixture server is held to keep a board's read in flight.

import assert from "node:assert/strict";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { after, afterEach, before, describe, test, type TestContext } from "node:test";

import { parse, stringify } from "yaml";

import { startMockSite, type MockSite } from "../src/mock-site/server.ts";
import { applyingEnv, draft, refused, tempDir, type Handed } from "./applying-kit.ts";
import { DiscoveryKit, SEARCH, type System } from "./discovery-kit.ts";

const kit = new DiscoveryKit();
let site: MockSite;
before(async () => {
  await kit.before();
  site = await startMockSite();
});
after(async () => {
  await site.close();
  await kit.after();
});
afterEach(async () => {
  site.reset();
  await kit.afterEach();
});

interface DiscoveryView {
  round: number | null;
  state: string;
  sources: number;
  alreadyRead: number;
  read: number;
  left: number;
  added: number;
  selected: number;
  unread: { system: string; board: string }[];
  errors: { system: string; board: string; error: string }[];
}

interface Source {
  system: System;
  board: string;
}

/** The test search config with these sources and settings. */
function searchConfig(t: TestContext, sources: Source[], settings: Record<string, unknown>): string {
  const base = parse(readFileSync(SEARCH, "utf8")) as Record<string, unknown>;
  const doc: Record<string, unknown> = { ...base, sources, ...settings };
  // rate_limit settings add to the test config's fast limits.
  if (settings["rate_limit"]) doc["rate_limit"] = { ...(base["rate_limit"] as object), ...(settings["rate_limit"] as object) };
  const path = join(tempDir(t, "autopilot-search-"), "search.yml");
  writeFileSync(path, stringify(doc));
  return path;
}

/** Starts the server for drafting and applying on the mock site, with this search config. */
async function startServer(t: TestContext, sources: Source[], settings: Record<string, unknown>): Promise<void> {
  const { env } = applyingEnv(t);
  await kit.startServer({
    ...env,
    AUTOPILOT_SEARCH: searchConfig(t, sources, settings),
    AUTOPILOT_GREENHOUSE_BOARDS: `${site.url}/greenhouse`,
  });
}

async function discovery(): Promise<DiscoveryView> {
  return (await kit.ok("get_discovery")) as unknown as DiscoveryView;
}

/** Polls get_discovery until `done` holds, for up to 10 s. */
async function discoveryUntil(done: (d: DiscoveryView) => boolean): Promise<DiscoveryView> {
  const deadline = Date.now() + 10_000;
  for (;;) {
    const d = await discovery();
    if (done(d)) return d;
    assert.ok(Date.now() < deadline, `discovery did not get there: ${JSON.stringify(d)}`);
    await new Promise((r) => setTimeout(r, 50));
  }
}

async function states(): Promise<Map<string, string>> {
  return new Map([...(await kit.jobs()).values()].map((j) => [j.id, j.state]));
}

function count(jobs: Map<string, string>, state: string): number {
  return [...jobs.values()].filter((s) => s === state).length;
}

const MOCKCO = { system: "greenhouse", board: "mockco" } as const;
const SLOW = { system: "lever", board: "acme" } as const;

describe("the pipelined run", () => {
  test("discovery stops once batch_size jobs are selected; drafting and applying go on and unread sources carry over", async (t) => {
    await startServer(t, [MOCKCO, SLOW], { batch_size: 2, early_select_score: 0 });
    const release = kit.servers.lever.hold();
    t.after(release);
    await kit.ok("start_run", { dry_run: true });
    await kit.ok("complete_phase", { phase: "warm-up" });

    const started = (await kit.ok("start_discovery")) as unknown as DiscoveryView;
    assert.equal(started.state, "reading");
    assert.equal(started.sources, 2);
    // MockCo's board fills the batch while Lever's read is held: discovery does not wait for it.
    const full = await discoveryUntil((d) => d.state === "batch-full");
    assert.equal(full.read, 1);
    assert.equal(full.selected, 2, "running selection stops at batch_size");
    assert.deepEqual(full.unread, [SLOW], "Lever's board carries over");
    assert.equal(((await kit.ok("get_status"))["run"] as { phase: string }).phase, "tailoring", "discovery and selection were completed");
    const boards = await kit.ok("get_board_searches");
    assert.match(String(boards["stop"]), /Discovery is complete/, "the board reading is told to stop");

    await draft(kit, "tailor-1");
    await draft(kit, "tailor-2");
    const gated = (await kit.ok("gate_jobs"))["jobs"] as { state: string }[];
    assert.deepEqual(gated.map((g) => g.state), ["released", "released"]);

    // Applying, one application at a time.
    const handed = (await kit.ok("next_application", { agent: "browser-1" })) as unknown as Handed;
    assert.ok(handed.job, `a released job was handed out: ${JSON.stringify(handed)}`);
    const other = (await kit.ok("next_application", { agent: "browser-2" })) as unknown as Handed;
    assert.equal(other.job, null);
    assert.equal(other.wait?.reason, "busy");
    assert.deepEqual(await kit.ok("ready_to_submit", { agent: "browser-1", job_id: handed.job.id }), {
      submit: false,
      dryRun: true,
      state: "skipped",
      submitClickedAt: null,
    });
    release();

    // Per host, never more requests at once than rate_limit allows (concurrency 2).
    for (const system of ["greenhouse", "lever"] as const) {
      assert.ok(Math.max(0, ...kit.servers[system].log.map((r) => r.inFlight)) <= 2, `${system} kept to its concurrency`);
    }

    const timings = await kit.ok("get_run_timings");
    const stages = new Map((timings["stages"] as { state: string; jobs: number }[]).map((s) => [s.state, s.jobs]));
    assert.equal(stages.get("selected"), 2);
    assert.equal(stages.get("drafted"), 2);
    assert.equal(stages.get("applying"), 1);
    assert.deepEqual(timings["batch"], { size: 2, drafted: 2, reachedAt: "2026-11-15T20:00:00.000Z", seconds: 0 });
    const sessions = timings["discovery"] as { sources: number; read: number; outcome: string }[];
    assert.deepEqual(sessions.map((s) => [s.sources, s.read, s.outcome]), [[2, 1, "batch-full"]]);
    assert.deepEqual((timings["phases"] as { phase: string }[]).map((p) => p.phase), ["warm-up", "discovery", "selection", "tailoring"]);
  });

  test("agents ahead of the run's phase wait while earlier stages may still hand them work", async (t) => {
    await startServer(t, [SLOW], { batch_size: 2, early_select_score: 0 });
    const release = kit.servers.lever.hold();
    t.after(release);
    await kit.ok("start_run", { dry_run: true });
    refused(await kit.h.call("next_application", { agent: "browser-1" }), /phase warm-up; this tool works in phase applying, or earlier/);
    refused(await kit.h.call("start_discovery"), /this tool works in phase discovery/);
    await kit.ok("complete_phase", { phase: "warm-up" });
    await kit.ok("start_discovery");

    const job = await kit.ok("next_job", { agent: "tailor-1" });
    assert.equal(job["job"], null);
    assert.equal((job["wait"] as { reason: string }).reason, "upstream");
    const app = (await kit.ok("next_application", { agent: "browser-1" })) as unknown as Handed;
    assert.equal(app.job, null);
    assert.match(app.wait?.detail ?? "", /^No released job is waiting, but more may come: the run is still in phase discovery/);
    assert.equal(app.wait?.reason, "upstream");

    release();
    await discoveryUntil((d) => d.state === "done");
    for (const phase of ["discovery", "selection", "tailoring"]) await kit.ok("complete_phase", { phase });
    // Nothing upstream is left: the loops end.
    assert.deepEqual(await kit.ok("next_application", { agent: "browser-1" }).then((d) => [d["job"], d["wait"]]), [null, null]);
  });

  test("the applying agent stops waiting once selected jobs sit with no tailor drafting them", async (t) => {
    const { env } = applyingEnv(t);
    await kit.startServer({
      ...env,
      AUTOPILOT_SEARCH: searchConfig(t, [MOCKCO], { batch_size: 2, early_select_score: 0 }),
      AUTOPILOT_GREENHOUSE_BOARDS: `${site.url}/greenhouse`,
      AUTOPILOT_TAILOR_GONE_SECONDS: "1",
    });
    await kit.ok("start_run", { dry_run: true });
    await kit.ok("complete_phase", { phase: "warm-up" });
    await kit.ok("start_discovery");
    await discoveryUntil((d) => d.state === "done");
    for (const phase of ["discovery", "selection"]) await kit.ok("complete_phase", { phase });

    // Just selected: a tailor may be about to take them, so the applying agent keeps waiting.
    const early = await kit.ok("next_application", { agent: "browser-1" });
    assert.equal((early["wait"] as { reason: string }).reason, "upstream");
    // No tailor came: its loop ends, so the caller can delegate tailors again.
    await new Promise((r) => setTimeout(r, 1300));
    assert.deepEqual(await kit.ok("next_application", { agent: "browser-1" }).then((d) => [d["job"], d["wait"]]), [null, null]);
    // A tailor that has taken a job is alive: the applying agent waits for its draft.
    await kit.ok("next_job", { agent: "tailor-1" });
    const again = await kit.ok("next_application", { agent: "browser-1" });
    assert.equal((again["wait"] as { reason: string }).reason, "upstream");
  });

  test("next_job holds an empty answer while discovery is open, then returns it", async (t) => {
    const { env } = applyingEnv(t);
    await kit.startServer({
      ...env,
      AUTOPILOT_SEARCH: searchConfig(t, [SLOW], { batch_size: 2, early_select_score: 0 }),
      AUTOPILOT_GREENHOUSE_BOARDS: `${site.url}/greenhouse`,
      AUTOPILOT_LONG_POLL_SECONDS: "2",
    });
    const release = kit.servers.lever.hold();
    t.after(release);
    await kit.ok("start_run", { dry_run: true });
    await kit.ok("complete_phase", { phase: "warm-up" });
    await kit.ok("start_discovery");
    const started = Date.now();
    const job = await kit.ok("next_job", { agent: "tailor-1" });
    assert.ok(Date.now() - started >= 1500, "the empty answer was held, not returned at once");
    assert.equal(job["job"], null);
    assert.equal((job["wait"] as { reason: string }).reason, "upstream");
  });

  test("get_status lists only the jobs in the given states", async (t) => {
    await startServer(t, [SLOW], { batch_size: 2, early_select_score: 0 });
    const release = kit.servers.lever.hold();
    t.after(release);
    await kit.ok("start_run", { dry_run: true });
    const all = await kit.ok("get_status");
    const none = await kit.ok("get_status", { states: ["released"] });
    assert.deepEqual(none["jobs"], []);
    assert.deepEqual(none["jobCounts"], all["jobCounts"]);
  });

  test("the wait tool waits the given seconds and touches nothing", async (t) => {
    await startServer(t, [MOCKCO], {});
    const before = performance.now();
    assert.deepEqual(await kit.ok("wait", { seconds: 1 }), { waitedSeconds: 1 });
    assert.ok(performance.now() - before >= 950);
    refused(await kit.h.call("wait", { seconds: 61 }), /<=60/);
  });
});

describe("running selection", () => {
  const SCORED = { system: "greenhouse", board: "scored" } as const;

  async function selectedAfter(t: TestContext, settings: Record<string, unknown>): Promise<{ early: number; selected: string[] }> {
    await startServer(t, [SCORED], { batch_size: 2, ...settings });
    await kit.ok("start_run");
    await kit.ok("complete_phase", { phase: "warm-up" });
    await kit.ok("run_discovery");
    const early = count(await states(), "selected");
    await kit.ok("complete_phase", { phase: "discovery" });
    await kit.ok("select_jobs");
    const jobs = await states();
    await kit.h.dispose();
    return { early, selected: [...jobs].filter(([, s]) => s === "selected").map(([id]) => id).sort() };
  }

  test("picks the same jobs as end-of-discovery ranking when no job clears the early threshold", async (t) => {
    const ranked = await selectedAfter(t, {});
    assert.equal(ranked.early, 0);
    assert.equal(ranked.selected.length, 2);
    const early = await selectedAfter(t, { early_select_score: 1 });
    assert.equal(early.early, 0, "no job scores 1");
    assert.deepEqual(early.selected, ranked.selected);
  });

  test("a job selected early keeps its state when its posting changes, and is skipped when it is gone", async (t) => {
    await startServer(t, [{ system: "greenhouse", board: "churn" }], { early_select_score: 0 });
    await kit.startInDiscovery();
    await kit.ok("run_discovery");
    assert.equal((await kit.job("9501")).state, "selected");
    assert.equal((await kit.job("9503")).state, "selected");
    kit.fixtures.serve("churn", "churn.v2");
    await kit.ok("run_discovery");
    // 9501 now asks for C1, but its draft may already be under way: it stays selected.
    assert.equal((await kit.job("9501")).state, "selected");
    const gone = await kit.job("9503");
    assert.deepEqual([gone.state, gone.reason], ["skipped", "removed: the posting is gone from greenhouse board churn"]);
  });

  test("never selects more than the nightly limit", async (t) => {
    const all = await selectedAfter(t, { early_select_score: 0 });
    assert.equal(all.early, 2, "the first two scored jobs were selected at once");
    assert.equal(all.selected.length, 2, "select_jobs added none");
  });
});

describe("stop and resume mid-pipeline", () => {
  test("jobs keep their states and discovery goes on with the sources not read yet", async (t) => {
    // A batch MockCo cannot fill, so discovery is still reading Lever at the stop.
    await startServer(t, [MOCKCO, SLOW], { batch_size: 50, early_select_score: 0 });
    const release = kit.servers.lever.hold();
    t.after(release);
    await kit.ok("start_run", { dry_run: true });
    await kit.ok("complete_phase", { phase: "warm-up" });
    await kit.ok("start_discovery");
    await discoveryUntil((d) => d.read === 1);
    const held = (await kit.ok("next_job", { agent: "tailor-1" }))["job"] as { id: string };
    const drafted = await draft(kit, "tailor-2");
    const before = await states();

    await kit.ok("stop_run", { reason: "test" });
    assert.equal((await discoveryUntil((d) => d.state !== "reading")).state, "stopped");
    release();
    await kit.h.crash();
    await kit.h.start();

    refused(await kit.h.call("next_job", { agent: "tailor-1" }), /stopped; resume it first/);
    await kit.ok("resume_run");
    assert.deepEqual(await states(), before, "every job kept its state");
    assert.equal(before.get(held.id), "drafting");
    assert.equal(before.get(drafted), "drafted");
    const resumed = await kit.ok("next_job", { agent: "tailor-1" });
    assert.equal(resumed["resumed"], true);
    assert.equal((resumed["job"] as { id: string }).id, held.id);

    const idle = await discovery();
    assert.equal(idle.state, "idle");
    assert.equal(idle.alreadyRead, 1);
    const greenhouseReads = kit.servers.greenhouse.log.length;
    const restarted = (await kit.ok("start_discovery")) as unknown as DiscoveryView;
    assert.equal(restarted.sources, 1, "only Lever's board is left");
    assert.equal(restarted.alreadyRead, 1);
    await discoveryUntil((d) => d.state === "done");
    assert.equal(kit.servers.greenhouse.log.length, greenhouseReads, "MockCo's board was not read again");
    assert.equal(await kit.ok("start_discovery").then((d) => d["state"]), "done", "a finished read is not started again");
  });
});

describe("discovery time budget", () => {
  test("discovery stops at its budget, and the unread sources are read first on the next run", async (t) => {
    // 0.01 minutes: 600 ms. One board at a time, so the order of reads shows.
    const settings = { discovery_budget_minutes: 0.01, rate_limit: { parallel_boards: 1 } };
    await startServer(t, [{ system: "greenhouse", board: "acme" }, SLOW], settings);
    const release = kit.servers.lever.hold();
    t.after(release);
    await kit.startInDiscovery();
    const first = await kit.ok("run_discovery");
    assert.equal(first["outcome"], "out-of-time");
    assert.equal(first["budgetMinutes"], 0.01);
    assert.deepEqual(first["unread"], [{ system: "lever", board: "acme" }]);
    assert.deepEqual((first["boards"] as { system: string; board: string }[]).map((b) => [b.system, b.board]), [["greenhouse", "acme"]]);
    const timings = await kit.ok("get_run_timings");
    assert.deepEqual((timings["discovery"] as { read: number; unread: number; outcome: string }[]).map((d) => [d.read, d.unread, d.outcome]), [
      [1, 1, "out-of-time"],
    ]);
    release();
    await kit.finishRun();

    kit.servers.greenhouse.log.length = 0;
    kit.servers.lever.log.length = 0;
    await kit.startInDiscovery();
    const second = await kit.ok("run_discovery");
    assert.equal(second["outcome"], "done");
    assert.deepEqual(second["unread"], []);
    const [lever] = kit.servers.lever.log;
    const [greenhouse] = kit.servers.greenhouse.log;
    assert.ok(lever && greenhouse);
    assert.ok(lever.at < greenhouse.at, "the carried-over Lever board was read first");
    // Read now, it is no longer carried over: the order is search.yml's again.
    await kit.finishRun();
    kit.servers.greenhouse.log.length = 0;
    kit.servers.lever.log.length = 0;
    await kit.startInDiscovery();
    await kit.ok("run_discovery");
    assert.ok((kit.servers.greenhouse.log[0]?.at ?? Infinity) < (kit.servers.lever.log[0]?.at ?? 0), "search.yml's order");
  });
});

describe("discovery rounds", () => {
  /** A pipeline config with the run window off and this max_rounds. */
  function pipelineWith(t: TestContext, maxRounds: number): string {
    const path = join(tempDir(t, "autopilot-pipeline-"), "pipeline.yml");
    writeFileSync(path, stringify({ run_window: { enabled: false }, max_rounds: maxRounds }));
    return path;
  }

  test("a second round reads the carried-over source and never reselects a job the first round handled", async (t) => {
    const { env } = applyingEnv(t);
    await kit.startServer({
      ...env,
      AUTOPILOT_SEARCH: searchConfig(t, [MOCKCO, SLOW], { batch_size: 1, early_select_score: 0, rate_limit: { parallel_boards: 1 } }),
      AUTOPILOT_GREENHOUSE_BOARDS: `${site.url}/greenhouse`,
      AUTOPILOT_PIPELINE: pipelineWith(t, 4),
    });
    await kit.ok("start_run", { dry_run: true });
    await kit.ok("complete_phase", { phase: "warm-up" });
    await kit.ok("start_discovery");
    assert.deepEqual((await discoveryUntil((d) => d.state === "batch-full")).unread, [SLOW]);

    // Round 1: its one job is drafted and applied to (a dry run skips it at Submit).
    const first = await draft(kit, "tailor-1");
    await kit.ok("gate_jobs");
    await kit.ok("complete_phase", { phase: "tailoring" });
    const handed = (await kit.ok("next_application", { agent: "browser-1" })) as unknown as Handed;
    assert.equal(handed.job?.id, first);
    await kit.ok("ready_to_submit", { agent: "browser-1", job_id: first });
    const handled = await states();
    assert.equal(handled.get(first), "skipped");

    const round = await kit.ok("start_round");
    assert.deepEqual([round["started"], round["round"]], [true, 2]);
    kit.servers.lever.log.length = 0;
    await kit.ok("start_discovery");
    const second = await discoveryUntil((d) => d.state !== "reading");
    assert.equal(second.round, 2);
    assert.equal(second.selected, 1, "round 2 has its own batch");
    assert.ok(kit.servers.lever.log.length > 0, "the carried-over Lever board was read");

    const after = await states();
    for (const [id, state] of handled) assert.equal(after.get(id), state, `job ${id} of round 1 kept its state`);
    const picked = [...after].filter(([, s]) => s === "selected").map(([id]) => id);
    assert.equal(picked.length, 1);
    assert.ok(!handled.has(picked[0] as string), "round 2 selected a new posting");
  });

  test("max_rounds ends the loop", async (t) => {
    await kit.startServer({ AUTOPILOT_SEARCH: searchConfig(t, [MOCKCO], {}), AUTOPILOT_PIPELINE: pipelineWith(t, 1) });
    await kit.startInDiscovery();
    for (const phase of ["discovery", "selection", "tailoring"]) await kit.ok("complete_phase", { phase });
    const round = await kit.ok("start_round");
    assert.deepEqual([round["started"], round["round"], round["maxRounds"]], [false, 1, 1]);
    assert.match(String(round["detail"]), /max_rounds 1/);
    assert.equal(((await kit.ok("get_status"))["run"] as { phase: string }).phase, "applying", "the run stays in applying, for reporting");
  });
});
