// Sourcing on the new core: starting a run makes the pipeline itself read its sources, check
// each posting against the ledger, filter and score it, and select the batch. The test only
// gives commands and reads what they show; the boards are fixture servers.

import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";

import { parse, stringify } from "yaml";

import { writeCollectedSet } from "../src/collect/set.ts";
import { openCore } from "../src/core/core.ts";
import { normalised } from "../src/discovery/posting.ts";
import { makeReady, MODEL_ENV, startCore, type Kit, type Surface } from "./core-kit.ts";
import { NOW, PROFILE, SEARCH } from "./discovery-kit.ts";
import { FixtureServer } from "./fixture-server.ts";

async function done(surface: Surface, command: string, input: Record<string, unknown> = {}): Promise<Record<string, any>> {
  const answer = await surface.give(command, input);
  assert.equal(answer.refused, null, `${command}: ${answer.refused}`);
  return answer.data;
}

async function until<T>(what: string, read: () => Promise<T | undefined>): Promise<T> {
  for (const end = Date.now() + 20_000; Date.now() < end; await sleep(50)) {
    const value = await read();
    if (value !== undefined) return value;
  }
  throw new Error(`${what} did not happen within 20 seconds`);
}

const sourced = (surface: Surface): Promise<Record<string, any>> =>
  until("sourcing to end", async () => {
    const status = await done(surface, "get_status");
    return status["sourcing"] && status["sourcing"].state !== "sourcing" ? status["sourcing"] : undefined;
  });

const postings = async (surface: Surface, input: Record<string, unknown> = {}): Promise<any[]> => (await done(surface, "list_postings", input))["postings"];

interface Boards {
  greenhouse: FixtureServer;
  lever: FixtureServer;
  env: Record<string, string>;
}

async function boards(t: TestContext): Promise<Boards> {
  const greenhouse = new FixtureServer();
  const lever = new FixtureServer();
  const env = {
    AUTOPILOT_GREENHOUSE_API: `${await greenhouse.start()}/v1`,
    AUTOPILOT_LEVER_API: await lever.start(),
    AUTOPILOT_PROFILE: PROFILE,
    AUTOPILOT_NOW: NOW,
  };
  t.after(async () => {
    greenhouse.reset();
    lever.reset();
    await greenhouse.stop();
    await lever.stop();
  });
  return { greenhouse, lever, env };
}

/** The fixture search settings with these changes. */
function search(changes: Record<string, unknown>): string {
  return stringify({ ...(parse(readFileSync(SEARCH, "utf8")) as Record<string, unknown>), ...changes });
}

const GREENHOUSE = (...names: string[]) => names.map((board) => ({ system: "greenhouse", board }));

async function core(t: TestContext, changes: Record<string, unknown>, seed?: (data: string) => void): Promise<Kit & Boards> {
  const b = await boards(t);
  return { ...(await startCore(t, { env: b.env, search: search(changes), ...(seed ? { seed } : {}) })), ...b };
}

