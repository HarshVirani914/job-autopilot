// The two applying transitions that also write the tracker (#133): a job becomes submitted or needs-you,
// and its tracker row follows in the same call. These run on a real in-memory RunStore, with no server, no
// browser and no mock site: the store is the state the transitions move, so a stub of it would test the stub.
// The run is seeded through the store because no tool-free way to reach "an agent holds this job" exists.

import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { describe, test, type TestContext } from "node:test";

import type { ApplyingDeps, NeedsYouEvent } from "../src/applying/apply.ts";
import { markNeedsYou, markSubmitted } from "../src/applying/transitions.ts";
import { mergeKey } from "../src/discovery/dedupe.ts";
import type { NormalisedPosting } from "../src/discovery/posting.ts";
import { RunStore, StateError } from "../src/pipeline/store.ts";
import { lockTracker, PNG, tempDir, trackerRows } from "./applying-kit.ts";

const AGENT = "agent-1";
const JOB = "job-1";
const NOW = new Date("2026-11-30T10:00:00Z");

const POSTING: NormalisedPosting = {
  id: JOB,
  source: "greenhouse",
  sourceId: "1",
  board: "acme",
  company: "Acme",
  title: "AI Engineer",
  location: "Berlin",
  description: "Build things.",
  postedAt: null,
  applyUrl: "https://boards.greenhouse.io/acme/jobs/1",
  contentHash: "h",
};

interface Seed {
  store: RunStore;
  deps: ApplyingDeps;
  dataDir: string;
  needsYou: NeedsYouEvent[];
  submitted: string[];
}

/**
 * A run whose job `JOB` is held by `AGENT` in state applying, with the draft that claiming it creates. Only the
 * parts of ApplyingDeps these transitions read are filled in.
 */
function seed(t: TestContext, options: { dryRun?: boolean } = {}): Seed {
  const dataDir = tempDir(t, "autopilot-transitions-data-");
  const proofDir = tempDir(t, "autopilot-transitions-proof-");
  const store = new RunStore(":memory:", () => NOW);
  t.after(() => store.close());
  store.lifecycle.startRun(options.dryRun ?? false);
  store.lifecycle.completePhase("warm-up");
  store.postings.upsertPosting(POSTING, mergeKey(POSTING), undefined);
  store.jobs.addJob(JOB);
  store.jobs.moveJob(JOB, "selected");
  store.claims.claimJob(AGENT, () => "Acme_AIEngineer");
  store.drafts.setDraftPosting(JOB, { company: "Acme", role: "AI Engineer", url: POSTING.applyUrl }, {});
  store.jobs.moveJob(JOB, "drafted");
  store.jobs.moveJob(JOB, "released");
  const app = store.applications.claimApplication(AGENT, () => ({ system: "greenhouse", applyUrl: POSTING.applyUrl }));
  assert.equal(app?.jobId, JOB, "the seed hands the job to the agent");
  const needsYou: NeedsYouEvent[] = [];
  const submitted: string[] = [];
  const deps = {
    applying: { proofDir },
    staging: { dataDir },
    now: () => NOW,
    needsYou: (e: NeedsYouEvent) => needsYou.push(e),
    onSubmitted: (_run: string, job: string) => submitted.push(job),
  } as unknown as ApplyingDeps;
  return { store, deps, dataDir, needsYou, submitted };
}

const flag = { kind: "captcha", detail: "a CAPTCHA on the form", url: "https://boards.greenhouse.io/acme/jobs/1/apply", screenshot: null } as const;
const page = { url: "https://boards.greenhouse.io/acme/confirmation", html: "<p>Thanks</p>" };

