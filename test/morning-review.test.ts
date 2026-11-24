// Issue #25: the morning review. The pipeline server runs as the agent harness runs it
// (test/harness.ts) against the mock application site; the review UI runs as its own
// process on the same state database and is driven over HTTP, as its web app drives it.
// Checked: the run summary file is written whenever a run ends, stopped or finished, with
// the submitted job's proof, the queued and flagged jobs and the reasons; provisional
// decisions go through the Resumes promote command (cv/provisional.mjs); approved queued
// jobs are released only on a later night's run and skipped ones end; answers to flagged
// questions are saved into answers.yml and used by the next lookup; the vault is never
// opened by the review server.

import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { chmodSync, existsSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { after, afterEach, before, describe, test, type TestContext } from "node:test";

import { parse } from "yaml";

import { generateX25519Identity } from "age-encryption";

import { Vault } from "../src/accounts/vault.ts";
import { RunStore } from "../src/pipeline/store.ts";
import { startMockSite, type MockSite } from "../src/mock-site/server.ts";
import { applyingRun, lockTracker, refused, submitForm, tempDir, type AgentBrowser, type Handed, type Setup } from "./applying-kit.ts";
import { DiscoveryKit, idIn, NOW } from "./discovery-kit.ts";
import { startReviewUi, type ReviewClient } from "./review-kit.ts";

/** A throwaway password made at run time, so no password-like literal sits in the repository (GitGuardian). */
const testPassword = (): string => `test-${randomBytes(10).toString("hex")}`;

const kit = new DiscoveryKit();
let site: MockSite;

before(async () => {
  await kit.before();
  site = await startMockSite({ now: () => new Date(NOW) });
});
after(async () => {
  await site.close();
  await kit.after();
});
afterEach(async () => {
  site.reset();
  await kit.afterEach();
});

// NOW is 21:00 in Berlin on the 15th. The morning after, and the next evening in the
// run window (22:00 to 07:00, the default).
const MORNING = "2026-11-16T07:00:00.000Z";
const LATER_MORNING = "2026-11-16T07:30:00.000Z";
const NEXT_NIGHT = "2026-11-16T21:30:00.000Z";

interface Night extends Setup {
  browser: AgentBrowser;
  summaries: string;
  review: ReviewClient;
}

/** A Greenhouse run in phase applying with `jobs` drafted jobs, the first `queued` of them queued, and the review UI on it. */
async function night(t: TestContext, opts: { jobs?: number; queued?: number; dryRun?: boolean; reviewEnv?: Record<string, string> } = {}): Promise<Night> {
  const summaries = join(tempDir(t, "autopilot-summaries-"), "summaries");
  const queued = opts.queued ?? 1;
  const setup = await applyingRun(t, kit, {
    env: { AUTOPILOT_GREENHOUSE_BOARDS: `${site.url}/greenhouse`, AUTOPILOT_SUMMARY_DIR: summaries },
    discover: () => kit.discover("mockco"),
    jobs: opts.jobs ?? 3,
    fixFirst: queued,
    queued,
    dryRun: opts.dryRun ?? false,
  });
  const review = await startReviewUi(t, {
    AUTOPILOT_STATE_DB: kit.h.dbPath,
    AUTOPILOT_SUMMARY_DIR: summaries,
    AUTOPILOT_RESUMES: setup.resumes,
    AUTOPILOT_TRACKER: join(setup.resumes, "applications", "tracker.yml"),
    AUTOPILOT_ANSWERS: setup.answers,
    AUTOPILOT_NOW: MORNING,
    ...opts.reviewEnv,
  });
  return { ...setup, summaries, review };
}

const next = async (agent = "browser"): Promise<Handed> => (await kit.ok("next_application", { agent })) as unknown as Handed;

/** Submits MockCo's job 1001 (the mock form submitForm fills); jobs handed out before it are flagged. */
async function submit1001(browser: AgentBrowser): Promise<string> {
  const id = idIn("greenhouse", "1001");
  for (;;) {
    const handed = await next();
    assert.ok(handed.job, "job 1001 was handed out");
    if (handed.job.id !== id) {
      await kit.ok("flag_job", { agent: "browser", job_id: handed.job.id, kind: "error", detail: "not this test's job" });
      continue;
    }
    await kit.ok("ready_to_submit", { agent: "browser", job_id: id });
    const final = await submitForm(handed);
    await browser.show(final.url, final.page);
    await kit.ok("record_submission", { agent: "browser", job_id: id });
    return id;
  }
}

async function flagNextWithQuestion(question: string): Promise<string> {
  const handed = await next();
  assert.ok(handed.job);
  // Nothing the agent was given answers the question, so it flags the job with it.
  const res = await kit.ok("resolve_questions", { agent: "browser", job_id: handed.job.id, questions: [{ question, required: true }] });
  assert.deepEqual(res["write"], [question]);
  await kit.ok("flag_job", { agent: "browser", job_id: handed.job.id, kind: "unknown-question", detail: `no fact for: ${question}`, questions: [question] });
  return handed.job.id;
}

async function stateOf(jobId: string): Promise<string | undefined> {
  return (await kit.jobs()).get(jobId)?.state;
}

interface SummaryJson {
  run: { id: string; status: string; phase: string };
  submitted: { id: string; url: string | null; proof: { folder: string | null; screenshot: string | null; page: string | null } }[];
  queued: { id: string; reason: string | null; folder: string | null }[];
  flagged: { id: string; kind: string | null; questions: string[] }[];
  errors: { id: string; error: string }[];
  usage: { calls: number; totalTokens: number };
  minutes: number;
}

describe("run summary", () => {
  test("is written when the run is stopped from the review UI and again when it finishes, with proof, queued and flagged jobs", async (t) => {
    const n = await night(t, { jobs: 4 });
    const submitted = await submit1001(n.browser);
    const flagged = await flagNextWithQuestion("Do you hold a driving licence?");
    const runId = ((await kit.ok("get_status"))["run"] as { id: string }).id;

    assert.equal((await n.review.post("/api/stop")).status, 200);
    const md = join(n.summaries, `${runId}.md`);
    assert.ok(existsSync(md), "the stopped run's summary is written");
    const text = readFileSync(md, "utf8");
    assert.match(text, /Status: stopped in phase applying/);
    assert.match(text, /## Submitted \(1\)/);
    assert.match(text, /## Queued for you \(1\)\n\n- .*fit verdict fix-first/);
    assert.match(text, /## Needs you \(\d\)\n\n(- .*\n)*- .*unknown-question.*Do you hold a driving licence\?/);
    assert.match(text, /Model use: 0 calls, 0 tokens/);
    const json = JSON.parse(readFileSync(join(n.summaries, `${runId}.json`), "utf8")) as SummaryJson;
    assert.deepEqual(json.submitted.map((s) => s.id), [submitted]);
    const proof = json.submitted[0]?.proof;
    assert.ok(proof?.screenshot && existsSync(proof.screenshot), "the proof screenshot is named");
    assert.match(proof.screenshot, /final\.png$/);
    assert.match(proof.page ?? "", /confirmation\.html$/);
    assert.ok(proof.page && existsSync(proof.page), "the confirmation page is named");
    assert.deepEqual(json.flagged.find((f) => f.id === flagged)?.questions, ["Do you hold a driving licence?"]);
    assert.equal(json.queued.length, 1);
    assert.match(json.queued[0]?.folder ?? "", /^applications\//);

    // The review UI shows the same summary, live.
    const view = await n.review.json<{ runs: { id: string }[]; summary: SummaryJson }>("/api/summary");
    assert.deepEqual(view.runs.map((r) => r.id), [runId]);
    assert.equal(view.summary.run.status, "stopped");
    assert.equal(view.summary.queued.length, 1);
    assert.equal((await n.review.get("/api/summary?run=nope")).status, 404);

    // Resumed and finished by the agent: the file now describes the finished run.
    await kit.ok("resume_run");
    await kit.ok("complete_phase", { phase: "applying" });
    await kit.ok("complete_phase", { phase: "reporting" });
    const finished = readFileSync(md, "utf8");
    assert.match(finished, /Status: finished in phase reporting/);
    assert.match(finished, /## Submitted \(1\)/);
    // The agent reads the same summary to explain the night to the user.
    assert.equal((await kit.ok("get_run_summary"))["text"], finished);
  });

  test("is written when the agent stops the run with stop_run", async (t) => {
    const n = await night(t, { queued: 0, jobs: 1 });
    const run = ((await kit.ok("stop_run", { reason: "The user asked to stop" }))["run"]) as { id: string };
    const text = readFileSync(join(n.summaries, `${run.id}.md`), "utf8");
    assert.match(text, /Reason: The user asked to stop/);
    assert.match(text, /\| released \| 1 \|/);
  });
});

describe("queued jobs", () => {
  test("an approved job goes out in the next live run; a skipped one ends", async (t) => {
    const n = await night(t, { jobs: 4, queued: 4 });
    const run1 = ((await kit.ok("get_status"))["run"] as { id: string }).id;
    await kit.ok("complete_phase", { phase: "applying" });
    await kit.ok("complete_phase", { phase: "reporting" });

    type Item = { id: string; runId: string; reason: string | null; folder: string | null; decision: string | null; releasedInRun: string | null };
    const listed = (await n.review.json<{ items: Item[] }>("/api/queued")).items;
    assert.equal(listed.length, 4);
    for (const item of listed) {
      assert.equal(item.runId, run1);
      assert.match(item.reason ?? "", /fit verdict fix-first/);
      assert.match(item.folder ?? "", /^applications\//);
      assert.equal(item.decision, null);
      assert.equal("applyByHand" in item, false, "no job is left to apply to by hand (#71)");
    }
    // Of the mock site's postings, 1003 is still open and 1002 is closed.
    const pick = (sourceId: string): Item => listed.find((i) => i.id === idIn("greenhouse", sourceId)) ?? assert.fail(sourceId);
    const approve = pick("1003");
    const skip = pick("1002");
    const approved = await n.review.post(`/api/queued/${encodeURIComponent(approve.id)}/approve`);
    assert.equal(approved.status, 200, JSON.stringify(approved.data));
    assert.equal((approved.data["item"] as Item).decision, "approved");
    const trackerStatus = (folder: string | null): string | undefined => {
      const rows = parse(readFileSync(join(n.resumes, "applications", "tracker.yml"), "utf8")) as { folder: string; status: string }[];
      return rows.find((r) => r.folder === folder)?.status;
    };
    assert.equal(trackerStatus(skip.folder), "Queued", "the gate wrote the row as Queued");
    assert.equal((await n.review.post(`/api/queued/${encodeURIComponent(skip.id)}/skip`)).status, 200);
    assert.equal(trackerStatus(skip.folder), "Skipped", "Skip sets the tracker row to Skipped");
    assert.equal(trackerStatus(approve.folder), "Queued", "approving leaves the row Queued");

    // The Tracker page sets any row's status through the tracker script.
    const set = await n.review.post("/api/history/status", { folder: skip.folder, status: "Applied" });
    assert.equal(set.status, 200, JSON.stringify(set.data));
    assert.equal(trackerStatus(skip.folder), "Applied");
    assert.ok((set.data["statuses"] as string[]).includes("Rejected"), "the page is told which statuses it can set");
    assert.equal((await n.review.post("/api/history/status", { folder: skip.folder, status: "Ghosted" })).status, 400);
    assert.equal((await n.review.post("/api/history/status", { folder: "applications/Nobody_Role", status: "Applied" })).status, 404);
    assert.equal(trackerStatus(skip.folder), "Applied", "a refused change leaves the row as it was");
    assert.equal((await n.review.post(`/api/queued/${encodeURIComponent(approve.id)}/skip`)).status, 409, "a job is decided once");
    assert.equal((await n.review.post("/api/queued/nope/approve")).status, 404);

    // A dry run never takes an approved job: nothing is sent.
    await kit.restartAt(LATER_MORNING);
    await kit.ok("start_run", { dry_run: true });
    for (const phase of ["warm-up", "discovery", "selection", "tailoring"]) await kit.ok("complete_phase", { phase });
    assert.equal((await next()).job, null);
    assert.equal(await stateOf(approve.id), undefined);
    for (const phase of ["applying", "reporting"]) await kit.ok("complete_phase", { phase });

    // The next live run, whenever it starts (here the same morning): the approved job is released into it and handed out, with its draft.
    await kit.restartAt(LATER_MORNING);
    await kit.ok("start_run");
    for (const phase of ["warm-up", "discovery", "selection", "tailoring"]) await kit.ok("complete_phase", { phase });
    const run2 = ((await kit.ok("get_status"))["run"] as { id: string }).id;
    const handed = await next();
    assert.equal(handed.job?.id, approve.id, JSON.stringify(handed.setAside));
    assert.ok(handed.staging?.documents.some((d) => d.id === "cv"), "its CV is staged");
    assert.equal(await stateOf(skip.id), undefined, "the skipped job is not in the run");
    // Only the approved job joined the run; the undecided ones wait for the user.
    assert.deepEqual([...(await kit.jobs()).keys()], [approve.id]);

    const after = new Map((await n.review.json<{ items: Item[] }>("/api/queued")).items.map((i) => [i.id, i]));
    assert.deepEqual([after.get(approve.id)?.decision, after.get(approve.id)?.releasedInRun], ["approved", run2]);
    assert.deepEqual([after.get(skip.id)?.decision, after.get(skip.id)?.releasedInRun], ["skipped", null]);
    assert.equal([...after.values()].filter((i) => i.decision === null).length, 2);
  });
});

describe("apply now (#102)", () => {
  test("an apply-only run hands out only the approved and handed-back jobs, with the user's note, and has no rounds", async (t) => {
    const n = await night(t, { jobs: 4, queued: 1 });
    // One job needs the user; the others are flagged off so the run can finish.
    const flagged = await flagNextWithQuestion("Do you hold a driving licence?");
    for (let handed = await next(); handed.job; handed = await next()) {
      await kit.ok("flag_job", { agent: "browser", job_id: handed.job.id, kind: "error", detail: "not this test's job" });
    }
    await kit.ok("complete_phase", { phase: "applying" });
    await kit.ok("complete_phase", { phase: "reporting" });

    // The morning: The user answers the flagged job by hand and presses Done with a note,
    // after the run finished; and approves the queued job.
    const done = await n.review.post(`/api/jobs/${encodeURIComponent(flagged)}/done`, { note: "  Licence question answered; upload the CV next.  " });
    assert.equal(done.status, 200, JSON.stringify(done.data));
    assert.equal(done.data["waits"], true, "the finished run cannot take it; it waits for the next live run");
    const [queued] = (await n.review.json<{ items: { id: string }[] }>("/api/queued")).items;
    assert.ok(queued);
    assert.equal((await n.review.post(`/api/queued/${encodeURIComponent(queued.id)}/approve`)).status, 200);
    const status = await n.review.json<{ applyNow: { action: string | null; pending: { approved: number; handedBack: number } } }>("/api/status");
    assert.deepEqual(status.applyNow.pending, { approved: 1, handedBack: 1 });
    assert.equal(status.applyNow.action, "apply", "with no run open, Apply now starts an apply-only run");

    await kit.restartAt(LATER_MORNING);
    refused(await kit.h.call("start_run", { dry_run: true, apply_only: true }), /apply.only/i);
    const run = (await kit.ok("start_run", { apply_only: true }))["run"] as { id: string; phase: string; applyOnly: boolean; dryRun: boolean };
    assert.deepEqual([run.phase, run.applyOnly, run.dryRun], ["applying", true, false]);

    const handedOut = new Map<string, Handed & { handoff: { mode: string; note: string | null } | null }>();
    // A posting that closed since is set aside instead of handed out (the mock site's 1002 is closed).
    const setAside = new Set<string>();
    for (let handed = await next(); ; handed = await next()) {
      for (const s of handed.setAside) setAside.add(s.id);
      if (!handed.job) break;
      handedOut.set(handed.job.id, handed as Handed & { handoff: { mode: string; note: string | null } | null });
      await kit.ok("flag_job", { agent: "browser", job_id: handed.job.id, kind: "error", detail: "not this test's job" });
    }
    assert.deepEqual([...handedOut.keys(), ...setAside].sort(), [flagged, queued.id].sort(), "only the approved and handed-back jobs");
    // Its other jobs are the last run's that still need the user, carried over, never handed out.
    const others = [...(await kit.jobs()).values()].filter((j) => j.id !== flagged && j.id !== queued.id);
    assert.ok(others.every((j) => j.state === "needs-you" && !handedOut.has(j.id)), JSON.stringify(others));
    const back = handedOut.get(flagged)?.handoff;
    assert.deepEqual(back && { mode: back.mode, note: back.note }, { mode: "continue", note: "Licence question answered; upload the CV next." });

    const round = await kit.ok("start_round");
    assert.equal(round["started"], false);
    assert.match(String(round["detail"]), /apply-only run/);
    await kit.ok("complete_phase", { phase: "applying" });
    await kit.ok("complete_phase", { phase: "reporting" });
    assert.deepEqual((await n.review.json<{ applyNow: { pending: unknown } }>("/api/status")).applyNow.pending, { approved: 0, handedBack: 0 });
  });

  test("a note longer than 500 characters is refused", async (t) => {
    const n = await night(t, { jobs: 2, queued: 0 });
    const flagged = await flagNextWithQuestion("Do you hold a driving licence?");
    const res = await n.review.post(`/api/jobs/${encodeURIComponent(flagged)}/done`, { note: "x".repeat(501) });
    assert.equal(res.status, 409, JSON.stringify(res.data));
    assert.equal(await stateOf(flagged), "needs-you");
  });
});

describe("a resolved job always gets finished (#104)", () => {
  /** Flags every job next_application still hands out, so the run can move on. */
  async function flagTheRest(): Promise<void> {
    for (let handed = await next(); handed.job; handed = await next()) {
      await kit.ok("flag_job", { agent: "browser", job_id: handed.job.id, kind: "error", detail: "not this test's job" });
    }
  }

  test("Done while the run reports is carried over, and the review UI starts Hermes for it once the run has ended", async (t) => {
    // A stand-in for the hermes CLI records each start's arguments, one per line, then a separator.
    const bin = tempDir(t, "autopilot-hermes-bin-");
    const argv = join(bin, "argv.txt");
    const stub = join(bin, "hermes");
    writeFileSync(stub, `#!/bin/sh\nfor a in "$@"; do printf '%s\\n' "$a" >> '${argv}'; done\necho --- >> '${argv}'\n`, { mode: 0o755 });
    const n = await night(t, {
      jobs: 2,
      queued: 0,
      reviewEnv: {
        AUTOPILOT_AUTO_APPLY: "1",
        AUTOPILOT_AUTO_APPLY_MS: "50",
        AUTOPILOT_HERMES_COMMAND: stub,
        AUTOPILOT_SERVICES_DIR: join(bin, "services"),
      },
    });
    const flagged = await flagNextWithQuestion("Do you hold a driving licence?");
    await flagTheRest();
    await kit.ok("complete_phase", { phase: "applying" });

    // The run is reporting: it hands out nothing more, so the job is carried over.
    const done = await n.review.post(`/api/jobs/${encodeURIComponent(flagged)}/done`, { note: "Answered it." });
    assert.equal(done.status, 200, JSON.stringify(done.data));
    assert.deepEqual([done.data["waits"], done.data["next"]], [true, "next-run"]);
    await new Promise((r) => setTimeout(r, 300));
    assert.equal(existsSync(argv), false, "nothing is started while the run is still running");

    await kit.ok("complete_phase", { phase: "reporting" });
    for (let i = 0; i < 100 && !existsSync(argv); i++) await new Promise((r) => setTimeout(r, 50));
    assert.ok(existsSync(argv), "Hermes was started");
    await new Promise((r) => setTimeout(r, 400));
    const starts = readFileSync(argv, "utf8").split("---\n").filter(Boolean);
    assert.equal(starts.length, 1, "started once for the hand-back, not again on every check");
    assert.match(starts[0] ?? "", /^-p\njob-autopilot\nchat\n-Q\n-s\njob-autopilot-run\n-q\nApply now: start an apply-only run/);

    // The apply-only run Hermes starts takes it, with the note.
    await kit.restartAt(LATER_MORNING);
    await kit.ok("start_run", { apply_only: true });
    const handed = (await next()) as Handed & { handoff: { note: string | null } | null };
    assert.equal(handed.job?.id, flagged);
    assert.equal(handed.handoff?.note, "Answered it.");
  });

  test("a dry run's job is not carried into a live run, but one the user hands back after it is over is", async (t) => {
    const n = await night(t, { jobs: 2, queued: 0, dryRun: true });
    const flagged = await flagNextWithQuestion("Do you hold a driving licence?");
    await flagTheRest();
    await kit.ok("complete_phase", { phase: "applying" });
    await kit.ok("complete_phase", { phase: "reporting" });
    const before = await n.review.json<{ applyNow: { pending: { handedBack: number } } }>("/api/status");
    assert.equal(before.applyNow.pending.handedBack, 0, "a flagged dry-run job waits for the user, not for a live run");

    const done = await n.review.post(`/api/jobs/${encodeURIComponent(flagged)}/done`, { note: "Answered it." });
    assert.equal(done.status, 200, JSON.stringify(done.data));
    assert.deepEqual([done.data["waits"], done.data["next"]], [true, "next-run"]);
    const status = await n.review.json<{ applyNow: { pending: { handedBack: number } } }>("/api/status");
    assert.equal(status.applyNow.pending.handedBack, 1);

    await kit.restartAt(LATER_MORNING);
    await kit.ok("start_run", { apply_only: true });
    const handed = (await next()) as Handed & { handoff: { note: string | null } | null };
    assert.equal(handed.job?.id, flagged, "the live apply-only run hands out the job handed back from the dry run");
    assert.equal(handed.handoff?.note, "Answered it.");
  });
});

describe("documents (#106)", () => {
  test("each drafted job of a run lists its PDFs, and only those PDFs are served", async (t) => {
    const n = await night(t, { jobs: 2, queued: 0 });
    type View = { runId: string; runs: { id: string }[]; items: { id: string; state: string; folder: string | null; files: { name: string; label: string; bytes: number }[] }[] };
    const view = await n.review.json<View>("/api/documents");
    assert.equal(view.items.length, 2, "both drafted jobs");
    const item = view.items[0];
    assert.ok(item?.folder);
    assert.equal(item.state, "released");
    const cv = item.files.find((f) => f.name === "cv.pdf");
    assert.ok(cv, JSON.stringify(item.files));
    assert.equal(cv.label, "CV");
    assert.equal(item.files.some((f) => !f.name.endsWith(".pdf")), false, "only PDFs are listed");

    const folder = join(n.resumes, "applications", item.folder);
    const doc = (jobId: string, file: string, run = view.runId) =>
      fetch(new URL(`/api/documents/${encodeURIComponent(jobId)}/${encodeURIComponent(file)}?run=${encodeURIComponent(run)}`, n.review.url));
    const res = await doc(item.id, "cv.pdf");
    assert.equal(res.status, 200);
    assert.equal(res.headers.get("content-type"), "application/pdf");
    assert.deepEqual(Buffer.from(await res.arrayBuffer()), readFileSync(join(folder, "cv.pdf")));

    // Nothing else: another file type, a path out of the folder, a link out of it, an unknown run or job.
    const outside = join(tempDir(t, "autopilot-outside-"), "secret.pdf");
    writeFileSync(outside, "%PDF secret");
    symlinkSync(outside, join(folder, "linked.pdf"));
    for (const [jobId, file, run] of [
      [item.id, "job_posting.md", view.runId],
      [item.id, "../cv.pdf", view.runId],
      [item.id, "linked.pdf", view.runId],
      [item.id, "cv.pdf", "run-nope"],
      ["job-nope", "cv.pdf", view.runId],
    ] as const) {
      const refused = await doc(jobId, file, run);
      assert.equal(refused.status, 404, `${jobId} ${file} ${run}`);
    }
    assert.equal((await n.review.get("/api/documents?run=run-nope")).status, 404);
  });
});

describe("an approval for a job that is already over", () => {
  test("never releases it into a run again, and stops waiting", async (t) => {
    const n = await night(t, { jobs: 4, queued: 1 });
    const run1 = ((await kit.ok("get_status"))["run"] as { id: string }).id;
    for (let handed = await next(); handed.job; handed = await next()) {
      await kit.ok("flag_job", { agent: "browser", job_id: handed.job.id, kind: "error", detail: "not this test's job" });
    }
    await kit.ok("complete_phase", { phase: "applying" });
    await kit.ok("complete_phase", { phase: "reporting" });
    const [queued] = (await n.review.json<{ items: { id: string }[] }>("/api/queued")).items;
    assert.ok(queued);
    assert.equal((await n.review.post(`/api/queued/${encodeURIComponent(queued.id)}/approve`)).status, 200);
    // The user applied to it themselves and the employer's mail proved it (HUK, 2026-11-24). No tool
    // submits a queued job, so the store records the proof as classify_replies would.
    const store = new RunStore(kit.h.dbPath);
    store.confirmSubmittedByMail(run1, queued.id, { id: "mail-1", from: "jobs@mockco.example", receivedAt: "2026-11-16T06:00:00.000Z", subject: "Danke für Ihre Bewerbung" });
    store.close();

    await kit.restartAt(LATER_MORNING);
    await kit.ok("start_run", { apply_only: true });
    assert.equal((await next()).job, null, "the submitted job is not applied to twice");
    assert.equal(await stateOf(queued.id), undefined);
    assert.deepEqual((await n.review.json<{ applyNow: { pending: unknown } }>("/api/status")).applyNow.pending, { approved: 0, handedBack: 0 });
  });
});

describe("skipping a queued job when the tracker write fails", () => {
  test("the API answers with the tracker error and the job stays undecided", async (t) => {
    const n = await night(t, { jobs: 1, queued: 1 });
    await kit.ok("complete_phase", { phase: "applying" });
    await kit.ok("complete_phase", { phase: "reporting" });
    t.after(lockTracker(n.resumes));
    type Item = { id: string; folder: string | null; decision: string | null };
    const [job] = (await n.review.json<{ items: Item[] }>("/api/queued")).items;
    assert.ok(job);
    const res = await n.review.post(`/api/queued/${encodeURIComponent(job.id)}/skip`);
    assert.equal(res.status, 502, JSON.stringify(res.data));
    assert.match(String(res.data["error"]), /tracker could not be set to Skipped.*EACCES/s);
    const [after] = (await n.review.json<{ items: Item[] }>("/api/queued")).items;
    assert.equal(after?.decision, null, "an unrecorded Skip can be retried");
    const rows = parse(readFileSync(join(n.resumes, "applications", "tracker.yml"), "utf8")) as { folder: string; status: string }[];
    assert.equal(rows.find((r) => r.folder === job.folder)?.status, "Queued");
  });
});

describe("queued jobs in a dry run", () => {
  test("an approved job is never released into a dry run; it waits for the next live run", async (t) => {
    const n = await night(t, { jobs: 4, queued: 4 });
    await kit.ok("complete_phase", { phase: "applying" });
    await kit.ok("complete_phase", { phase: "reporting" });
    const id = idIn("greenhouse", "1003");
    assert.equal((await n.review.post(`/api/queued/${encodeURIComponent(id)}/approve`)).status, 200);

    await kit.restartAt(NEXT_NIGHT);
    await kit.ok("start_run", { dry_run: true });
    for (const phase of ["warm-up", "discovery", "selection", "tailoring"]) await kit.ok("complete_phase", { phase });
    assert.equal((await next()).job, null);
    assert.equal(await stateOf(id), undefined);
    const item = (await n.review.json<{ items: { id: string; releasedInRun: string | null }[] }>("/api/queued")).items.find((i) => i.id === id);
    assert.equal(item?.releasedInRun, null);
  });
});

describe("answers", () => {
  test("an answer to a flagged question is saved into answers.yml and answers it from then on", async (t) => {
    const n = await night(t);
    const question = "Do you hold a driving licence?";
    const jobId = await flagNextWithQuestion(question);

    type View = { path: string; pending: { question: string; jobs: { id: string }[] }[]; entries: { id: string; questions: string[]; answer: string }[] };
    const before = await n.review.json<View>("/api/answers");
    assert.deepEqual(before.pending.map((p) => [p.question, p.jobs.map((j) => j.id)]), [[question, [jobId]]]);

    const saved = await n.review.post("/api/answers", { question, answer: "Yes, class B" });
    assert.equal(saved.status, 200, JSON.stringify(saved.data));
    assert.deepEqual(saved.data, { id: "do-you-hold-a-driving-licence", created: true });
    const lookup = await kit.ok("lookup_answer", { question, required: true });
    assert.equal(lookup["answer"], "Yes, class B");
    assert.equal((await n.review.json<View>("/api/answers")).pending.length, 0);
    assert.equal((await n.review.post("/api/answers", { question, answer: "No" })).status, 409, "a question is answered once");

    // Another wording joins the same entry as a variant.
    const variant = await n.review.post("/api/answers", { question: "Driving licence (class B)?", answer: "", id: "do-you-hold-a-driving-licence" });
    assert.deepEqual(variant.data, { id: "do-you-hold-a-driving-licence", created: false });
    assert.equal((await kit.ok("lookup_answer", { question: "Driving licence (class B)?", required: true }))["answer"], "Yes, class B");
    const file = parse(readFileSync(n.answers, "utf8")) as { answers: { id: string; questions: string[] }[] };
    assert.deepEqual(file.answers.find((a) => a.id === "do-you-hold-a-driving-licence")?.questions, [question, "Driving licence (class B)?"]);
    assert.equal((await n.review.post("/api/answers", { question: 3, answer: "x" })).status, 400);
  });
});

describe("provisional text", () => {
  // Seeded in library/provisional.yml as tailoring writes it: propose_provisional works
  // only while a job is drafting, which these tests do not need.
  function seed(resumes: string, ids: string[]): void {
    const items = ids.map((id) => ({
      id,
      kind: "bullet",
      story: "techstaunch",
      for_app: "MockCo_MLEngineer",
      en: `Built the ${id} pipeline.`,
      sources: ["stories/techstaunch.yml#what_i_did"],
      critical: false,
      proposed: "2026-11-15",
    }));
    writeFileSync(join(resumes, "library", "provisional.yml"), `items:\n${items.map((i) => `  - ${JSON.stringify(i)}`).join("\n")}\n`);
  }

  test("approve (edited) moves the item into the library, reject drops it; failures are reported and change nothing", async (t) => {
    const n = await night(t);
    seed(n.resumes, ["tb-alpha", "tb-beta", "tb-gamma"]);
    type Item = { id: string; en: string | null; forApp: string | null };
    const items = (await n.review.json<{ items: Item[] }>("/api/provisional")).items;
    assert.deepEqual(items.map((i) => [i.id, i.forApp]), [
      ["tb-alpha", "MockCo_MLEngineer"],
      ["tb-beta", "MockCo_MLEngineer"],
      ["tb-gamma", "MockCo_MLEngineer"],
    ]);

    const approved = await n.review.post("/api/provisional/tb-alpha", { action: "approve", en: "Built the alpha data pipeline." });
    assert.equal(approved.status, 200, JSON.stringify(approved.data));
    assert.match(String(approved.data["output"]), /tb-alpha approved/);
    assert.equal((await n.review.post("/api/provisional/tb-beta", { action: "reject" })).status, 200);
    const bullets = (parse(readFileSync(join(n.resumes, "library", "bullets", "techstaunch.yml"), "utf8")) as { bullets: { id: string; en: string; approved: boolean }[] }).bullets;
    assert.deepEqual(bullets.filter((b) => b.id.startsWith("tb-")).map((p) => [p.id, p.en, p.approved]), [["tb-alpha", "Built the alpha data pipeline.", true]]);
    assert.deepEqual((await n.review.json<{ items: Item[] }>("/api/provisional")).items.map((i) => i.id), ["tb-gamma"]);

    assert.equal((await n.review.post("/api/provisional/tb-alpha", { action: "approve" })).status, 404);
    assert.equal((await n.review.post("/api/provisional/tb-gamma", { action: "maybe" })).status, 400);
    assert.equal((await n.review.post("/api/provisional/tb-gamma", { action: "approve", en: "  " })).status, 400);

    // Promoting failing (provisional.yml cannot be written): reported, the item stays and
    // the library is left as it was.
    const provisional = join(n.resumes, "library", "provisional.yml");
    const library = readFileSync(join(n.resumes, "library", "bullets", "techstaunch.yml"), "utf8");
    chmodSync(provisional, 0o444);
    const res = await n.review.post("/api/provisional/tb-gamma", { action: "approve" });
    chmodSync(provisional, 0o644);
    assert.equal(res.status, 502);
    assert.match(String(res.data["error"]), /provisional approve failed: EACCES/);
    assert.equal(readFileSync(join(n.resumes, "library", "bullets", "techstaunch.yml"), "utf8"), library);
    assert.deepEqual((await n.review.json<{ items: Item[] }>("/api/provisional")).items.map((i) => i.id), ["tb-gamma"]);

    const history = await n.review.json<{ provisional: { itemId: string; decision: string; edited: boolean; ok: boolean }[] }>("/api/history");
    assert.deepEqual(
      history.provisional.map((d) => [d.itemId, d.decision, d.edited, d.ok]),
      [
        ["tb-gamma", "approve", false, false],
        ["tb-beta", "reject", false, true],
        ["tb-alpha", "approve", true, true],
      ],
    );
  });
});

describe("vault and local only", () => {
  test("the Vault page lists the portal accounts without passwords and shows one site's login on request", async (t) => {
    const root = tempDir(t, "autopilot-vault-");
    const path = join(root, "vault.age");
    const key = await generateX25519Identity();
    // Seeded through the vault itself: making an account needs a portal in the agent's browser.
    const vault = new Vault(path, key, () => new Date(NOW));
    await vault.ensure("turck.wd3.myworkdayjobs.com", "jobs@autopilot.test");
    const userSet = testPassword();
    const newPass = testPassword();
    await vault.set("career55.sapsf.eu", "jobs@autopilot.test", userSet);
    const n = await night(t, { reviewEnv: { AUTOPILOT_VAULT: path, AUTOPILOT_VAULT_KEY: key } });

    const list = await n.review.json<{ sites: { site: string; email: string; confirmed: string | null }[]; fixed: unknown }>("/api/vault/accounts");
    assert.deepEqual(list.sites.map((s) => s.site).sort(), ["career55.sapsf.eu", "turck.wd3.myworkdayjobs.com"]);
    assert.ok(list.sites.every((s) => s.email === "jobs@autopilot.test"));
    assert.equal(list.fixed, null);
    const generated = await vault.password("turck.wd3.myworkdayjobs.com");
    assert.doesNotMatch(JSON.stringify(list), new RegExp(`${generated.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}|${userSet}`), "the list carries no password");

    const login = await n.review.post("/api/vault/login", { site: "career55.sapsf.eu" });
    assert.equal(login.status, 200, JSON.stringify(login.data));
    assert.deepEqual(login.data, { site: "career55.sapsf.eu", email: "jobs@autopilot.test", password: userSet });
    assert.equal((await n.review.post("/api/vault/login", { site: "nowhere.example" })).status, 404);

    // The user corrects a login: the account on the portal uses their own address, and they set a new password there.
    const email = await n.review.post("/api/vault/update", { site: "turck.wd3.myworkdayjobs.com", email: "alex@example.test" });
    assert.deepEqual(email.data, { site: "turck.wd3.myworkdayjobs.com", email: "alex@example.test", passwordChanged: false });
    assert.equal(await vault.password("turck.wd3.myworkdayjobs.com"), generated, "an empty password keeps the stored one");
    const both = await n.review.post("/api/vault/update", { site: "turck.wd3.myworkdayjobs.com", email: "alex@example.test", password: newPass });
    assert.equal(both.data["passwordChanged"], true);
    assert.deepEqual(await vault.entry("turck.wd3.myworkdayjobs.com").then((e) => e?.email), "alex@example.test");
    assert.equal(await vault.password("turck.wd3.myworkdayjobs.com"), newPass);
    assert.equal((await n.review.post("/api/vault/update", { site: "turck.wd3.myworkdayjobs.com", email: "alex@example.test", password: "short" })).status, 400);
    assert.equal((await n.review.post("/api/vault/update", { site: "turck.wd3.myworkdayjobs.com", email: "not-an-email" })).status, 400);
    assert.equal((await n.review.post("/api/vault/update", { site: "nowhere.example", email: "alex@example.test" })).status, 404);

    // A page on another site cannot ask for a password.
    const evil = await fetch(new URL("/api/vault/login", n.review.url), {
      method: "POST",
      headers: { "content-type": "application/json", origin: "https://evil.example" },
      body: JSON.stringify({ site: "career55.sapsf.eu" }),
    });
    assert.equal(evil.status, 403);
    assert.ok(!(await evil.text()).includes(userSet));
  });

  test("without a vault key the Vault page says how to add one", async (t) => {
    const n = await night(t, { reviewEnv: { AUTOPILOT_VAULT: join(tempDir(t, "autopilot-vault-"), "vault.age") } });
    const res = await fetch(new URL("/api/vault/accounts", n.review.url));
    assert.equal(res.status, 503);
    assert.match(await res.text(), /keychain-setup\.sh vault/);
  });

  test("the vault view says how to open it on the Mac and carries no secret; actions from another site are refused", async (t) => {
    const n = await night(t);
    const vault = await n.review.json<{ command: string; note: string }>("/api/vault");
    assert.equal(vault.command, "scripts/autopilot.sh vault");
    assert.doesNotMatch(JSON.stringify(vault), /AGE-SECRET-KEY|password":/i);

    const listed = (await n.review.json<{ items: { id: string }[] }>("/api/queued")).items;
    const id = encodeURIComponent(listed[0]?.id ?? "");
    const evil = await fetch(new URL(`/api/queued/${id}/approve`, n.review.url), {
      method: "POST",
      headers: { "content-type": "application/json", origin: "https://evil.example" },
      body: "{}",
    });
    assert.equal(evil.status, 403);
    const plain = await fetch(new URL("/api/answers", n.review.url), {
      method: "POST",
      headers: { "content-type": "text/plain" },
      body: JSON.stringify({ question: "q", answer: "a" }),
    });
    assert.equal(plain.status, 403);
    assert.equal((await n.review.json<{ items: { decision: string | null }[] }>("/api/queued")).items[0]?.decision, null);
  });
});
