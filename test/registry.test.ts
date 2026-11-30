// The company registry, driven through import_registry, validate_registry,
// get_registry and run_discovery against the seed fixtures (test/fixtures/registry/)
// and the fixture board servers.

import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, afterEach, before, describe, test, type TestContext } from "node:test";

import { Settings } from "../src/settings/store.ts";
import { DiscoveryKit, idIn, SEARCH, type BoardView } from "./discovery-kit.ts";

const kit = new DiscoveryKit();
before(() => kit.before());
after(() => kit.after());
afterEach(() => kit.afterEach());

interface Entry {
  system: string;
  board: string;
  company: string | null;
  sources: string[];
  status: string;
  misses: number;
  checkedAt: string | null;
  lastError: string | null;
  discoveredFrom: string | null;
}

interface Counts {
  total: number;
  status: Record<string, number>;
  source: Record<string, number>;
}

async function registry(filter: Record<string, unknown> = {}): Promise<{ counts: Counts; entries: Entry[] }> {
  const data = await kit.ok("get_registry", filter);
  return { counts: data["counts"] as Counts, entries: data["entries"] as Entry[] };
}

async function entry(system: string, board: string): Promise<Entry> {
  const { entries } = await registry({ system, limit: 1000 });
  const found = entries.find((e) => e.board === board);
  assert.ok(found, `${system} board ${board} is not in the registry`);
  return found;
}

async function validate(args: Record<string, unknown> = {}): Promise<{ checked: (Entry & { error: string | null })[]; unknown: unknown[] }> {
  const data = await kit.ok("validate_registry", args);
  return { checked: data["checked"] as (Entry & { error: string | null })[], unknown: data["unknown"] as unknown[] };
}