test("a started run sources, filters, scores and selects by itself, and each selected job has its stages", async (t) => {
  const { mcp } = await core(t, { sources: GREENHOUSE("scored"), batch_size: 2 });
  assert.equal((await done(mcp, "get_status"))["sourcing"], null);
  await done(mcp, "start_run", { dry_run: true });
  const report = await sourced(mcp);

  assert.deepEqual([report.state, report.sources, report.read, report.errors, report.found, report.selected], ["done", 1, 1, [], 8, 2]);
  assert.ok(report.filtered > 0 && report.leftOut > 0, JSON.stringify(report));
  const all = await postings(mcp);
  assert.equal(all.length, 8);
  const sales = all.find((p) => p.title === "Werkstudent AI Sales");
  assert.deepEqual([sales.outcome, sales.reason, sales.score, sales.jobId], ["filtered", 'exclusion: title contains "Sales"', null, null]);

  const scored = all.filter((p) => p.score !== null).sort((a, b) => b.score - a.score);
  const selected = all.filter((p) => p.outcome === "selected");
  assert.deepEqual(selected.map((p) => p.score).sort(), scored.slice(0, 2).map((p) => p.score).sort());
  for (const p of all.filter((x) => x.outcome === "left_out")) assert.match(p.reason, /^selection: .*batch of 2/);

  const ledger = (await done(mcp, "list_ledger"))["jobs"];
  assert.equal(ledger.length, 2, "only the batch enters the ledger");
  const record = await done(mcp, "get_job", { job_id: selected[0].jobId });
  // Read in this run, so past the open check without being asked for again.
  assert.equal(record["progress"].state, "checked_open");
  assert.deepEqual(record["stages"].map((s: any) => s.stage), ["sourced", "scored", "selected", "checked_open"]);
  assert.equal(record["stages"][1].produced.score, selected[0].score);
  assert.ok(record["events"].every((e: any) => e.who === "pipeline"), JSON.stringify(record["events"]));

  const events = (await done(mcp, "get_status"))["events"];
  assert.deepEqual(events.map((e: any) => [e.kind, e.who]), [["run_started", `agent:core-test-agent`], ["sourcing_finished", "pipeline"]]);
});

test("a role the ledger has as applied, submitted or handed to you is skipped, naming the entry", async (t) => {
  // The tracker is seeded as the current pipeline leaves it: no command writes Submitted or NeedsYou without a job.
  const row = (role: string, status: string) =>
    `- { company: Scored GmbH, role: "${role}", folder: applications/x, source_url: '', status: ${status}, date_added: '2026-11-01', archived: false }\n`;
  const { mcp } = await core(t, { sources: GREENHOUSE("scored") }, (data) => {
    mkdirSync(join(data, "applications"), { recursive: true });
    writeFileSync(join(data, "applications", "tracker.yml"), row("Machine Learning Engineer", "Submitted") + row("Data Engineer", "NeedsYou"));
  });
  await done(mcp, "add_application", { company: "Scored", role: "Werkstudent AI Engineering" });
  await done(mcp, "start_run");
  await sourced(mcp);

  const ledger = (await done(mcp, "list_ledger"))["jobs"];
  const known = await postings(mcp, { outcome: "known" });
  assert.deepEqual(known.map((p) => p.title).sort(), ["Data Engineer", "Machine Learning Engineer", "Werkstudent AI Engineering"]);
  for (const p of known) {
    const entry = ledger.find((j: any) => j.id === p.jobId);
    assert.equal(p.reason, `ledger: this role is already ${entry.id}, "${entry.role}" at ${entry.company} (${entry.status})`);
  }
  assert.deepEqual(known.map((p) => ledger.find((j: any) => j.id === p.jobId).status).sort(), ["Applied", "NeedsYou", "Submitted"]);
});

test("a job at or above the early-select bar is selected while sourcing still runs", async (t) => {
  const { mcp, lever } = await core(t, { sources: [...GREENHOUSE("scored"), { system: "lever", board: "acme" }], early_select_score: 0.1, batch_size: 15 });
  const release = lever.hold();
  await done(mcp, "start_run");
  const early = await until("an early selection", async () => {
    const status = await done(mcp, "get_status");
    return status["sourcing"]?.selected > 0 ? status["sourcing"] : undefined;
  });
  assert.deepEqual([early.state, early.read, early.sources], ["sourcing", 1, 2]);
  const [job] = await postings(mcp, { outcome: "selected" });
  const record = await done(mcp, "get_job", { job_id: job.jobId });
  assert.match(record["events"].at(-1).reason, /^selected early: score .* early-select bar 0\.1$/);
  release();
  assert.deepEqual([(await sourced(mcp)).read], [2]);
});

test("a full batch of early selections ends sourcing without reading the rest", async (t) => {
  const { mcp, lever } = await core(t, { sources: [...GREENHOUSE("scored"), { system: "lever", board: "acme" }], early_select_score: 0.1, batch_size: 1 });
  lever.hold();
  await done(mcp, "start_run");
  const report = await sourced(mcp);
  assert.deepEqual([report.state, report.read, report.selected], ["batch_full", 1, 1]);
});

