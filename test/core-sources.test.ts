// The contract of a source: whatever it reads, it answers with postings in one shape, says
// which entries it could not read and why, and reports a board it cannot read instead of
// throwing. Every implementation runs the same checks against the recorded fixtures.

import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";

import { boardSource } from "../src/core/sources/board.ts";
import { collectedSource } from "../src/core/sources/collected.ts";
import { sourceReadShape, type Source } from "../src/core/sources/source.ts";
import { DEFAULT_APIS } from "../src/discovery/adapters.ts";
import { HostLimiter } from "../src/discovery/limiter.ts";
import type { AdapterContext, SourceApis, Source as System } from "../src/discovery/posting.ts";
import { NOW, SYSTEMS } from "./fixture-boards.ts";
import { FixtureServer } from "./fixture-server.ts";

const server = new FixtureServer();
let base = "";
before(async () => {
  base = await server.start();
});
after(() => server.stop());

function context(): AdapterContext {
  const account = `${base}/tenant/{board}`;
  const apis: SourceApis = {
    ...DEFAULT_APIS,
    greenhouse: `${base}/v1`,
    lever: { us: base, eu: base },
    ashby: base,
    smartrecruiters: base,
    workday: base,
    personio: account,
    recruitee: account,
    softgarden: account,
    dvinci: account,
    join: base,
    workable: base,
    bundesagentur: base,
  };
  return {
    limiter: new HostLimiter({ concurrency: 2, requestsPerSecond: 100, maxAttempts: 1, baseDelayMs: 1, maxDelayMs: 1, timeoutMs: 5_000 }),
    apis,
    now: new Date(NOW),
    stored: () => undefined,
    detailMaxAgeDays: 7,
    search: { relevant: () => true, publishedWithinDays: 100, maxPages: 1 },
  };
}

const BOARDS: Record<System, string> = {
  greenhouse: "acme",
  lever: "acme",
  ashby: "acme",
  smartrecruiters: "acme",
  workday: "https://acme.wd3.myworkdayjobs.com/External",
  personio: "acme",
  recruitee: "acme",
  join: "acme",
  workable: "acme",
  softgarden: "acme",
  dvinci: "acme",
  bundesagentur: "python",
};

const missing = (system: System): string =>
  system === "workday" ? "https://nowhere.wd3.myworkdayjobs.com/External" : "nowhere";

/** What every source owes the run, given one board that answers. */
async function meetsTheContract(source: Source): Promise<void> {
  const read = sourceReadShape.parse(await source.read(context()));
  assert.equal(read.error, null);
  assert.ok(read.postings.length > 0, "the fixture board lists postings");
  assert.equal(new Set(read.postings.map((p) => p.id)).size, read.postings.length, "posting ids are unique");
  for (const p of read.postings) assert.deepEqual([p.source, p.board], [source.system, source.board]);
}

describe("every board source meets the contract", () => {
  for (const system of SYSTEMS) {
    test(system, () => meetsTheContract(boardSource({ system, board: BOARDS[system] })));

    // A search that finds nothing is not a missing board.
    if (system !== "bundesagentur") {
      test(`${system}: a board that is not there is an error, not a throw`, async () => {
        const read = sourceReadShape.parse(await boardSource({ system, board: missing(system) }).read(context()));
        assert.deepEqual(read.postings, []);
        assert.ok(read.error);
      });
    }
  }
});

test("the company the settings name for a board replaces the one the source gives", async () => {
  const read = await boardSource({ system: "lever", board: "acme", company: "Acme GmbH" }).read(context());
  assert.deepEqual([...new Set(read.postings.map((p) => p.company))], ["Acme GmbH"]);
});

describe("a board of the collected set meets the contract", () => {
  for (const system of ["greenhouse", "bundesagentur"] as const) {
    test(system, async () => {
      const live = await boardSource({ system, board: BOARDS[system] }).read(context());
      server.requests.length = 0;
      const source = collectedSource({
        system,
        board: BOARDS[system],
        company: null,
        error: null,
        rejected: [],
        postings: live.postings.map((p) => ({ ...p, firstSeen: "2026-11-01T00:00:00.000Z", lastSeen: NOW })),
      });
      await meetsTheContract(source);
      assert.deepEqual(server.requests, [], "nothing is fetched");
      assert.equal((await source.read(context())).postings[0]?.firstSeen, "2026-11-01T00:00:00.000Z");
    });
  }
});
