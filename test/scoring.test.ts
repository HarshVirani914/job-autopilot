// The German-level rule, search.yml and weighted scoring, driven through the
// pipeline server's tools.

import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, afterEach, before, describe, test, type TestContext } from "node:test";

import { loadSearch } from "../src/discovery/search.ts";
import { Settings } from "../src/settings/store.ts";
import { DiscoveryKit, SEARCH, expectedId } from "./discovery-kit.ts";

const kit = new DiscoveryKit();
before(() => kit.before());
after(() => kit.after());
afterEach(() => kit.afterEach());

/** A copy of the test search.yml with `edit` applied, removed after the test. */
function searchWith(t: TestContext, edit: (yml: string) => string): string {
  const dir = mkdtempSync(join(tmpdir(), "autopilot-search-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, "search.yml");
  writeFileSync(path, edit(readFileSync(SEARCH, "utf8")));
  return path;
}

describe("German requirement", () => {
  test("C1, verhandlungssicher, fließend, native and fluent are filtered with the level read", async () => {
    await kit.startServer();
    await kit.startInDiscovery();
    const [lingo] = await kit.discover("lingo");
    assert.equal(lingo?.filtered, 5);

    const reasons = Object.fromEntries(
      await Promise.all(["9102", "9103", "9104", "9106", "9107"].map(async (id) => [id, (await kit.job(id)).reason])),
    );
    assert.deepEqual(reasons, {
      "9102": 'german: requires C1 (confidence 0.9: "Deutschkenntnisse auf C1-Niveau"), above B2',
      "9103": 'german: requires C1 (confidence 0.8: "Verhandlungssichere Deutschkenntnisse"), above B2',
      "9104": 'german: requires C1 (confidence 0.8: "Fließend Deutsch und Englisch in Wort und Schrift"), above B2',
      "9106": 'german: requires native (confidence 0.85: "You are a native German speaker"), above B2',
      "9107": 'german: requires C1 (confidence 0.8: "Fluent German and English"), above B2',
    });
  });

  test("B2 and gute Deutschkenntnisse pass, and the level and confidence show in the breakdown", async () => {
    await kit.startServer();
    await kit.startInDiscovery();
    await kit.discover("lingo");

    const german = async (id: string): Promise<unknown> => {
      const job = await kit.job(id);
      assert.equal(job.state, "discovered", id);
      const g = job.scoreBreakdown?.german;
      return g && [g.level, g.confidence, g.required];
    };
    assert.deepEqual(await german("9101"), ["B2", 0.9, true], "German B2");
    // "fließendes Englisch" sits in the same clause; the nearer "Gute" sets the level.
    assert.deepEqual(await german("9105"), ["B2", 0.7, true], "gute Deutschkenntnisse");
    // A wish is read but not required.
    assert.deepEqual(await german("9108"), ["C1", 0.9, false], "German C1 is a plus");
    // "sehr gute" means B2 or C1 in practice: too unclear to filter on.
    assert.deepEqual(await german("9109"), ["C1", 0.5, true], "sehr gute Deutschkenntnisse");
  });

  test("German customers are not a language requirement", async () => {
    await kit.startServer();
    await kit.startInDiscovery();
    await kit.discover("acme");
    // "Für deutsche Kunden ist gute Kommunikation wichtig."
    assert.equal((await kit.job("7001002")).scoreBreakdown?.german.level, null);
  });
});

describe("search.yml filters", () => {
  test("title topics, exclusions and the freshness window filter with a reason", async () => {
    await kit.startServer();
    await kit.startInDiscovery();
    await kit.discover("scored");

    const state = async (id: string): Promise<[string, string | null]> => {
      const job = await kit.job(id);
      return [job.state, job.reason];
    };
    assert.deepEqual(await state("9204"), ["filtered", "freshness: posted 45 days ago, outside the 30-day window"]);
    assert.deepEqual(await state("9205"), ["filtered", 'exclusion: title contains "Sales"']);
    assert.deepEqual(await state("9206"), ["filtered", "title: names none of the search topics"]);
    // A role word alone is not a topic: a working student role in marketing is filtered.
    assert.deepEqual(await state("9207"), ["filtered", "title: names none of the search topics"]);
    // A US state named in full is outside Germany too.
    assert.deepEqual(await state("9208"), ["filtered", "location: onsite in Mountain View, California, outside Germany"]);
  });

  test("a place list tells foreign cities from small German towns", async () => {
    await kit.startServer();
    await kit.startInDiscovery();
    await kit.discover("places");
    const state = async (id: string): Promise<[string, string | null]> => {
      const job = await kit.job(id);
      return [job.state, job.reason];
    };
    // A foreign city alone, by its own or its local name, or after a country code.
    assert.deepEqual(await state("9301"), ["filtered", "location: onsite in Tampere, outside Germany"]);
    assert.deepEqual(await state("9302"), ["filtered", "location: onsite in Eindhoven, outside Germany"]);
    assert.deepEqual(await state("9303"), ["filtered", "location: onsite in IT - Roma - Via Tiburtina 1020, outside Germany"]);
    assert.deepEqual(await state("9304"), ["filtered", "location: hybrid in IND-Pune-Smartworks (Hybrid), outside Germany"]);
    assert.deepEqual(await state("9305"), ["filtered", "location: onsite in FR - Valbonne, outside Germany"]);
    assert.deepEqual(await state("9306"), ["filtered", "location: onsite in Warszawa, outside Germany"]);
    // Bergen is a German town too, but the country named makes it the Norwegian one.
    assert.deepEqual(await state("9311"), ["filtered", "location: onsite in Bergen, Norway, outside Germany"]);
    // Worth is a German town; "Fort Worth, TX" is not, but Ditzingen next to it is.
    assert.deepEqual(await state("9313"), ["filtered", "location: onsite in Fort Worth, TX, outside Germany"]);
    assert.deepEqual(await state("9312"), ["discovered", null]);
    // Munster is a German town too; the three-letter code before it names Ireland.
    assert.deepEqual(await state("9314"), ["filtered", "location: remote role limited to IRL-Munster-Remote (Hybrid), outside Germany"]);
    // A German town not in search.yml, a German place next to a foreign one, a name
    // that is German and foreign (Neuenburg am Rhein, Neuchâtel), and a location
    // naming no place at all all pass.
    for (const id of ["9307", "9308", "9309", "9310"]) assert.deepEqual(await state(id), ["discovered", null], id);
  });

  test("run_discovery reads the sources in search.yml when given none", async () => {
    await kit.startServer();
    await kit.startInDiscovery();
    const data = await kit.ok("run_discovery");
    const boards = data["boards"] as { board: string; found: number }[];
    assert.deepEqual(boards.map((b) => [b.board, b.found]), [["acme", 9]]);
  });

  test("weights that do not add up to 1 are refused when saved, and by the loader of a YAML file", (t) => {
    assert.throws(() => Settings.memory().set("search.scoring.weights.angle", 0.2, "test"), /search\.scoring\.weights\.angle: must sum to 1/);
    assert.throws(() => loadSearch(searchWith(t, (yml) => yml.replace("angle: 0.1 }", "angle: 0.2 }"))), /search config .* is invalid: scoring\.weights: must sum to 1/);
  });

});

describe("weighted scoring", () => {
  test("every scored job carries its breakdown in get_status", async () => {
    await kit.startServer();
    await kit.startInDiscovery();
    await kit.discover("scored");

    const job = await kit.job("9201");
    assert.equal(job.score, 0.983);
    assert.deepEqual(job.scoreBreakdown, {
      total: 0.983,
      // Kubernetes is a wish ("Ideally") and Java sits under "What we offer": neither counts.
      mustHaves: { score: 1, weight: 0.5, covered: ["langchain", "python", "pytorch", "rag"], missing: [] },
      roleType: { score: 1, weight: 0.25, type: "working-student", tier: "student" },
      freshness: { score: 1, weight: 0.15, ageDays: 0 },
      angle: { score: 0.833, weight: 0.1, angle: "ai-engineering", keywords: ["rag", "agents", "langchain", "pytorch", "python"] },
      german: { level: null, confidence: 0, required: false, evidence: null },
    });
    assert.equal((await kit.job("9204")).scoreBreakdown, null, "filtered jobs are not scored");
  });

  test("must-have coverage counts the known terms the user lacks as missing", async () => {
    await kit.startServer();
    await kit.startInDiscovery();
    await kit.discover("scored");

    const ml = (await kit.job("9202")).scoreBreakdown?.mustHaves;
    assert.deepEqual(ml && [ml.score, ml.covered, ml.missing], [0.25, ["python"], ["java", "scala", "spark"]]);
    const data = (await kit.job("9203")).scoreBreakdown?.mustHaves;
    assert.deepEqual(data && [data.score, data.covered, data.missing], [0.5, ["python"], ["kubernetes"]]);
  });

  test("role type ranks Werkstudent = internship > full-time after enrolment > other full-time", async () => {
    await kit.startServer();
    await kit.startInDiscovery();
    await kit.discover("scored", "acme");

    const tier = async (id: string): Promise<unknown> => {
      const r = (await kit.job(id)).scoreBreakdown?.roleType;
      return r && [r.type, r.tier, r.score];
    };
    assert.deepEqual(await tier("9201"), ["working-student", "student", 1]);
    // "Start: 01.07.2027" is after enrolment ends on 31 May 2027.
    assert.deepEqual(await tier("9202"), ["full-time", "full-time after study", 0.8]);
    assert.deepEqual(await tier("9203"), ["full-time", "other", 0.6]);
  });

  test("weights come from search.yml", async (t) => {
    const search = searchWith(t, (yml) =>
      yml.replace(
        "weights: { must_haves: 0.5, role_type: 0.25, freshness: 0.15, angle: 0.1 }",
        "weights: { must_haves: 1, role_type: 0, freshness: 0, angle: 0 }",
      ),
    );
    await kit.startServer({ AUTOPILOT_SEARCH: search });
    await kit.startInDiscovery();
    await kit.discover("scored");
    assert.deepEqual([(await kit.job("9202")).score, (await kit.job("9203")).score], [0.25, 0.5]);
  });

  test("selection keeps the highest scores, by default batch_size of search.yml", async (t) => {
    const search = searchWith(t, (yml) => yml.replace("batch_size: 15", "batch_size: 2"));
    await kit.startServer({ AUTOPILOT_SEARCH: search });
    await kit.startInDiscovery();
    await kit.discover("scored");
    await kit.ok("complete_phase", { phase: "discovery" });

    const sel = await kit.ok("select_jobs");
    assert.equal(sel["limit"], 2);
    // 9201 scores 0.983, 9203 0.517 and 9202 0.492.
    assert.deepEqual(sel["selected"], [expectedId("9201"), expectedId("9203")]);
    assert.deepEqual(sel["skipped"], [expectedId("9202")]);
    assert.equal((await kit.job("9202")).reason, "selection: ranked 3 (score 0.492), below the top 2");
  });
});
