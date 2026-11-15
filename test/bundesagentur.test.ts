// Issue #10: the Bundesagentur Jobsuche client, driven through run_discovery against
// recorded responses (test/fixtures/bundesagentur/).

import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, afterEach, before, describe, test, type TestContext } from "node:test";

import { DiscoveryKit, SEARCH, type BoardView } from "./discovery-kit.ts";

const kit = new DiscoveryKit();
before(() => kit.before());
after(() => kit.after());
afterEach(() => kit.afterEach());

const requests = (): string[] => kit.servers.bundesagentur.requests;
const detailRequests = (): string[] => requests().filter((r) => r.startsWith("/pc/v4/jobdetails/"));
const detailPath = (refnr: string): string => `/pc/v4/jobdetails/${encodeURIComponent(Buffer.from(refnr).toString("base64"))}`;

async function search(...boards: string[]): Promise<BoardView[]> {
  await kit.startServer();
  await kit.startInDiscovery();
  return kit.discoverFrom(...boards.map((board) => ({ system: "bundesagentur" as const, board })));
}

/** A copy of the test search.yml with `extra` appended, removed after the test. */
function searchWith(t: TestContext, extra: string): string {
  const dir = mkdtempSync(join(tmpdir(), "autopilot-search-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, "search.yml");
  writeFileSync(path, `${readFileSync(SEARCH, "utf8")}\n${extra}`);
  return path;
}

describe("Bundesagentur search", () => {
  test("pages through a search and normalises its postings into the job shape", async () => {
    const [ki] = await search("Werkstudent KI @ Nürnberg +100km");
    assert.deepEqual([ki?.board, ki?.found, ki?.error], ["Werkstudent KI @ Nürnberg +100km", 104, null]);
    assert.deepEqual(ki?.rejected, [
      { entry: '{"stellenangebotsTitel":"Werkstudent KI ohne Referenznummer"}', reason: "missing referenznummer" },
      { entry: "10001-1000000006-S", reason: "missing title" },
    ]);
    // 106 results, 100 a page; jobs and internships published within freshness_days.
    const query = "was=Werkstudent%20KI&wo=N%C3%BCrnberg&umkreis=100&angebotsart=1;34&veroeffentlichtseit=30";
    assert.deepEqual(
      requests().filter((r) => r.startsWith("/pc/v6/")),
      [`/pc/v6/jobs?${query}&page=1&size=100`, `/pc/v6/jobs?${query}&page=2&size=100`],
    );

    const ai = await kit.job("10001-1000000001-S", "bundesagentur");
    assert.deepEqual(
      {
        title: ai.title,
        company: ai.company,
        location: ai.location,
        postedAt: ai.postedAt,
        state: ai.state,
        source: ai.sources[0],
      },
      {
        title: "Werkstudent KI & Automatisierung (m/w/d)",
        company: "Muster Digital GmbH",
        // Home office possible: marked hybrid.
        location: "Nürnberg, Bayern, Deutschland (Hybrid)",
        // The latest publication, not the first.
        postedAt: "2026-11-12T00:00:00.000Z",
        state: "discovered",
        source: {
          id: ai.id,
          source: "bundesagentur",
          board: "Werkstudent KI @ Nürnberg +100km",
          sourceId: "10001-1000000001-S",
          applyUrl: "https://www.arbeitsagentur.de/jobsuche/jobdetail/10001-1000000001-S",
          removed: false,
        },
      },
    );
    // The description comes from the job details and is scored (LangChain sits under
    // "Deine Aufgaben", not the requirements).
    assert.deepEqual(ai.scoreBreakdown?.mustHaves.covered, ["python", "rag"]);

    // An external posting is applied to on its own page; its details carry the German rule.
    const ml = await kit.job("10001-1000000002-S", "bundesagentur");
    assert.equal(ml.sources[0]?.applyUrl, "https://karriere.beispiel.de/jobs/42");
    assert.match(ml.reason ?? "", /^german: requires C1/);

    // Several places; a detail that answers 404 leaves the search entry's fields.
    const edge = await kit.job("10001-1000000004-S", "bundesagentur");
    assert.deepEqual([edge.location, edge.state], ["Erlangen, Bayern, Deutschland; Stuttgart, Baden-Wuerttemberg, Deutschland", "discovered"]);
  });

  test("reads details only for titles the search titles and exclusions keep", async () => {
    await search("Werkstudent KI");
    assert.deepEqual(detailRequests().sort(), ["10001-1000000001-S", "10001-1000000002-S", "10001-1000000004-S"].map(detailPath).sort());
    const sales = await kit.job("10001-1000000003-S", "bundesagentur");
    assert.deepEqual([sales.state, sales.reason], ["filtered", "title: names none of the search topics"]);
    // A search without a place covers all of Germany.
    assert.match(requests()[0] ?? "", /^\/pc\/v6\/jobs\?was=Werkstudent%20KI&angebotsart=1;34&/);
  });

  test("falls back from v6 to v4, and later searches of the run go straight to v4", async () => {
    const [science, python] = await search("Data Science @ München +50km", "Python");
    assert.deepEqual([science?.found, science?.error, python?.found, python?.error], [1, null, 1, null]);
    assert.deepEqual(
      requests().map((r) => r.replace(/\?.*$/, "")),
      ["/pc/v6/jobs", "/pc/v4/app/jobs", detailPath("10001-2000000001-S"), "/pc/v4/app/jobs", detailPath("10001-3000000001-S")],
    );
    const job = await kit.job("10001-2000000001-S", "bundesagentur");
    assert.deepEqual(
      [job.title, job.company, job.location, job.postedAt],
      ["Praktikum Data Science (m/w/d)", "Daten KG", "München, Bayern, Deutschland", "2026-11-08T00:00:00.000Z"],
    );
  });

  test("a failing search is reported and the other sources are still read", async () => {
    await kit.startServer();
    await kit.startInDiscovery();
    const [missing, acme] = await kit.discoverFrom(
      { system: "bundesagentur", board: "Missing @ Hof +100km" },
      { system: "greenhouse", board: "acme" },
    );
    assert.deepEqual([missing?.found, missing?.error], [0, "v6 search: HTTP 404; v4 search: HTTP 404"]);
    assert.deepEqual([acme?.found, acme?.error], [9, null]);
    const status = await kit.ok("get_status");
    assert.equal((status["run"] as { status: string }).status, "running");
  });

  test("a bot wall stops the Bundesagentur for the rest of the run", async () => {
    const [wall, ki] = await search("wall @ Hof", "Werkstudent KI");
    assert.match(wall?.error ?? "", /^v6 search: bot wall at 127\.0\.0\.1:\d+: .*; v4 search: host 127\.0\.0\.1:\d+ stopped for this run after a bot wall$/);
    assert.match(ki?.error ?? "", /stopped for this run after a bot wall$/);
    assert.equal(requests().length, 1, "no request after the wall");
  });

  test("a board that is not a search is reported without a request", async () => {
    const [bad] = await search("@ Hof");
    assert.deepEqual([bad?.found, bad?.error], [0, 'not a search: write "{keywords}" or "{keywords} @ {place} +{radius}km"']);
    assert.equal(requests().length, 0);
  });
});

describe("Bundesagentur searches in search.yml", () => {
  test("run_discovery runs each keyword in each place and across Germany after the board sources", async (t) => {
    const path = searchWith(
      t,
      "bundesagentur:\n  keywords: [Werkstudent KI]\n  places: [Nürnberg, Hof]\n  radius_km: 100\n  germany_wide: true\n  max_pages: 1\n",
    );
    await kit.startServer({ AUTOPILOT_SEARCH: path });
    await kit.startInDiscovery();
    const boards = (await kit.ok("run_discovery"))["boards"] as BoardView[];
    assert.deepEqual(
      boards.map((b) => [b.system, b.board]),
      [
        ["greenhouse", "acme"],
        ["bundesagentur", "Werkstudent KI @ Nürnberg +100km"],
        ["bundesagentur", "Werkstudent KI @ Hof +100km"],
        ["bundesagentur", "Werkstudent KI"],
      ],
    );
    // max_pages 1 leaves results unread: the read is incomplete, so nothing is marked removed.
    for (const b of boards.slice(1)) {
      assert.deepEqual([b.found, b.error], [98, "incomplete: read 100 of 106 results (max_pages 1)"]);
    }
    assert.equal(requests().filter((r) => r.startsWith("/pc/v6/")).length, 3);
  });

  test("a search keyword with @ is rejected as invalid config", async (t) => {
    const path = searchWith(t, "bundesagentur:\n  keywords: [KI @ Hof]\n");
    await kit.startServer({ AUTOPILOT_SEARCH: path });
    await kit.startInDiscovery();
    const res = await kit.h.call("run_discovery");
    assert.equal(res.isError, true);
    assert.match(res.text, /bundesagentur\.keywords\.0: must not contain @ or \+/);
  });
});
