// Routing decisions of the applying module, tested with plain values: no store, no server (#133).

import assert from "node:assert/strict";
import { test } from "node:test";

import { awaitsLanding, deferral, needsRoute, target, type RoutingDeps } from "../src/applying/routing.ts";
import type { Job } from "../src/pipeline/store.ts";

const deps: RoutingDeps = { applying: { runbooksDir: "/nonexistent-runbooks", proofDir: "/nonexistent-proof", origins: {} } };

function job(sources: { source: string; applyUrl: string; removed?: boolean }[]): Job {
  return {
    id: "j1",
    state: "released",
    updatedAt: "2026-01-01",
    reason: null,
    title: "Engineer",
    company: "Acme",
    location: null,
    postedAt: null,
    firstSeen: null,
    lastSeen: null,
    change: null,
    score: null,
    scoreBreakdown: null,
    sources: sources.map((s, i) => ({ id: "s" + i, source: s.source, board: "b", sourceId: "x" + i, applyUrl: s.applyUrl, removed: s.removed ?? false })),
  } as Job;
}

test("a job with no source has no target and needs no route", () => {
  assert.deepEqual(target(deps, job([])), { system: "unknown", applyUrl: "" });
  assert.equal(needsRoute(deps, job([])), false);
});

test("a LinkedIn-only posting targets linkedin and awaits its landing", () => {
  const j = job([{ source: "linkedin", applyUrl: "https://www.linkedin.com/jobs/view/1" }]);
  const t = target(deps, j);
  assert.equal(t.system, "linkedin");
  assert.equal(needsRoute(deps, j), true);
  assert.equal(awaitsLanding({ system: t.system, applyUrl: t.applyUrl } as never), true);
});

test("a LinkedIn page is never the target while another source exists", () => {
  const j = job([
    { source: "linkedin", applyUrl: "https://www.linkedin.com/jobs/view/1" },
    { source: "greenhouse", applyUrl: "https://boards.greenhouse.io/acme/jobs/1" },
  ]);
  assert.equal(target(deps, j).system, "greenhouse");
});

test("a found route comes first and an unrecognised page is unknown", () => {
  const j = job([{ source: "linkedin", applyUrl: "https://www.linkedin.com/jobs/view/1" }]);
  const t = target(deps, j, { status: "found", url: "https://careers.example.com/apply/9" } as never);
  assert.deepEqual(t, { system: "unknown", applyUrl: "https://careers.example.com/apply/9" });
});

test("a company page job is held for no board, and boards without configured caps are held", () => {
  const company = job([{ source: "greenhouse", applyUrl: "https://boards.greenhouse.io/acme/jobs/1" }]);
  assert.equal(deferral(deps, company, null, null).reason, null);
  const board = job([{ source: "linkedin", applyUrl: "https://www.linkedin.com/jobs/view/1" }]);
  const held = deferral(deps, board, null, null).reason;
  assert.equal(held?.site, "linkedin");
  assert.match(held?.reason ?? "", /not configured/);
});
