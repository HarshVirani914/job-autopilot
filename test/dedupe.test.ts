// Dedupe against the tracker, cross-source merging and change detection, driven through the pipeline
// server's tools.

import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, afterEach, before, describe, test } from "node:test";

import { DiscoveryKit, NOW, expectedId } from "./discovery-kit.ts";

const kit = new DiscoveryKit();
before(() => kit.before());
after(() => kit.after());
afterEach(() => kit.afterEach());

const NEXT_DAY = "2026-11-16T20:00:00.000Z";

describe("dedupe against the tracker", () => {
  test("the same role at a tracked company is skipped; a different team there is kept", async () => {
    await kit.startServer();
    await kit.startInDiscovery();
    const [dupes] = await kit.discover("dupes");
    assert.equal(dupes?.tracked, 3);

    // Tracker: "Werkstudent:in Machine Learning (m/w/d)" at "Applied Corp GmbH".
    const same = await kit.job("9301");
    assert.deepEqual(
      [same.state, same.reason],
      ["skipped", 'tracker: already applied as "Werkstudent:in Machine Learning (m/w/d)" at Applied Corp GmbH (Applied)'],
    );
    // The same role under another name for the company (tracker: "HUK-COBURG Versicherungsgruppe"),
    // while a different company that only shares the first word (HUK Verlag) is kept.
    const renamed = await kit.job("9305");
    assert.equal(renamed.state, "skipped");
    assert.match(renamed.reason ?? "", /^tracker: already applied as .* at HUK-COBURG Versicherungsgruppe/);
    assert.equal((await kit.job("9306")).state, "discovered");
    const otherTeam = await kit.job("9302");
    assert.deepEqual([otherTeam.state, otherTeam.reason], ["discovered", null]);
    // The tracker row's source URL is this posting's apply URL.
    const sameUrl = await kit.job("9303");
    assert.deepEqual(
      [sameUrl.state, sameUrl.reason],
      ["skipped", 'tracker: already applied as "Something Else Entirely" at Linked AG (Rejected)'],
    );
  });

  test("a tracker that cannot be read is reported as a tool error", async () => {
    const data = mkdtempSync(join(tmpdir(), "autopilot-dedupe-data-"));
    try {
      mkdirSync(join(data, "applications"));
      writeFileSync(join(data, "applications", "tracker.yml"), "- company: [unclosed\n");
      await kit.startServer({ AUTOPILOT_DATA: data });
      await kit.startInDiscovery();
      const res = await kit.h.call("run_discovery", { sources: [{ system: "greenhouse", board: "dupes" }] });
      assert.equal(res.isError, true);
      assert.match(res.text, /Cannot read the tracker .*applications\/tracker\.yml/);
    } finally {
      rmSync(data, { recursive: true, force: true });
    }
  });
});

describe("dedupe against earlier runs", () => {
  test("a role an earlier live run submitted is skipped under another job id, and a failed one is tried again", async () => {
    await kit.startServer();
    await kit.startInDiscovery();
    await kit.discover("dupes");
    await kit.finishRun();
    const kept = await kit.job("9302");
    const failed = await kit.job("9306");
    // No tool ends a job in submitted without a whole applying run, and a board that names the company
    // differently gives the role another job id: write what the earlier run left, in the finished run.
    const db = new DatabaseSync(kit.h.dbPath);
    try {
      db.prepare("UPDATE runs SET dry_run = 0").run();
      const run = (db.prepare("SELECT id FROM runs").get() as { id: string }).id;
      const earlier = (id: string, company: string, title: string, state: string): void => {
        db.prepare(
          "INSERT INTO postings (id, source, source_id, company, title, location, description, apply_url, content_hash, first_seen, last_seen) VALUES (?, 'greenhouse', ?, ?, ?, 'Berlin', 'x', ?, ?, ?, ?)",
        ).run(id, id, company, title, `https://example.test/${id}`, id, NOW, NOW);
        db.prepare("INSERT INTO jobs (run_id, job_id, state, updated_at) VALUES (?, ?, ?, ?)").run(run, id, state, NOW);
      };
      earlier("job-earlier-submitted", `${kept.company} Services`, kept.title ?? "", "submitted");
      earlier("job-earlier-failed", `${failed.company} Services`, failed.title ?? "", "failed");
    } finally {
      db.close();
    }

    await kit.restartAt(NEXT_DAY);
    await kit.startInDiscovery();
    await kit.discover("dupes");
    const again = await kit.job("9302");
    assert.equal(again.state, "skipped");
    assert.match(again.reason ?? "", /^earlier run: this role was already submitted in run-/);
    assert.equal((await kit.job("9306")).state, "discovered");
  });
});