/** A companies.yml with `body`, removed after the test. */
function companies(t: TestContext, body: string): string {
  const dir = mkdtempSync(join(tmpdir(), "autopilot-companies-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, "companies.yml");
  writeFileSync(path, body);
  return path;
}

describe("seed import", () => {
  test("records each entry's source lists and the company named first", async () => {
    await kit.startServer();
    const data = await kit.ok("import_registry");
    const lists = data["lists"] as { source: string; entries: number; added: number; rejected: number; rejectedSample: { entry: string }[] }[];
    assert.deepEqual(
      lists.map((l) => [l.source, l.entries, l.added, l.rejected]),
      [
        // greenhouse acme, personio acme; Big Corp's careers site is not on myworkdayjobs.com.
        ["work-in-germany", 2, 2, 1],
        // acme, gone, euco, the Workday site; the row without a slug is rejected.
        ["ats-scrapers", 4, 4, 1],
        ["manual", 0, 0, 0],
      ],
    );
    assert.match(lists[0]?.rejectedSample[0]?.entry ?? "", /Big Corp/);

    const acme = await entry("greenhouse", "acme");
    assert.deepEqual([acme.sources, acme.company, acme.status], [["work-in-germany", "ats-scrapers"], "Acme", "unchecked"]);
    assert.deepEqual((await entry("greenhouse", "gone")).company, "Gone, Ltd.");
    assert.deepEqual((await entry("lever", "https://jobs.eu.lever.co/euco")).sources, ["ats-scrapers"]);
    // The locale segment is dropped from a Workday site.
    assert.equal((await entry("workday", "https://acme.wd3.myworkdayjobs.com/External")).company, "Acme Industries");
    assert.deepEqual((await registry()).counts, {
      total: 5,
      status: { unchecked: 5 },
      source: { "work-in-germany": 2, "ats-scrapers": 4 },
    });
  });

  test("importing again changes nothing", async () => {
    await kit.startServer();
    await kit.ok("import_registry");
    const lists = (await kit.ok("import_registry"))["lists"] as { added: number; dropped: number }[];
    assert.deepEqual(lists.map((l) => [l.added, l.dropped]), [[0, 0], [0, 0], [0, 0]]);
    assert.equal((await registry()).counts.total, 5);
  });
});

describe("validation", () => {
  test("marks boards that answer live and boards not found dead", async () => {
    await kit.startServer();
    await kit.ok("import_registry");
    const { checked } = await validate();
    assert.deepEqual(
      checked.map((c) => [c.system, c.board, c.status, c.misses]),
      [
        ["greenhouse", "acme", "live", 0],
        ["greenhouse", "gone", "dead", 1],
        ["lever", "https://jobs.eu.lever.co/euco", "dead", 1],
        ["personio", "acme", "live", 0],
        ["workday", "https://acme.wd3.myworkdayjobs.com/External", "live", 0],
      ],
    );
    assert.equal(checked[1]?.error, "board not found (HTTP 404)");
    // Workday is read one listing page deep: no detail requests.
    assert.ok(kit.servers.workday.requests.every((r) => r.endsWith("/jobs")), kit.servers.workday.requests.join("\n"));
    assert.deepEqual((await registry()).counts.status, { live: 3, dead: 2 });
  });

  test("reads the boards never read first, then the longest unread, up to the limit", async () => {
    await kit.startServer();
    await kit.ok("import_registry");
    const first = await validate({ limit: 2 });
    assert.deepEqual(first.checked.map((c) => c.board), ["acme", "gone"]);
    const second = await validate({ limit: 2 });
    assert.deepEqual(second.checked.map((c) => [c.system, c.board]), [
      ["lever", "https://jobs.eu.lever.co/euco"],
      ["personio", "acme"],
    ]);
  });

  test("a failed read other than a 404 keeps the status", async () => {
    await kit.startServer();
    await kit.ok("import_registry");
    await validate({ boards: [{ system: "greenhouse", board: "acme" }] });
    kit.fixtures.script("acme", { status: 500 });
    const { checked } = await validate({ boards: [{ system: "greenhouse", board: "acme" }] });
    assert.equal(checked[0]?.status, "live");
    assert.match(checked[0]?.lastError ?? "", /500/);
  });

  test("boards not in the registry are reported as unknown", async () => {
    await kit.startServer();
    const { checked, unknown } = await validate({ boards: [{ system: "greenhouse", board: "nobody" }] });
    assert.deepEqual([checked, unknown], [[], [{ system: "greenhouse", board: "nobody" }]]);
  });
});

describe("pruning", () => {
  const gone = [{ system: "greenhouse", board: "gone" }];

  test("a board not found on three separate days is pruned; misses on one day count once", async () => {
    await kit.startServer();
    await kit.ok("import_registry");
    assert.equal((await validate({ boards: gone })).checked[0]?.misses, 1);
    assert.equal((await validate({ boards: gone })).checked[0]?.misses, 1);
    await kit.restartAt("2026-11-16T20:00:00.000Z");
    assert.deepEqual(
      (await validate({ boards: gone })).checked.map((c) => [c.status, c.misses]),
      [["dead", 2]],
    );
    await kit.restartAt("2026-11-17T20:00:00.000Z");
    assert.deepEqual(
      (await validate({ boards: gone })).checked.map((c) => [c.status, c.misses]),
      [["pruned", 3]],
    );

    // Kept, but no longer due for validation unless asked for.
    assert.equal((await entry("greenhouse", "gone")).status, "pruned");
    const due = await validate({ system: "greenhouse" });
    assert.deepEqual(due.checked.map((c) => c.board), ["acme"]);
    const all = await validate({ system: "greenhouse", include_pruned: true });
    assert.ok(all.checked.some((c) => c.board === "gone"));
  });

  test("a board that answers again is live with its misses reset", async () => {
    await kit.startServer();
    await kit.ok("import_registry");
    await validate({ boards: gone });
    await kit.restartAt("2026-11-16T20:00:00.000Z");
    await validate({ boards: gone });
    kit.fixtures.serve("gone", "acme");
    assert.deepEqual(
      (await validate({ boards: gone })).checked.map((c) => [c.status, c.misses]),
      [["live", 0]],
    );
  });

  test("prune_after in search.yml sets the number of days", async (t) => {
    const dir = mkdtempSync(join(tmpdir(), "autopilot-search-"));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    const path = join(dir, "search.yml");
    writeFileSync(path, `${readFileSync(SEARCH, "utf8")}\nregistry:\n  prune_after: 1\n`);
    await kit.startServer({ AUTOPILOT_SEARCH: path });
    await kit.ok("import_registry");
    assert.equal((await validate({ boards: gone })).checked[0]?.status, "pruned");
  });
});

describe("companies the user adds by hand", () => {
  test("are kept with source manual and validated like the others", async (t) => {
    const path = companies(
      t,
      [
        "companies:",
        '  - { system: recruitee, board: Acme, company: "Acme Mittelstand GmbH", note: "Nuremberg" }',
        "  - { system: greenhouse, board: acme }",
        "  - { system: softgarden, board: vanished }",
      ].join("\n"),
    );
    await kit.startServer({ AUTOPILOT_COMPANIES: path });
    const lists = (await kit.ok("import_registry"))["lists"] as { source: string; entries: number }[];
    assert.deepEqual(lists.find((l) => l.source === "manual")?.entries, 3);

    const recruitee = await entry("recruitee", "acme");
    assert.deepEqual([recruitee.sources, recruitee.company], [["manual"], "Acme Mittelstand GmbH"]);
    // A company named by hand wins over the seed lists' name.
    const acme = await entry("greenhouse", "acme");
    assert.deepEqual(acme.sources, ["work-in-germany", "ats-scrapers", "manual"]);

    const { checked } = await validate({ source: "manual" });
    assert.deepEqual(
      checked.map((c) => [c.system, c.board, c.status]),
      [
        ["greenhouse", "acme", "live"],
        ["recruitee", "acme", "live"],
        ["softgarden", "vanished", "dead"],
      ],
    );
  });

  test("an entry taken off the list loses source manual, and leaves the registry when no list names it", async (t) => {
    const path = companies(t, "companies:\n  - { system: recruitee, board: acme }\n  - { system: greenhouse, board: acme }\n");
    await kit.startServer({ AUTOPILOT_COMPANIES: path });
    await kit.ok("import_registry");
    Settings.open(kit.dataDir).set("companies.companies", [], "test");
    const lists = (await kit.ok("import_registry"))["lists"] as { source: string; dropped: number }[];
    assert.equal(lists.find((l) => l.source === "manual")?.dropped, 2);
    assert.deepEqual((await entry("greenhouse", "acme")).sources, ["work-in-germany", "ats-scrapers"]);
    assert.equal((await registry({ system: "recruitee" })).entries.length, 0);
  });

  test("an entry that names no board is refused when it is saved, naming the entry", () => {
    const settings = Settings.memory();
    assert.throws(() => settings.set("companies.companies", [{ system: "personio", board: "https://acme.jobs.personio.de" }], "test"), /companies\.companies: 0\.board: "https:\/\/acme\.jobs\.personio\.de" is no personio board/);
    assert.deepEqual(settings.get("companies.companies"), []);
  });

  test("run_discovery reads them by default, without import_registry", async (t) => {
    const path = companies(t, "companies:\n  - { system: recruitee, board: acme, company: Acme Mittelstand }\n");
    await kit.startServer({ AUTOPILOT_COMPANIES: path });
    await kit.startInDiscovery();
    const boards = (await kit.ok("run_discovery"))["boards"] as BoardView[];
    assert.deepEqual(boards.map((b) => [b.system, b.board]), [
      ["greenhouse", "acme"],
      ["recruitee", "acme"],
    ]);
    // The read counts as validation.
    assert.equal((await entry("recruitee", "acme")).status, "live");
  });
});

describe("boards discovered from postings", () => {
  const links = { system: "bundesagentur" as const, board: "Links" };

  test("a board named in a posting's apply URL is added with source discovered", async () => {
    await kit.startServer();
    await kit.startInDiscovery();
    const [board] = await kit.discoverFrom(links);
    assert.deepEqual(board?.discovered, [
      { system: "greenhouse", board: "acme" },
      { system: "greenhouse", board: "embedco" },
      { system: "lever", board: "https://jobs.eu.lever.co/euco" },
      { system: "ashby", board: "Hamming AI" },
      { system: "smartrecruiters", board: "AcmeGmbH" },
      { system: "workday", board: "https://acme.wd3.myworkdayjobs.com/External" },
      { system: "personio", board: "acme" },
      { system: "recruitee", board: "mittelstand" },
      { system: "join", board: "acme" },
      { system: "workable", board: "acme" },
      { system: "softgarden", board: "acme" },
      { system: "dvinci", board: "acme" },
    ]);
    const recruitee = await entry("recruitee", "mittelstand");
    assert.deepEqual(
      [recruitee.sources, recruitee.company, recruitee.status, recruitee.discoveredFrom],
      [["discovered"], "Mittelstand Maschinenbau GmbH", "unchecked", idIn("bundesagentur", "10001-4000000009-S")],
    );

    // Seen again: nothing new.
    const [again] = await kit.discoverFrom(links);
    assert.deepEqual(again?.discovered, []);
  });

  test("a seed entry seen in a posting gains source discovered", async () => {
    await kit.startServer();
    await kit.ok("import_registry");
    await kit.startInDiscovery();
    await kit.discoverFrom(links);
    assert.deepEqual((await entry("lever", "https://jobs.eu.lever.co/euco")).sources, ["ats-scrapers", "discovered"]);
  });

  test("a posting's link to its own board adds nothing", async () => {
    await kit.startServer();
    await kit.startInDiscovery();
    const [board] = await kit.discover("acme");
    assert.deepEqual(board?.discovered, []);
    assert.equal((await registry()).counts.total, 0);
  });

  test("the next default run_discovery reads them, and skips pruned ones", async () => {
    await kit.startServer();
    await kit.startInDiscovery();
    await kit.discoverFrom(links);
    // search.yml's own greenhouse acme comes first and is not read twice.
    const boards = (await kit.ok("run_discovery"))["boards"] as BoardView[];
    assert.deepEqual(boards.map((b) => [b.system, b.board, b.error === null]), [
      ["greenhouse", "acme", true],
      ["ashby", "Hamming AI", false],
      ["dvinci", "acme", true],
      ["greenhouse", "embedco", false],
      ["join", "acme", true],
      ["lever", "https://jobs.eu.lever.co/euco", false],
      ["personio", "acme", true],
      ["recruitee", "mittelstand", false],
      ["smartrecruiters", "AcmeGmbH", false],
      ["softgarden", "acme", true],
      ["workable", "acme", true],
      ["workday", "https://acme.wd3.myworkdayjobs.com/External", true],
    ]);
    assert.deepEqual(
      [(await entry("join", "acme")).status, (await entry("greenhouse", "embedco")).status],
      ["live", "dead"],
    );

    await kit.restartAt("2026-11-16T20:00:00.000Z");
    await validate({ boards: [{ system: "greenhouse", board: "embedco" }] });
    await kit.restartAt("2026-11-17T20:00:00.000Z");
    await validate({ boards: [{ system: "greenhouse", board: "embedco" }] });
    assert.equal((await entry("greenhouse", "embedco")).status, "pruned");
    const later = (await kit.ok("run_discovery"))["boards"] as BoardView[];
    assert.ok(!later.some((b) => b.board === "embedco"));
  });
});
