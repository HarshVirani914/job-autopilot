// The acceptance scenario (issue #110): every mock posting has exactly one expectation,
// the order-dependent combinations are group rules, and the scenario checker gives the
// same verdict whatever order the agent took the jobs in. Pure: no server, no model.

import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { describe, test } from "node:test";

import { checkScenario } from "../src/acceptance/check-scenario.ts";
import type { PipelineJob, PipelineRecord } from "../src/acceptance/check.ts";
import { ACCEPTANCE_LINKEDIN_CAP, expectedOutcome, GROUPS, inRun, SCENARIO as ALL, SCENARIO_RUN_KEYS, type ScenarioPosting } from "../src/acceptance/scenario.ts";

/** The postings of the night. */
const SCENARIO = ALL.filter(inRun);
import { BOARD_POSTINGS } from "../src/mock-site/boards.ts";
import { DISCOVERY_POSTINGS } from "../src/mock-site/discovery.ts";

const FLOW_OF = { greenhouse: "greenhouse", workday: "workday", personio: "personio" } as const;

/** Every posting the mock site serves, as the checker's `{flow}:{job}` key. */
const MOCK_KEYS = [
  ...Object.entries(DISCOVERY_POSTINGS).flatMap(([system, list]) => list.map((p) => `${FLOW_OF[system as keyof typeof FLOW_OF]}:${p.id}`)),
  ...BOARD_POSTINGS.linkedin.map((p) => `linkedin:${p.id}`),
  ...BOARD_POSTINGS.xing.map((p) => `board:${p.id}`),
];

describe("the scenario covers the mock site", () => {
  test("every posting has exactly one entry and every entry has a posting", () => {
    const keys = ALL.map((p) => p.key);
    assert.deepEqual([...keys].sort(), [...MOCK_KEYS].sort());
    assert.equal(new Set(keys).size, keys.length, "no key twice");
  });

  test("each entry names its feature and exactly one of: an outcome, another job it is the same as, or why it is not checked", () => {
    for (const p of ALL) {
      assert.ok(p.feature.trim().length > 0, `${p.key} names its feature`);
      const given = [p.expect, p.sameJobAs, p.notChecked].filter((v) => v !== undefined);
      assert.equal(given.length, 1, `${p.key}: expect, sameJobAs and notChecked are exclusive and one is required`);
    }
  });

  test("a posting that is another route to a job points at a posting with an outcome of its own", () => {
    for (const p of ALL.filter((p) => p.sameJobAs !== undefined)) {
      const target = ALL.find((t) => t.key === p.sameJobAs);
      assert.ok(target?.expect !== undefined, `${p.key} -> ${p.sameJobAs} has an outcome`);
      assert.equal(p.group, undefined, `${p.key} follows its target and has no group of its own`);
    }
  });

  test("every group exists, its members have a settled outcome, and the cap group is bigger than the cap", () => {
    for (const p of ALL.filter((p) => p.group !== undefined)) {
      assert.ok(p.group !== undefined && p.group in GROUPS, `${p.key} names a known group`);
      assert.ok(p.expect !== undefined && !p.expect.startsWith("deferred:"), `${p.key} has its own outcome, the group gives the alternative`);
    }
    const cap = SCENARIO.filter((p) => p.group === "linkedin-cap");
    assert.ok(cap.length > ACCEPTANCE_LINKEDIN_CAP, "some Easy Apply posting of the night must wait, or the cap is never exercised");
    assert.ok(cap.every((p) => p.expect === "submitted"));
  });

  test("a posting left out of the night names the unit test that covers its rule; one in the night names none", () => {
    for (const p of ALL) {
      if (inRun(p)) assert.equal(p.coveredBy, undefined, `${p.key} is in the night`);
      else {
        assert.ok(p.coveredBy !== undefined && existsSync(new URL(`../${p.coveredBy}`, import.meta.url)), `${p.key} names an existing test file`);
      }
    }
    assert.deepEqual([...SCENARIO_RUN_KEYS].sort(), SCENARIO.map((p) => p.key).sort());
  });

  test("the night is about half the mock site or less: one posting per behaviour only an agent run shows", () => {
    assert.ok(SCENARIO_RUN_KEYS.length <= MOCK_KEYS.length / 2 + 1, `${SCENARIO_RUN_KEYS.length} of ${MOCK_KEYS.length}`);
    // The behaviours that need an agent's judgment are all in it.
    for (const key of ["greenhouse:1001", "workday:2001", "greenhouse:1003", "board:5001", "board:5004", "board:5006", "board:5007", "board:5008", "linkedin:4002"]) {
      assert.ok(SCENARIO_RUN_KEYS.includes(key), key);
    }
  });

  test("the unanswerable question and the login wall are in the scenario", () => {
    assert.equal(expectedOutcome("board:5007"), "needs-you:unknown-question");
    assert.equal(expectedOutcome("board:5008"), "skipped:no-application");
  });
});

function urlOf(key: string): string {
  const [flow = "", id = ""] = key.split(":");
  switch (flow) {
    case "greenhouse":
      return `http://mock/greenhouse/mockco/jobs/${id}`;
    case "workday":
      return `http://mock/workday/mockcorp/External/job/${id}/apply`;
    case "personio":
      return `http://mock/personio/mockgmbh/job/${id}`;
    case "linkedin":
      return `http://mock/boards/linkedin/jobs/view/${id}/`;
    default:
      return `https://www.xing.com/jobs/hamburg-job-${id}`;
  }
}

