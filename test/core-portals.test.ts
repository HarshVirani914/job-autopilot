// Job portals on the core: an agent takes the reading of a portal as a task, opens its
// pages under the pacing, and what it reports is checked, filtered, scored and selected like
// any other source's. A portal that blocks it, or is not logged in, is left aside alone.

import assert from "node:assert/strict";
import { readFileSync, writeFileSync } from "node:fs";
import { test, type TestContext } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";

import { parse, stringify } from "yaml";

import { readPipeline } from "../src/acceptance/core-state.ts";
import { startCore, type Surface } from "./core-kit.ts";
import { PROFILE, SEARCH } from "./fixture-boards.ts";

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

/** A core whose settings search these portals, each seen logged in. */
async function core(t: TestContext, sites: string[], loggedIn: string[] = sites) {
  const search = stringify({ ...(parse(readFileSync(SEARCH, "utf8")) as Record<string, unknown>), sources: [], job_boards: { sites, keywords: ["AI Engineer"], location: "Deutschland" } });
  const kit = await startCore(t, { env: { AUTOPILOT_PROFILE: PROFILE }, search });
  writeFileSync(kit.sessions, JSON.stringify(Object.fromEntries(loggedIn.map((site) => [site, { status: "logged-in", checkedAt: new Date().toISOString() }]))));
  return kit;
}

const posting = (id: string, title: string, company: string) => ({ id, url: `https://www.linkedin.com/jobs/view/${id}`, title, company, location: "Munich, Germany", description: "Python and machine learning.", postedAt: null, companyApplyUrl: null });

test("an agent reads a portal, and its postings are checked, filtered, scored and selected like any other", async (t) => {
  const { mcp, http } = await core(t, ["linkedin", "xing"], ["linkedin"]);
  await done(mcp, "add_application", { company: "Known GmbH", role: "AI Engineer" });
  const started = await done(mcp, "start_run", { dry_run: true });
  assert.deepEqual(started["run"].leftOut, ["xing"]);

  const task = await until("a portal to read", async () => (await done(mcp, "next_task"))["task"] ?? undefined);
  assert.deepEqual([task.kind, task.site, task.searches.map((s: any) => s.keywords)], ["read_portal", "linkedin", ["AI Engineer"]]);
  assert.match(task.searches[0].url, /^https:\/\/www\.linkedin\.com\/jobs\/search\/\?keywords=AI\+Engineer/);
  assert.equal((await done(mcp, "next_task"))["task"].id, task.id, "asking again returns the task held");

  const opened = await done(mcp, "open_portal_page", { task_id: task.id, action: "search" });
  assert.equal(opened["searchViews"].used, 1);
  const cards = await done(mcp, "check_portal_listings", { task_id: task.id, cards: [{ id: "1", title: "AI Engineer", company: "Fresh GmbH", location: "Munich" }, { id: "2", title: "AI Sales", company: "Shop GmbH", location: "Munich" }, { id: "3", title: "AI Engineer", company: "Known GmbH", location: "Munich" }] });
  assert.deepEqual(cards["cards"].map((c: any) => c.open), [true, false, false]);

  const recorded = await done(mcp, "record_portal_postings", { task_id: task.id, postings: [posting("1", "AI Engineer", "Fresh GmbH"), posting("2", "AI Sales", "Shop GmbH"), posting("3", "AI Engineer", "Known GmbH"), { ...posting("4", "AI Engineer", "Elsewhere"), url: "https://example.com/4" }] });
  assert.deepEqual(recorded["rejected"].map((r: any) => r.entry), ["linkedin 4"]);
  assert.equal((await done(mcp, "get_status"))["sourcing"].state, "sourcing", "sourcing waits for the portal");
  await done(mcp, "report_portal", { task_id: task.id, outcome: "done" });

  const report = await sourced(mcp);
  assert.deepEqual([report.state, report.sources, report.read, report.found], ["done", 1, 1, 3]);
  const all = (await done(mcp, "list_postings"))["postings"];
  assert.deepEqual(all.map((p: any) => [p.source, p.company, p.outcome]), [["linkedin", "Fresh GmbH", "selected"], ["linkedin", "Shop GmbH", "filtered"], ["linkedin", "Known GmbH", "known"]]);
  const record = await done(mcp, "get_job", { job_id: all[0].jobId });
  assert.deepEqual(record["stages"].map((s: any) => s.stage).slice(0, 3), ["sourced", "scored", "selected"]);
  const listed = (await done(http, "list_sources"))["sources"];
  assert.deepEqual(listed.map((s: any) => [s.key, s.kind, s.postings]), [["linkedin", "portal", 3], ["xing", "portal", null]]);
});

