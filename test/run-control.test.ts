// Run control through the pipeline server's tools: one run at a time, start and stop,
// phase moves, and the job listing. Jobs the tools cannot create yet are seeded through the store.

import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, test } from "node:test";

import { JOB_STATES, PHASES, type JobState } from "../src/pipeline/states.ts";
import { RunStore } from "../src/pipeline/store.ts";
import { PipelineHarness } from "./harness.ts";

interface RunView {
  id: string;
  dryRun: boolean;
  phase: string;
  status: string;
  stopReason: string | null;
}

interface StatusView {
  run: RunView | null;
  jobCounts: Record<string, number>;
  jobs: { id: string; state: string }[];
}

let h: PipelineHarness;

beforeEach(async () => {
  h = new PipelineHarness();
  await h.start();
});

afterEach(async () => {
  await h.dispose();
});

async function status(): Promise<StatusView> {
  const res = await h.call("get_status");
  assert.equal(res.isError, false, res.text);
  return res.data as unknown as StatusView;
}

async function runOf(name: string, args: Record<string, unknown> = {}): Promise<RunView> {
  const res = await h.call(name, args);
  assert.equal(res.isError, false, res.text);
  return (res.data as { run: RunView }).run;
}

describe("run control tools", () => {
  test("exposes run control, discovery, registry, selection, tailoring, gate, answer, applying and account and reply tools", async () => {
    assert.deepEqual(await h.listTools(), [
      "account_outcome",
      "add_cover_letter",
      "build_application",
      "check_board_listings",
      "classify_landing",
      "classify_replies",
      "complete_phase",
      "drop_job",
      "fill_password",
      "finish_draft",
      "flag_job",
      "gate_jobs",
      "get_account",
      "get_application",
      "get_board_searches",
      "get_discovery",
      "get_draft",
      "get_form_values",
      "get_model_status",
      "get_personal_field",
      "get_registry",
      "get_replies",
      "get_run_summary",
      "get_run_timings",
      "get_runbook",
      "get_settings",
      "get_site_limits",
      "get_status",
      "get_verification",
      "hand_over",
      "import_registry",
      "lookup_answer",
      "next_application",
      "next_job",
      "next_route",
      "propose_provisional",
      "ready_to_submit",
      "record_board_postings",
      "record_fit",
      "record_form_value",
      "record_job_posting",
      "record_route",
      "record_step",
      "record_submission",
      "report_site_warning",
      "resolve_questions",
      "resume_run",
      "run_cv",
      "run_discovery",
      "run_retention",
      "select_jobs",
      "stage_documents",
      "start_discovery",
      "start_round",
      "start_run",
      "stop_run",
      "use_reserve_address",
      "use_site",
      "validate_registry",
      "wait",
    ]);
  });

  test("status before any run reports no run and no jobs", async () => {
    const s = await status();
    assert.equal(s.run, null);
    assert.deepEqual(s.jobs, []);
    assert.equal(Object.values(s.jobCounts).reduce((a, b) => a + b, 0), 0);
  });

  test("start_run begins a live run in warm-up by default", async () => {
    const run = await runOf("start_run");
    assert.equal(run.phase, "warm-up");
    assert.equal(run.status, "running");
    assert.equal(run.dryRun, false);
    assert.deepEqual((await status()).run, run);
  });

  test("start_run with dry_run marks the run as a dry run", async () => {
    const run = await runOf("start_run", { dry_run: true });
    assert.equal(run.dryRun, true);
    assert.equal((await status()).run?.dryRun, true);
  });

  test("a second start is refused while a run is open", async () => {
    await runOf("start_run");
    const again = await h.call("start_run");
    assert.equal(again.isError, true);
    assert.match(again.text, /resume or finish it/);
  });

  test("complete_phase walks every phase in order and finishes after reporting", async () => {
    await runOf("start_run");
    for (const [i, phase] of PHASES.entries()) {
      const run = await runOf("complete_phase", { phase });
      const next = PHASES[i + 1];
      if (next) {
        assert.equal(run.phase, next);
        assert.equal(run.status, "running");
      } else {
        assert.equal(run.phase, "reporting");
        assert.equal(run.status, "finished");
      }
    }
    // A finished run frees the slot for the next night.
    assert.equal((await runOf("start_run")).phase, "warm-up");
  });

  test("complete_phase refuses a phase that is not the current one", async () => {
    await runOf("start_run");
    const res = await h.call("complete_phase", { phase: "discovery" });
    assert.equal(res.isError, true);
    assert.equal((await status()).run?.phase, "warm-up");
  });
});