describe("cross-source duplicates", () => {
  test("the same posting on two boards becomes one job listing both sources", async () => {
    await kit.startServer();
    await kit.startInDiscovery();
    const [, mirror] = await kit.discover("dupes", "mirror");
    // "Werkstudent:in AI Agents" at "Mirror" in Munich is "Werkstudent AI Agents (m/w/d)"
    // at "Mirror GmbH" in München.
    assert.deepEqual([mirror?.found, mirror?.added, mirror?.merged], [2, 1, 1]);

    const all = await kit.jobs();
    assert.equal(all.has(expectedId("9401")), false, "the duplicate is not a job of its own");
    const job = await kit.job("9304");
    assert.deepEqual(
      job.sources.map((s) => [s.board, s.sourceId, s.applyUrl]),
      [
        ["dupes", "9304", "https://job-boards.greenhouse.io/dupes/jobs/9304"],
        ["mirror", "9401", "https://job-boards.greenhouse.io/mirror/jobs/9401"],
      ],
    );
    assert.equal(all.size, 7);
  });

  test("the merged job keeps its id in the next run, whichever board is read first", async () => {
    await kit.startServer();
    await kit.startInDiscovery();
    await kit.discover("dupes", "mirror");
    const first = [...(await kit.jobs()).keys()].sort();
    await kit.finishRun();

    await kit.startInDiscovery();
    await kit.discover("mirror", "dupes");
    assert.deepEqual([...(await kit.jobs()).keys()].sort(), first);
    assert.deepEqual((await kit.job("9304")).sources.map((s) => s.sourceId), ["9304", "9401"]);
  });
});

describe("change detection", () => {
  test("within a run, a changed posting is evaluated again and a removed one is skipped", async () => {
    await kit.startServer();
    await kit.startInDiscovery();
    await kit.discover("churn");
    assert.equal((await kit.job("9501")).state, "discovered");
    assert.equal((await kit.job("9502")).state, "filtered");

    kit.fixtures.serve("churn", "churn.v2");
    const [churn] = await kit.discover("churn");
    assert.deepEqual([churn?.changed, churn?.added, churn?.removed], [2, 1, [expectedId("9503")]]);

    const view = async (id: string): Promise<unknown> => {
      const j = await kit.job(id);
      return [j.state, j.change, j.reason];
    };
    // 9501 now asks for C1; 9502 dropped its C1 requirement.
    assert.deepEqual(await view("9501"), [
      "filtered",
      "changed",
      'german: requires C1 (confidence 0.9: "Deutsch auf C1-Niveau"), above B2',
    ]);
    assert.deepEqual(await view("9502"), ["discovered", "changed", null]);
    assert.notEqual((await kit.job("9502")).score, null);
    assert.deepEqual(await view("9503"), ["skipped", "new", "removed: the posting is gone from greenhouse board churn"]);
    assert.deepEqual(await view("9504"), ["discovered", "new", null]);
    assert.deepEqual(await view("9505"), ["discovered", "new", null], "unchanged postings are left as they are");
  });

  test("across runs: new, changed and unchanged postings keep their ids and first-seen dates; removed ones are dropped", async () => {
    await kit.startServer();
    await kit.startInDiscovery();
    await kit.discover("churn");
    await kit.finishRun();

    await kit.restartAt(NEXT_DAY);
    kit.fixtures.serve("churn", "churn.v2");
    await kit.startInDiscovery();
    const [churn] = await kit.discover("churn");
    assert.deepEqual(churn?.removed, [expectedId("9503")]);

    const all = await kit.jobs();
    assert.deepEqual([...all.keys()].sort(), ["9501", "9502", "9504", "9505"].map(expectedId).sort());
    const seen = (id: string): unknown => {
      const j = all.get(expectedId(id));
      return j && [j.change, j.firstSeen, j.lastSeen];
    };
    assert.deepEqual(seen("9501"), ["changed", NOW, NEXT_DAY]);
    assert.deepEqual(seen("9502"), ["changed", NOW, NEXT_DAY]);
    assert.deepEqual(seen("9505"), ["unchanged", NOW, NEXT_DAY]);
    assert.deepEqual(seen("9504"), ["new", NEXT_DAY, NEXT_DAY]);
  });

  test("a board that cannot be read removes nothing", async () => {
    await kit.startServer();
    await kit.startInDiscovery();
    await kit.discover("churn");

    kit.fixtures.serve("churn", "missing-file");
    const [churn] = await kit.discover("churn");
    assert.equal(churn?.error, "board not found (HTTP 404)");
    assert.deepEqual(churn?.removed, []);
    assert.equal((await kit.job("9503")).state, "discovered");
  });
});
