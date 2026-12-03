// Batch shares and budgets: each kind of source fills its share of the batch with its best
// fresh jobs, a short kind passes its slots on, and a budget stops a kind. The postings come
// from a collected set, so that nothing is fetched except where a test holds a read open.

import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { readFileSync } from "node:fs";

import { parse, stringify } from "yaml";

import { writeCollectedSet, type CollectedBoard } from "../src/collect/set.ts";
import { normalised, type Source } from "../src/discovery/posting.ts";
import { startCore, type Kit, type Surface } from "./core-kit.ts";
import { NOW, PROFILE, SEARCH } from "./fixture-boards.ts";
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

/** A board of the collected set with this many postings that pass every filter. */
function board(system: Source, name: string, count: number): CollectedBoard {
  const postings = Array.from({ length: count }, (_, i) => {
    const fields = { company: `${name} Company ${i}`, title: `AI Engineer ${name} ${i}`, location: "Munich, Germany", description: "Python" };
    return { ...normalised(system, `${name}-${i}`, name, fields, NOW, `https://example.com/${name}/${i}`), firstSeen: NOW, lastSeen: NOW };
  });
  return { system, board: name, company: null, error: null, rejected: [], postings };
}

async function core(t: TestContext, changes: Record<string, unknown>, boards: CollectedBoard[], env: Record<string, string> = {}): Promise<Kit> {
  const search = stringify({ ...(parse(readFileSync(SEARCH, "utf8")) as Record<string, unknown>), sources: [], ...changes });
  const kit = await startCore(t, { env: { AUTOPILOT_PROFILE: PROFILE, AUTOPILOT_NOW: NOW, ...env }, search });
  writeCollectedSet(kit.collected, { version: 1, collectedAt: NOW, boards, discovered: [] });
  return kit;
}

/** How many of the batch each kind of source gave. */
async function batch(surface: Surface): Promise<{ company: number; agency: number }> {
  const selected = (await done(surface, "list_postings", { outcome: "selected" }))["postings"] as { source: string }[];
  const agency = selected.filter((p) => p.source === "bundesagentur").length;
  return { company: selected.length - agency, agency };
}

async function oneRun(surface: Surface): Promise<void> {
  await done(surface, "start_run", { dry_run: true });
  await sourced(surface);
}

test("a batch follows the shares when each kind has enough jobs", async (t) => {
  const { mcp } = await core(t, { batch_size: 4, shares: { company_boards: 75, agency: 25 } }, [board("greenhouse", "acme", 6), board("bundesagentur", "python", 6)]);
  await oneRun(mcp);
  assert.deepEqual(await batch(mcp), { company: 3, agency: 1 });
});

test("a kind with too few jobs passes its slots on", async (t) => {
  const { mcp } = await core(t, { batch_size: 4, shares: { company_boards: 25, agency: 75 } }, [board("greenhouse", "acme", 6), board("bundesagentur", "python", 1)]);
  await oneRun(mcp);
  assert.deepEqual(await batch(mcp), { company: 3, agency: 1 });
});

test("a kind stops at its budget", async (t) => {
  const { mcp } = await core(t, { batch_size: 8, budgets: { company_boards: 2 } }, [board("greenhouse", "acme", 6), board("greenhouse", "other", 6), board("bundesagentur", "python", 1)]);
  await oneRun(mcp);
  assert.deepEqual(await batch(mcp), { company: 2, agency: 1 });
  const over = (await done(mcp, "list_postings", { outcome: "filtered" }))["postings"] as { reason: string }[];
  assert.ok(over.some((p) => p.reason === "budget: company boards stop at 2 postings a run"), JSON.stringify(over));
});

test("early selection keeps within a kind's share while another kind is still being read", async (t) => {
  const agency = new FixtureServer();
  const base = await agency.start();
  t.after(async () => {
    agency.reset();
    await agency.stop();
  });
  const release = agency.hold();
  const { mcp } = await core(t, { batch_size: 4, early_select_score: 0.1, shares: { company_boards: 50, agency: 50 }, bundesagentur: { keywords: ["python"], germany_wide: true } }, [board("greenhouse", "acme", 6)], { AUTOPILOT_BUNDESAGENTUR_API: base });
  await done(mcp, "start_run", { dry_run: true });
  await until("the company boards to be taken in", async () => ((await done(mcp, "get_status"))["sourcing"]?.read === 1 ? true : undefined));
  assert.deepEqual(await batch(mcp), { company: 2, agency: 0 });
  release();
  await sourced(mcp);
  const end = await batch(mcp);
  assert.equal(end.company + end.agency, 4);
  assert.ok(end.company >= 2, JSON.stringify(end));
});

test("the shares and budgets are shown and the user changes them, or takes a country preset", async (t) => {
  const { mcp, http } = await core(t, {}, []);
  const shares = async () => (await done(mcp, "list_sources"))["shares"];
  const germany = [
    { kind: "portals", share: 70, budget: null },
    { kind: "agency", share: 20, budget: null },
    { kind: "company_boards", share: 10, budget: null },
  ];
  assert.deepEqual(await shares(), germany);

  await done(http, "set_shares", { shares: { company_boards: 40 }, budgets: { agency: 100 } });
  assert.deepEqual((await shares()).map((s: any) => [s.share, s.budget]), [[70, null], [20, 100], [40, null]]);
  await done(http, "set_shares", { budgets: { agency: null } });
  await done(http, "set_shares", { preset: "germany" });
  assert.deepEqual(await shares(), germany);

  assert.equal((await http.give("set_shares", {})).refused, "Name a preset, a share or a budget.");
  assert.equal((await mcp.give("set_shares", { preset: "germany" })).refused, "set_shares is not yours to give.");
});
