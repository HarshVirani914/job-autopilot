// The per-host limiter every adapter's requests go through: concurrency and requests
// per second per host, backoff on 403/429, and a stop for the run after a bot wall.
// Limits come from rate_limit in test/fixtures/search.yml (2 at a time, 100 per
// second, 3 attempts, 40 ms base delay doubling up to 200 ms).

import assert from "node:assert/strict";
import { after, afterEach, before, test } from "node:test";

import { DiscoveryKit } from "./discovery-kit.ts";

const kit = new DiscoveryKit();
before(() => kit.before());
after(() => kit.after());
afterEach(() => kit.afterEach());

async function inDiscovery(): Promise<void> {
  await kit.startServer();
  await kit.startInDiscovery();
}

test("Retry-After sets the wait, capped at max_delay_ms", async () => {
  kit.fixtures.script("acme", { status: 429, retryAfter: 1 });
  await inDiscovery();
  const [acme] = await kit.discover("acme");
  assert.deepEqual([acme?.found, acme?.error], [9, null]);
  const [first, second] = kit.fixtures.log;
  assert.ok(first && second);
  const waited = second.at - first.at;
  assert.ok(waited >= 190 && waited < 900, `waited ${waited} ms; Retry-After 1 s capped at 200 ms`);
});

test("a challenge page on 403 is a bot wall: no retry, and the host stops", async () => {
  kit.fixtures.script("acme", { status: 403, wall: true });
  await inDiscovery();
  const [acme, again] = await kit.discover("acme", "acme");
  assert.match(acme?.error ?? "", /^bot wall at 127\.0\.0\.1:\d+: Cloudflare challenge \(HTTP 403\)$/);
  assert.match(again?.error ?? "", /stopped for this run after a bot wall$/);
  assert.equal(kit.fixtures.requests.length, 1);
});

test("a stopped host stays stopped for later calls in the run, and opens again in the next run", async () => {
  await inDiscovery();
  await kit.discover("wall");
  const [later] = await kit.discover("acme");
  assert.match(later?.error ?? "", /stopped for this run after a bot wall$/);
  assert.equal(kit.fixtures.requests.length, 1);

  await kit.finishRun();
  await kit.startInDiscovery();
  const [nextRun] = await kit.discover("acme");
  assert.deepEqual([nextRun?.found, nextRun?.error], [9, null]);
});

test("a bot wall on one host leaves the other hosts open", async () => {
  await inDiscovery();
  const [wall, lever] = await kit.discoverFrom({ system: "greenhouse", board: "wall" }, { system: "lever", board: "acme" });
  assert.match(wall?.error ?? "", /^bot wall/);
  assert.deepEqual([lever?.found, lever?.error], [3, null]);
});

test("a bot wall in the middle of a board keeps the error and stops the host", async () => {
  // The listing answers; the first detail request meets the wall.
  kit.servers.smartrecruiters.script("acme", "file", { status: 403, wall: true });
  await inDiscovery();
  const [acme, after] = await kit.discoverFrom(
    { system: "smartrecruiters", board: "acme" },
    { system: "smartrecruiters", board: "paged" },
  );
  assert.match(acme?.error ?? "", /^bot wall at /);
  assert.ok((acme?.found ?? 0) < 3, "postings whose detail was cut off are not stored");
  assert.match(after?.error ?? "", /stopped for this run after a bot wall$/);
});

test("requests to one host keep to the concurrency and requests-per-second limits", async () => {
  kit.servers.smartrecruiters.delayMs = 50;
  await inDiscovery();
  const [paged] = await kit.discoverFrom({ system: "smartrecruiters", board: "paged" });
  assert.equal(paged?.found, 105);

  const log = kit.servers.smartrecruiters.log;
  assert.equal(log.length, 2 + 105, "two listing pages and one detail per posting");
  assert.equal(Math.max(...log.map((r) => r.inFlight)), 2, "never more than 2 at a time, and details run in parallel");
  // 100 per second: the k-th request starts at least k × 10 ms after the first. Checked
  // cumulatively, since one late arrival can shorten a single gap without any burst.
  const first = log[0]?.at ?? 0;
  const early = log.findIndex((r, k) => r.at - first < k * 10 - 15);
  assert.equal(early, -1, `request ${early} arrived ${(log[early]?.at ?? 0) - first} ms after the first`);
});

test("boards on different hosts are read at once, boards on one host in turn", async () => {
  kit.servers.greenhouse.delayMs = 150;
  kit.servers.lever.delayMs = 150;
  await inDiscovery();
  const reports = await kit.discoverFrom(
    { system: "greenhouse", board: "acme" },
    { system: "greenhouse", board: "paged" },
    { system: "lever", board: "acme" },
  );
  // Reports keep the order asked for.
  assert.deepEqual(reports.map((r) => [r.system, r.board, r.error]), [
    ["greenhouse", "acme", null],
    ["greenhouse", "paged", null],
    ["lever", "acme", null],
  ]);
  const [acme, paged] = kit.servers.greenhouse.log;
  const [lever] = kit.servers.lever.log;
  assert.ok(acme && paged && lever);
  assert.ok(lever.at - acme.at < 100, "the Lever board did not wait for the Greenhouse boards");
  assert.ok(paged.at - acme.at >= 140, "the second Greenhouse board waited for the first");
});