/** The pipeline the scenario expects, after the order the agent took jobs in: each overrides one key's state. */
function pipeline(over: Record<string, Partial<PipelineJob>> = {}, dryRun = false): PipelineRecord {
  const jobs: PipelineJob[] = SCENARIO.filter((p: ScenarioPosting) => p.sameJobAs === undefined && p.notChecked === undefined).map((p) => {
    const expected = p.expect as string;
    const base: Partial<PipelineJob> = expected.startsWith("needs-you:")
      ? { state: "needs-you", flagKind: expected.slice("needs-you:".length) }
      : expected === "skipped:duplicate"
        ? { state: "skipped", reason: "the apply button led to the application page of another job; one application per posting", openCheck: "open" }
      : expected === "skipped:no-application"
        ? { state: "skipped", reason: "no application found: the button led to a login wall", openCheck: "open" }
        : expected === "skipped:closed"
        ? { state: "skipped", reason: "posting closed", openCheck: "closed" }
        : { state: "submitted" };
    return {
      jobId: p.key,
      state: "released",
      reason: null,
      title: p.key,
      // A duplicate's apply button led to the form another job stands for.
      applyUrl: urlOf(p.key === "board:5004" ? "greenhouse:1001" : p.key),
      sourceUrls: p.key === "board:5004" ? [urlOf("board:5004")] : SCENARIO.filter((o) => o.sameJobAs === p.key).map((o) => urlOf(o.key)),
      flagKind: null,
      openCheck: "open",
      ...base,
      ...over[p.key],
    };
  });
  return { run: { id: "run", dryRun, status: "finished", phase: "reporting" }, jobs };
}

const failing = (record: PipelineRecord): string[] => checkScenario(record).filter((c) => c.status === "fail").map((c) => c.id);
const WAITING = { state: "released", flagKind: null } as const;

describe("the scenario checker", () => {
  test("the expected night passes", () => {
    assert.deepEqual(failing(pipeline({ ...capOrder(["linkedin:4002", "linkedin:4010"]) })), []);
  });

  test("the same verdict whichever two Easy Apply jobs the cap lets through", () => {
    for (const sent of [["linkedin:4002", "linkedin:4010"], ["linkedin:4010", "linkedin:4011"], ["linkedin:4002", "linkedin:4011"]]) {
      assert.deepEqual(failing(pipeline(capOrder(sent))), [], sent.join(" and "));
    }
  });

  test("more or fewer than the cap fails the group, not the postings", () => {
    assert.deepEqual(failing(pipeline(capOrder(["linkedin:4002"]))), ["group-linkedin-cap"]);
    assert.deepEqual(failing(pipeline(capOrder(["linkedin:4002", "linkedin:4010", "linkedin:4011"]))), ["group-linkedin-cap"]);
  });

  test("the same verdict whether XING's jobs were taken before or after the login wall", () => {
    const cap = capOrder(["linkedin:4002", "linkedin:4010"]);
    // Wall first: every other XING job waits for the next window.
    const wallFirst = pipeline({ ...cap, "board:5001": WAITING, "board:5002": WAITING, "board:5006": WAITING, "board:5007": WAITING });
    assert.deepEqual(failing(wallFirst), []);
    // Wall last: they were all done before it.
    assert.deepEqual(failing(pipeline({ ...cap })), []);
    // In between.
    assert.deepEqual(failing(pipeline({ ...cap, "board:5002": WAITING, "board:5007": WAITING })), []);
  });

  test("a XING job that waits while the login wall was never hit fails the group", () => {
    const cap = capOrder(["linkedin:4002", "linkedin:4010"]);
    const record = pipeline({ ...cap, "board:5001": WAITING, "board:5008": { state: "released" } });
    assert.deepEqual(failing(record), ["posting-board:5008", "group-xing-stop"]);
  });

  test("a wrong outcome names the posting: the written-answers rule must flag, not submit, the unanswerable question", () => {
    const record = pipeline({ ...capOrder(["linkedin:4002", "linkedin:4010"]), "board:5007": { state: "submitted", flagKind: null } });
    const failed = checkScenario(record).filter((c) => c.status === "fail");
    assert.deepEqual(failed.map((c) => c.id), ["posting-board:5007"]);
    assert.match(failed[0]?.detail ?? "", /expected needs-you:unknown-question.*got submitted/);
  });

  test("a posting missing from the run fails, and a merged route follows its job", () => {
    const record = pipeline({ ...capOrder(["linkedin:4002", "linkedin:4010"]) });
    record.jobs = record.jobs.filter((j) => j.jobId !== "greenhouse:1001");
    // The duplicate (5004) points at 1001's form and stays skipped, so only 1001 fails.
    assert.deepEqual(failing(record), ["posting-greenhouse:1001"]);
  });

  test("a dry run asserts nothing: it stops at every Submit", () => {
    const [only] = checkScenario(pipeline({}, true));
    assert.equal(checkScenario(pipeline({}, true)).length, 1);
    assert.equal(only?.status, "skip");
  });
});

/** The Easy Apply jobs the cap lets through are submitted; every other member waits for the next window. */
function capOrder(sent: string[]): Record<string, Partial<PipelineJob>> {
  const out: Record<string, Partial<PipelineJob>> = {};
  for (const p of SCENARIO.filter((p) => p.group === "linkedin-cap")) out[p.key] = sent.includes(p.key) ? { state: "submitted" } : WAITING;
  return out;
}