test("a stopped run reads nothing more, and resuming it reads the sources left", async (t) => {
  const { mcp, greenhouse, lever } = await core(t, { sources: [...GREENHOUSE("scored"), { system: "lever", board: "acme" }] });
  const release = lever.hold();
  await done(mcp, "start_run");
  await until("the first source", async () => ((await done(mcp, "get_status"))["sourcing"]?.read === 1 ? true : undefined));
  await done(mcp, "stop_run");
  release();
  await sleep(500);
  const stopped = (await done(mcp, "get_status"))["sourcing"];
  assert.deepEqual([stopped.state, stopped.read, stopped.selected], ["sourcing", 1, 0]);
  greenhouse.requests.length = 0;
  await done(mcp, "resume_run");
  const report = await sourced(mcp);
  assert.deepEqual([report.state, report.read, report.found], ["done", 2, 11]);
  assert.deepEqual(greenhouse.requests, [], "a source already read is not read again");
});

test("a new run reads its sources again and does not take a role twice", async (t) => {
  const { mcp, greenhouse } = await core(t, { sources: GREENHOUSE("scored"), batch_size: 1 });
  await done(mcp, "start_run");
  await sourced(mcp);
  const [first] = await postings(mcp, { outcome: "selected" });
  // A job left unfinished would be carried into the next run.
  await done(mcp, "skip_job", { job_id: first.jobId });
  await done(mcp, "stop_run");
  await done(mcp, "close_run");
  greenhouse.requests.length = 0;
  await done(mcp, "start_run");
  await sourced(mcp);
  assert.equal(greenhouse.requests.length > 0, true);
  const again = (await postings(mcp)).find((p) => p.title === first.title);
  assert.deepEqual([again.outcome, again.jobId], ["known", first.jobId]);
  assert.notEqual((await postings(mcp, { outcome: "selected" }))[0].title, first.title);
  assert.equal((await postings(mcp, { run_id: "run-1" })).length, 8);
});

test("a fresh collected set is read in place of its boards, and the others are read now", async (t) => {
  const kit = await core(t, { sources: GREENHOUSE("scored", "acme") });
  const posting = normalised("greenhouse", "1", "scored", { company: "Set GmbH", title: "AI Engineer", location: "Munich, Germany", description: "Python" }, NOW, "https://example.com/1");
  writeCollectedSet(kit.collected, {
    version: 1,
    collectedAt: NOW,
    boards: [{ system: "greenhouse", board: "scored", company: null, error: null, rejected: [], postings: [{ ...posting, firstSeen: NOW, lastSeen: NOW }] }],
    discovered: [],
  });
  await done(kit.mcp, "start_run");
  const report = await sourced(kit.mcp);
  assert.deepEqual([report.collection, report.read], ["fresh", 2]);
  const all = await postings(kit.mcp);
  assert.deepEqual(all.filter((p) => p.board === "scored").map((p) => p.company), ["Set GmbH"]);
  assert.ok(all.some((p) => p.board === "acme"));
  assert.ok(kit.greenhouse.requests.every((r) => r.includes("/acme/")), String(kit.greenhouse.requests));
});

test("a board that fails is reported and the others are read", async (t) => {
  const { mcp } = await core(t, { sources: GREENHOUSE("no-such-board", "scored") });
  await done(mcp, "start_run");
  const report = await sourced(mcp);
  assert.deepEqual([report.state, report.read, report.errors], ["done", 2, [{ system: "greenhouse", board: "no-such-board", error: "board not found (HTTP 404)" }]]);
  assert.ok(report.selected > 0);
});

