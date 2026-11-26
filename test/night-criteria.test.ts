// The night and dashboard criteria of the acceptance checker (issue #110, section 4),
// against hand-built records: a good night passes, and each thing the criteria watch for
// fails them. Pure: no server, no model.

import assert from "node:assert/strict";
import { describe, test } from "node:test";

import type { NightRecord, PipelineJob, PipelineRecord } from "../src/acceptance/check.ts";
import { checkDashboard, type DashboardRecord } from "../src/acceptance/check-dashboard.ts";
import { checkNight } from "../src/acceptance/check-night.ts";

const job = (jobId: string, state: string, applyUrl: string | null = null): PipelineJob => ({
  jobId, state, reason: null, title: jobId, applyUrl, sourceUrls: [], flagKind: null, openCheck: null,
});
const passed = { select: 0, "check-truth": 0, build: 0, "ats-check": 0 };

function record(night: Partial<NightRecord> = {}, jobs: PipelineJob[] = [job("a", "submitted", "http://x/a")]): PipelineRecord {
  return {
    run: { id: "run-1", dryRun: false, status: "finished", phase: "reporting" },
    jobs,
    night: {
      discovery: [{ sources: 4, read: 4, unread: 0, outcome: "done" }],
      drafts: [{ jobId: "a", verdict: "apply", commands: passed, criticalProposals: 0 }],
      formValues: [{ jobId: "a", field: "Notice period", source: "answers", ref: "answers.yml#notice" }],
      ...night,
    },
  };
}
const status = (p: PipelineRecord, id: string) => checkNight(p).find((c) => c.id === id);

describe("night criteria", () => {
  test("a good night passes all three", () => {
    assert.deepEqual(checkNight(record()).map((c) => c.status), ["pass", "pass", "pass"]);
  });

  test("a record without night data skips them, so older records still check", () => {
    const { night: _night, ...bare } = record();
    assert.deepEqual(checkNight(bare).map((c) => c.status), ["skip", "skip", "skip"]);
  });

  test("discovery fails when a source stayed unread or the session did not end done", () => {
    assert.equal(status(record({ discovery: [{ sources: 4, read: 3, unread: 1, outcome: "done" }] }), "discovery-read")?.status, "fail");
    assert.equal(status(record({ discovery: [{ sources: 4, read: 4, unread: 0, outcome: "out-of-time" }] }), "discovery-read")?.status, "fail");
    assert.equal(status(record({ discovery: [] }), "discovery-read")?.status, "fail");
  });

  test("tailoring fails for an applied-to job with no verdict, a failed build command or no draft", () => {
    const bad = (d: Partial<NightRecord["drafts"][number]>) => record({ drafts: [{ jobId: "a", verdict: "apply", commands: passed, criticalProposals: 0, ...d }] });
    assert.equal(status(bad({ verdict: null }), "tailoring-built")?.status, "fail");
    assert.equal(status(bad({ commands: { ...passed, build: 1 } }), "tailoring-built")?.status, "fail");
    assert.match(status(bad({ commands: { select: 0 } }), "tailoring-built")?.detail ?? "", /check-truth never ran/);
    assert.equal(status(record({ drafts: [] }), "tailoring-built")?.status, "fail");
  });

  test("tailoring skips when no job reached applying, and a job that did not is not held to the build chain", () => {
    assert.equal(status(record({}, [job("a", "skipped")]), "tailoring-built")?.status, "skip");
    const p = record({ drafts: [{ jobId: "a", verdict: "apply", commands: passed, criticalProposals: 0 }, { jobId: "b", verdict: null, commands: {}, criticalProposals: 0 }] }, [job("a", "submitted", "http://x/a"), job("b", "skipped")]);
    assert.equal(status(p, "tailoring-built")?.status, "pass");
  });

  test("answers fail for a value without a source, a written diversity answer, or a written answer resting on nothing", () => {
    const values = (v: { field: string; source: string; ref: string }) => record({ formValues: [{ jobId: "a", ...v }] });
    assert.equal(status(values({ field: "Notice", source: "", ref: "" }), "answers-sourced")?.status, "fail");
    assert.equal(status(values({ field: "Gender", source: "written", ref: "profile:x" }), "answers-sourced")?.status, "fail");
    assert.equal(status(values({ field: "Geschlecht (optional)", source: "written", ref: "profile:x" }), "answers-sourced")?.status, "fail");
    assert.equal(status(values({ field: "Why us?", source: "written", ref: "" }), "answers-sourced")?.status, "fail");
    assert.equal(status(values({ field: "Gender", source: "rule", ref: "optional-diversity" }), "answers-sourced")?.status, "pass");
    assert.equal(status(values({ field: "Why us?", source: "written", ref: "letter" }), "answers-sourced")?.status, "pass");
  });
});

describe("dashboard criterion", () => {
  const jobs = [job("a", "submitted"), job("b", "needs-you"), job("c", "skipped")];
  const view: DashboardRecord = { needsYou: ["b"], counts: { submitted: 1, "needs-you": 1, skipped: 1 }, submitted: ["a"] };
  const check = (v: DashboardRecord | null) => checkDashboard(record({}, jobs), v)[0];

  test("the same jobs on both sides pass", () => {
    assert.equal(check(view)?.status, "pass");
  });

  test("a job missing from the needs-you list, a different submitted list or a different count fails", () => {
    assert.equal(check({ ...view, needsYou: [] })?.status, "fail");
    assert.equal(check({ ...view, submitted: [] })?.status, "fail");
    assert.match(check({ ...view, counts: { ...view.counts, skipped: 2 } })?.detail ?? "", /skipped: summary 2, state 1/);
  });

  test("a job handed back for a refill is listed by the UI while the state calls it released", () => {
    const p = record({}, [job("a", "submitted"), job("b", "released")]);
    assert.equal(checkDashboard(p, { needsYou: ["b"], counts: { submitted: 1, released: 1 }, submitted: ["a"] })[0]?.status, "pass");
  });

  test("the criterion skips when the UI does not answer or there is no run", () => {
    assert.equal(check(null)?.status, "skip");
    assert.equal(checkDashboard({ run: null, jobs: [] }, view)[0]?.status, "skip");
  });
});