describe("markNeedsYou", () => {
  test("moves the job, stores the flag and writes the NeedsYou row together", (t) => {
    const s = seed(t);
    const app = markNeedsYou(s.store, s.deps, JOB, flag);
    assert.equal(s.store.jobs.jobState(JOB), "needs-you");
    assert.equal(app.flag?.["kind"], "captcha");
    assert.equal(app.flag?.["detail"], "a CAPTCHA on the form");
    assert.equal(app.tracker?.["status"], "written");
    assert.equal(app.tracker?.["wrote"], "NeedsYou");
    const rows = trackerRows(s.dataDir);
    assert.equal(rows.length, 1);
    assert.equal(rows[0]?.status, "NeedsYou");
    assert.match(rows[0]?.notes ?? "", /captcha: a CAPTCHA on the form/);
    assert.deepEqual(s.needsYou.map((e) => [e.jobId, e.kind, e.company]), [[JOB, "flagged", "Acme"]]);
  });

  test("saves a screenshot of the blocking page next to the proof", (t) => {
    const s = seed(t);
    const app = markNeedsYou(s.store, s.deps, JOB, { ...flag, screenshot: PNG });
    const shot = app.flag?.["screenshot"];
    assert.equal(typeof shot, "string");
    assert.ok(existsSync(shot as string));
    assert.ok(readFileSync(shot as string).subarray(1, 4).toString() === "PNG");
  });

  test("a screenshot that is not a PNG is refused before anything moves", (t) => {
    const s = seed(t);
    assert.throws(() => markNeedsYou(s.store, s.deps, JOB, { ...flag, screenshot: Buffer.from("not a png").toString("base64") }), /not a base64 PNG/);
    assert.equal(s.store.jobs.jobState(JOB), "applying");
    assert.deepEqual(trackerRows(s.dataDir), []);
    assert.deepEqual(s.needsYou, []);
  });

  test("a dry run writes no tracker row and says so", (t) => {
    const s = seed(t, { dryRun: true });
    const app = markNeedsYou(s.store, s.deps, JOB, flag);
    assert.equal(s.store.jobs.jobState(JOB), "needs-you");
    assert.equal(app.tracker?.["status"], "dry-run");
    assert.deepEqual(trackerRows(s.dataDir), []);
  });

  test("a tracker that cannot be written does not undo the flag", (t) => {
    const s = seed(t);
    t.after(lockTracker(s.dataDir));
    const app = markNeedsYou(s.store, s.deps, JOB, flag);
    assert.equal(s.store.jobs.jobState(JOB), "needs-you");
    assert.equal(app.tracker?.["status"], "failed");
  });
});

describe("markSubmitted", () => {
  const input = { agent: AGENT, jobId: JOB };

  test("moves the job, keeps the proof and writes the Submitted row", (t) => {
    const s = seed(t);
    const run = s.store.lookup.mustLatest();
    const result = markSubmitted(s.store, s.deps, input, run.id, page, Buffer.from("png"), "url");
    assert.equal(s.store.jobs.jobState(JOB), "submitted");
    assert.equal(result.tracker.status, "written");
    assert.equal(readFileSync(result.proof.page, "utf8"), page.html);
    assert.ok(existsSync(result.proof.screenshot));
    const submission = s.store.applications.application(JOB)?.submission;
    assert.equal(submission?.["url"], page.url);
    assert.equal(submission?.["by"], "url");
    assert.equal(trackerRows(s.dataDir)[0]?.status, "Submitted");
    assert.deepEqual(s.submitted, [JOB]);
  });

  test("a confirmation read from the page's wording is marked as such in the note", (t) => {
    const s = seed(t);
    markSubmitted(s.store, s.deps, input, s.store.lookup.mustLatest().id, page, Buffer.from("png"), "page-text");
    assert.match(trackerRows(s.dataDir)[0]?.notes ?? "", /confirmation page wording/);
  });

  test("another agent cannot record it: nothing moves and no row is written", (t) => {
    const s = seed(t);
    assert.throws(
      () => markSubmitted(s.store, s.deps, { agent: "other", jobId: JOB }, s.store.lookup.mustLatest().id, page, Buffer.from("png"), "url"),
      StateError,
    );
    assert.equal(s.store.jobs.jobState(JOB), "applying");
    assert.deepEqual(trackerRows(s.dataDir), []);
    assert.deepEqual(s.submitted, []);
  });

  test("a submitted job stays submitted when the tracker cannot be written", (t) => {
    const s = seed(t);
    t.after(lockTracker(s.dataDir));
    const result = markSubmitted(s.store, s.deps, input, s.store.lookup.mustLatest().id, page, Buffer.from("png"), "url");
    assert.equal(s.store.jobs.jobState(JOB), "submitted");
    assert.equal(result.tracker.status, "failed");
    assert.equal(s.store.applications.application(JOB)?.tracker?.["status"], "failed");
    assert.deepEqual(s.submitted, [JOB]);
  });
});