test("a portal last seen signed out, at a security check, or too long ago is left out of the run", async (t) => {
  const kit = await core(t, ["linkedin", "xing", "stepstone", "indeed"], []);
  const seen = (status: string, hoursAgo: number) => ({ status, checkedAt: new Date(Date.now() - hoursAgo * 3_600_000).toISOString() });
  writeFileSync(kit.sessions, JSON.stringify({ linkedin: seen("logged-out", 3), xing: seen("checkpoint", 3), stepstone: seen("logged-in", 72), indeed: seen("logged-in", 3) }));
  const run = (await done(kit.mcp, "start_run", { dry_run: true }))["run"];
  assert.deepEqual([...run.leftOut].sort(), ["linkedin", "stepstone", "xing"]);
});

test("a login wall pauses only the portal that showed it", async (t) => {
  const { mcp, data } = await core(t, ["linkedin", "xing"]);
  await done(mcp, "start_run", { dry_run: true });
  const first = await until("a portal to read", async () => (await done(mcp, "next_task"))["task"] ?? undefined);
  assert.equal((await mcp.give("report_portal", { task_id: first.id, outcome: "blocked" })).refused, "A blocked portal needs what blocked it and a reason.");
  await done(mcp, "report_portal", { task_id: first.id, outcome: "blocked", block: "login", reason: "it asked to sign in" });

  const second = (await done(mcp, "next_task"))["task"];
  assert.deepEqual([second.kind, second.site === first.site], ["read_portal", false]);
  await done(mcp, "open_portal_page", { task_id: second.id, action: "search" });
  await done(mcp, "report_portal", { task_id: second.id, outcome: "done" });
  await sourced(mcp);
  assert.deepEqual(readPipeline(data).night?.discovery, [{ sources: 1, read: 1, unread: 0, outcome: "done" }], "the acceptance checker does not count a walled portal as unread");

  const sources = Object.fromEntries((await done(mcp, "list_sources"))["sources"].map((s: any) => [s.key, s]));
  assert.equal(sources[first.site].state, "paused");
  assert.match(sources[first.site].why, /^stopped for 24 hours: login, it asked to sign in/);
  assert.equal(sources[second.site].state, "on");

  // The stop outlives the run that met the wall.
  await done(mcp, "stop_run");
  await done(mcp, "close_run");
  await done(mcp, "start_run", { dry_run: true });
  const next = await until("the portal left to read", async () => (await done(mcp, "next_task"))["task"] ?? undefined);
  assert.equal(next.site, second.site, "the stopped portal is not read");
  await done(mcp, "report_portal", { task_id: next.id, outcome: "done" });
  assert.equal((await sourced(mcp)).state, "done");
});

test("the user adds, switches off and removes saved searches", async (t) => {
  const { mcp, http } = await core(t, ["linkedin"]);
  const searches = async () => (await done(mcp, "list_searches"))["searches"].map((s: any) => [s.site, s.keywords, s.location, s.on]);
  assert.deepEqual(await searches(), [["linkedin", "AI Engineer", "Deutschland", true]]);

  const added = (await done(http, "add_search", { site: "linkedin", keywords: "Data Engineer", location: "Berlin" }))["search"];
  assert.equal((await http.give("add_search", { site: "linkedin", keywords: "Data Engineer", location: "Berlin" })).refused, "That search is already saved.");
  await done(http, "set_search", { search: (await done(mcp, "list_searches"))["searches"][0].id, on: false });
  assert.deepEqual(await searches(), [["linkedin", "AI Engineer", "Deutschland", false], ["linkedin", "Data Engineer", "Berlin", true]]);

  await done(mcp, "start_run", { dry_run: true });
  const task = await until("a portal to read", async () => (await done(mcp, "next_task"))["task"] ?? undefined);
  assert.deepEqual(task.searches.map((s: any) => s.keywords), ["Data Engineer"]);

  await done(http, "remove_search", { search: added.id });
  assert.deepEqual(await searches(), [["linkedin", "AI Engineer", "Deutschland", false]]);
  assert.equal((await http.give("remove_search", { search: added.id })).refused, `There is no search ${added.id}.`);
  assert.equal((await mcp.give("add_search", { site: "linkedin", keywords: "x" })).refused, "add_search is not yours to give.");
});