describe("stop and resume", () => {
  test("stop halts the run, keeps its phase and blocks progress", async () => {
    await runOf("start_run");
    await runOf("complete_phase", { phase: "warm-up" });
    const stopped = await runOf("stop_run", { reason: "The user pressed stop" });
    assert.equal(stopped.status, "stopped");
    assert.equal(stopped.phase, "discovery");
    assert.equal(stopped.stopReason, "The user pressed stop");

    const s = await status();
    assert.equal(s.run?.status, "stopped");

    const blocked = await h.call("complete_phase", { phase: "discovery" });
    assert.equal(blocked.isError, true);
    assert.match(blocked.text, /resume it first/);
    assert.equal((await status()).run?.phase, "discovery");
  });

  test("resume continues from the saved phase", async () => {
    await runOf("start_run", { dry_run: true });
    await runOf("complete_phase", { phase: "warm-up" });
    await runOf("complete_phase", { phase: "discovery" });
    await runOf("stop_run");

    const resumed = await runOf("resume_run");
    assert.equal(resumed.status, "running");
    assert.equal(resumed.phase, "selection");
    assert.equal(resumed.dryRun, true);
    assert.equal(resumed.stopReason, null);
    assert.equal((await runOf("complete_phase", { phase: "selection" })).phase, "tailoring");
  });

  test("stop and resume without an open run are refused", async () => {
    assert.equal((await h.call("stop_run")).isError, true);
    assert.equal((await h.call("resume_run")).isError, true);
  });

  test("stop and resume are idempotent", async () => {
    await runOf("start_run");
    assert.equal((await runOf("resume_run")).status, "running");
    await runOf("stop_run");
    assert.equal((await runOf("stop_run")).status, "stopped");
  });
});

describe("persistence across restarts", () => {
  test("a stopped run survives a restart and resumes from its phase", async () => {
    const started = await runOf("start_run", { dry_run: true });
    await runOf("complete_phase", { phase: "warm-up" });
    await runOf("complete_phase", { phase: "discovery" });
    await runOf("stop_run", { reason: "outage" });

    await h.restart();

    const s = await status();
    assert.equal(s.run?.id, started.id);
    assert.equal(s.run?.status, "stopped");
    assert.equal(s.run?.phase, "selection");
    assert.equal(s.run?.dryRun, true);
    assert.equal(s.run?.stopReason, "outage");

    const resumed = await runOf("resume_run");
    assert.equal(resumed.phase, "selection");
    assert.equal(resumed.status, "running");
  });

  test("a running run survives a crash with its phase intact", async () => {
    const started = await runOf("start_run");
    await runOf("complete_phase", { phase: "warm-up" });

    await h.crash();
    await h.start();

    const s = await status();
    assert.equal(s.run?.id, started.id);
    assert.equal(s.run?.status, "running");
    assert.equal(s.run?.phase, "discovery");
    assert.equal((await runOf("complete_phase", { phase: "discovery" })).phase, "selection");
  });

  test("every per-job state is persisted and reported after a restart", async () => {
    await runOf("start_run");
    await h.stop();

    // Fixture setup: no tool creates jobs yet (discovery lands in a later ticket),
    // so jobs are seeded through the store while the server is down.
    const paths: Record<JobState, JobState[]> = {
      discovered: [],
      filtered: ["filtered"],
      selected: ["selected"],
      drafting: ["selected", "drafting"],
      drafted: ["selected", "drafting", "drafted"],
      released: ["selected", "drafting", "drafted", "released"],
      queued: ["selected", "drafting", "drafted", "queued"],
      applying: ["selected", "drafting", "drafted", "released", "applying"],
      "needs-you": ["selected", "drafting", "drafted", "released", "applying", "needs-you"],
      submitted: ["selected", "drafting", "drafted", "released", "applying", "submitted"],
      failed: ["selected", "drafting", "failed"],
      skipped: ["skipped"],
    };
    const store = new RunStore(h.dbPath);
    for (const state of JOB_STATES) {
      store.jobs.addJob(`job-${state}`);
      for (const step of paths[state]) store.jobs.moveJob(`job-${state}`, step);
    }
    store.close();

    await h.start();
    const s = await status();
    // A bare read lists every job but the discovered and filtered ones, which it only counts.
    assert.deepEqual(
      s.jobs.map((j) => [j.id, j.state]),
      JOB_STATES.filter((state) => state !== "discovered" && state !== "filtered").map((state) => [`job-${state}`, state]),
    );
    for (const state of JOB_STATES) assert.equal(s.jobCounts[state], 1, state);
    const all = (await h.call("get_status", { states: [...JOB_STATES] })).data as unknown as StatusView;
    assert.deepEqual(
      all.jobs.map((j) => [j.id, j.state]),
      JOB_STATES.map((state) => [`job-${state}`, state]),
    );
  });

  test("get_status gives short job lines; detail adds the whole record", async () => {
    await runOf("start_run");
    const s = (await h.call("get_status", { states: [...JOB_STATES] })).data as unknown as { jobs: Record<string, unknown>[] };
    for (const job of s.jobs) assert.deepEqual(Object.keys(job).sort(), ["company", "id", "reason", "score", "state", "title"]);
    const d = (await h.call("get_status", { states: [...JOB_STATES], detail: true })).data as unknown as { jobs: Record<string, unknown>[] };
    for (const job of d.jobs) assert.ok("scoreBreakdown" in job && "sources" in job && "updatedAt" in job);
  });
});