// In process, over a core of its own: the server's run history cannot be broken under it.
test("sourcing that fails says why, and resuming the run tries again", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "otium-sourcing-"));
  makeReady(dir);
  const stateDb = join(dir, "state.db");
  writeFileSync(stateDb, "not a database");
  const core = openCore(dir, undefined, {
    stateDb,
    env: { ...MODEL_ENV, AUTOPILOT_PIPELINE_TOKEN: "t".repeat(64) },
    collected: join(dir, "collected.json.gz"),
  });
  const stop = core.orchestrate(20);
  t.after(async () => {
    await stop();
    core.close();
    rmSync(dir, { recursive: true, force: true });
  });
  const ended = () =>
    until("sourcing to end", async () => {
      const sourcing = (await core.give("get_status", {}, "cli") as Record<string, any>)["sourcing"];
      return sourcing && sourcing.state !== "sourcing" ? sourcing : undefined;
    });

  await core.give("start_run", {}, "cli");
  const failed = await ended();
  assert.equal(failed.state, "failed");
  assert.match(failed.error, /Cannot read the run history/);

  rmSync(stateDb);
  await core.give("stop_run", {}, "cli");
  await core.give("resume_run", {}, "cli");
  assert.equal((await ended()).state, "done");
});

/** One dry run that reads the sources, then stopped and closed so that the next can start. */
async function oneRun(surface: Surface): Promise<Record<string, any>> {
  await done(surface, "start_run", { dry_run: true });
  const report = await sourced(surface);
  await done(surface, "stop_run");
  await done(surface, "close_run");
  return report;
}

const listed = async (surface: Surface, key: string): Promise<any> => (await done(surface, "list_sources"))["sources"].find((s: any) => s.key === key);

test("the sources are listed with what they last gave, and one the user switched off is not read", async (t) => {
  const { mcp, http } = await core(t, { sources: GREENHOUSE("scored", "acme"), batch_size: 2 });
  assert.deepEqual((await done(mcp, "list_sources"))["sources"].filter((s: any) => s.kind !== "portal").map((s: any) => [s.key, s.kind, s.state, s.lastReadAt]), [
    ["greenhouse:scored", "company_board", "on", null],
    ["greenhouse:acme", "company_board", "on", null],
  ]);

  const switched = await done(http, "set_source", { source: "greenhouse:acme", on: false });
  assert.equal(switched["source"].state, "off");
  const report = await oneRun(mcp);
  assert.deepEqual([report.sources, report.read], [1, 1]);
  assert.deepEqual([...new Set((await postings(mcp)).map((p) => p.board))], ["scored"]);

  const read = await listed(mcp, "greenhouse:scored");
  assert.deepEqual([read.state, read.postings, read.failures, read.error], ["on", 8, 0, null]);
  assert.notEqual(read.lastReadAt, null);
  assert.equal((await listed(mcp, "greenhouse:acme")).lastReadAt, null);

  assert.equal((await http.give("set_source", { source: "greenhouse:nobody", on: false })).refused, "There is no source greenhouse:nobody.");
});

test("a source that fails three runs in a row is paused and says why; switching it on clears the count", async (t) => {
  const { mcp, http } = await core(t, { sources: GREENHOUSE("scored", "no-such-board") });
  for (const failures of [1, 2]) {
    await oneRun(mcp);
    const source = await listed(mcp, "greenhouse:no-such-board");
    assert.deepEqual([source.state, source.failures, source.error], ["on", failures, "board not found (HTTP 404)"]);
  }
  await oneRun(mcp);
  const paused = await listed(mcp, "greenhouse:no-such-board");
  assert.deepEqual([paused.state, paused.failures, paused.why], ["paused", 3, "failed 3 runs in a row: board not found (HTTP 404)"]);
  assert.equal((await oneRun(mcp)).sources, 1, "a paused source is not read");
  assert.equal((await listed(mcp, "greenhouse:scored")).failures, 0);

  const again = (await done(http, "set_source", { source: "greenhouse:no-such-board", on: true }))["source"];
  assert.deepEqual([again.state, again.failures, again.why], ["on", 0, null]);
  assert.equal((await oneRun(mcp)).sources, 2);
});
