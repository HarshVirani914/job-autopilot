// Issue #14: the overnight submit gate. Drafted jobs are released for applying only when
// the fit verdict is apply with no must-have missing, truth and ATS checks passed and no
// critical new text was needed; the rest are queued for the user with the reasons and
// written to the tracker through the (fake) Resumes tracker script.
//
// A drafted job always has passing truth and ATS checks: finish_draft refuses drafted
// otherwise (tailoring.test.ts), so no tool can bring a job with a failed check to the gate.

import assert from "node:assert/strict";
import { cpSync, existsSync, mkdtempSync, readFileSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, afterEach, before, describe, test, type TestContext } from "node:test";

import { parse } from "yaml";

import { lockTracker } from "./applying-kit.ts";
import { DiscoveryKit } from "./discovery-kit.ts";
import type { ToolResult } from "./harness.ts";

const FIXTURE = new URL("./fixtures/resumes/", import.meta.url).pathname;
const NODE_MODULES = new URL("../node_modules", import.meta.url).pathname;

const kit = new DiscoveryKit();
before(() => kit.before());
after(() => kit.after());
afterEach(() => kit.afterEach());

interface Gated {
  id: string;
  state: string;
  reasons: string[];
  tracker: string | null;
  error: string | null;
}

interface TrackerRow {
  company: string;
  role: string;
  folder: string;
  source_url: string;
  status: string;
  verdict: string;
  channel: string;
  notes: string;
}

function resumesCopy(t: TestContext): string {
  const dir = mkdtempSync(join(tmpdir(), "autopilot-resumes-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  cpSync(FIXTURE, dir, { recursive: true });
  symlinkSync(NODE_MODULES, join(dir, "node_modules"));
  return dir;
}

/** Starts a run and brings it to phase tailoring with the top `limit` acme jobs selected. */
async function tailoring(t: TestContext, opts: { limit?: number; dryRun?: boolean; env?: Record<string, string> } = {}): Promise<string> {
  const resumes = resumesCopy(t);
  await kit.startServer({ AUTOPILOT_RESUMES: resumes, ...opts.env });
  await kit.ok("start_run", { dry_run: opts.dryRun ?? false });
  await kit.ok("complete_phase", { phase: "warm-up" });
  await kit.discover("acme");
  await kit.ok("complete_phase", { phase: "discovery" });
  await kit.ok("select_jobs", { limit: opts.limit ?? 1 });
  await kit.ok("complete_phase", { phase: "selection" });
  return resumes;
}

interface DraftPlan {
  mustHaves?: string[];
  judgements?: { must: string; status: string }[];
  verdict?: "apply" | "fix-first" | "skip";
  fixFirst?: string;
  proposals?: { item: Record<string, unknown>; critical?: boolean }[];
}

/** Hands out the next job and drafts it as planned; returns its id and folder. */
async function draft(agent: string, plan: DraftPlan = {}): Promise<{ id: string; folder: string; title: string }> {
  const handed = (await kit.ok("next_job", { agent }))["job"] as { id: string; folder: string; title: string } | null;
  assert.ok(handed, "a job was handed out");
  const job = handed;
  for (const p of plan.proposals ?? []) {
    await kit.ok("propose_provisional", {
      agent,
      job_id: job.id,
      item: { kind: "bullet", story: "techstaunch", sources: ["stories/techstaunch.yml#what_i_did"], ...p.item },
      critical: p.critical ?? false,
    });
  }
  await kit.ok("record_job_posting", {
    agent,
    job_id: job.id,
    front_matter: {
      city: "Nuremberg",
      work_mode: "hybrid",
      role_type: "werkstudent",
      hours_per_week: 20,
      start: "asap",
      duration_months: null,
      german_required: "B2",
      english_required: "C1",
      posting_language: "en",
      must_haves: plan.mustHaves ?? ["Python experience", "Works well in a team"],
      nice_to_haves: [],
      responsibilities: ["Build ML pipelines"],
      screener: { who: "Tech lead", worries: ["Python on day one?"] },
      contact: null,
    },
  });
  await cvOk(agent, job.id, "fit");
  await kit.ok("record_fit", {
    agent,
    job_id: job.id,
    judgements: plan.judgements ?? [{ must: "Works well in a team", status: "have", evidence: "stories/techstaunch.yml#what_i_did" }],
    verdict: plan.verdict ?? "apply",
    reason: "Python and team work covered.",
    ...(plan.fixFirst ? { fix_first: plan.fixFirst } : {}),
  });
  for (const command of ["select", "check-truth", "build", "ats-check"]) await cvOk(agent, job.id, command);
  await kit.ok("finish_draft", { agent, job_id: job.id, outcome: "drafted" });
  return job;
}

async function cvOk(agent: string, jobId: string, command: string): Promise<void> {
  const res = await kit.h.call("run_cv", { agent, job_id: jobId, command });
  assert.equal(res.isError, false, res.text);
  assert.equal(res.data["ok"], true, `${command}: ${String(res.data["stderr"])}`);
}

async function gate(): Promise<Gated[]> {
  return (await kit.ok("gate_jobs"))["jobs"] as Gated[];
}

async function gateOne(): Promise<Gated> {
  const jobs = await gate();
  assert.equal(jobs.length, 1, JSON.stringify(jobs));
  return jobs[0]!;
}

async function jobState(id: string): Promise<{ state: string; reason: string | null }> {
  const job = (await kit.jobs()).get(id);
  assert.ok(job, `job ${id} is in the run`);
  return { state: job.state, reason: job.reason };
}

function tracker(resumes: string): TrackerRow[] {
  const file = join(resumes, "applications", "tracker.yml");
  return existsSync(file) ? (parse(readFileSync(file, "utf8")) as TrackerRow[]) : [];
}

function refused(res: ToolResult, pattern: RegExp): void {
  assert.equal(res.isError, true, `expected a refusal, got ${res.text}`);
  assert.match(res.text, pattern);
}

describe("gate_jobs", () => {
  test("releases a job with an apply verdict, no missing must-have, passing checks and no critical text", async (t) => {
    const resumes = await tailoring(t);
    const job = await draft("agent-1", {
      // A non-critical provisional item does not hold the job.
      proposals: [{ item: { id: "p-known", en: "Shipped Python services for 3 teams." } }],
    });

    assert.deepEqual(await gateOne(), { id: job.id, state: "released", reasons: [], tracker: null, error: null });
    assert.deepEqual(await jobState(job.id), { state: "released", reason: null });
    assert.deepEqual(tracker(resumes), [], "a released job is not written to the tracker");
  });

  test("queues a fix-first or skip verdict with the agent's reason", async (t) => {
    await tailoring(t, { limit: 2 });
    const fixFirst = await draft("agent-1", { verdict: "fix-first", fixFirst: "Add the ROS project to the CV" });
    const skip = await draft("agent-2", { verdict: "skip" });

    const gated = new Map((await gate()).map((g) => [g.id, g]));
    assert.deepEqual(gated.get(fixFirst.id)?.reasons, [
      "fit verdict fix-first: Python and team work covered. (fix first: Add the ROS project to the CV)",
    ]);
    assert.deepEqual(gated.get(skip.id)?.reasons, ["fit verdict skip: Python and team work covered."]);
    for (const job of [fixFirst, skip]) assert.equal((await jobState(job.id)).state, "queued");
  });

  test("queues an apply verdict that leaves a must-have missing", async (t) => {
    await tailoring(t);
    const job = await draft("agent-1", { mustHaves: ["Python experience", "Works well in a team", "Kubernetes in production"] });

    const gated = await gateOne();
    assert.equal(gated.state, "queued");
    assert.deepEqual(gated.reasons, ["missing must-haves: Kubernetes in production"]);
    assert.deepEqual(await jobState(job.id), { state: "queued", reason: "missing must-haves: Kubernetes in production" });
  });

  test("a partially covered must-have does not hold the job", async (t) => {
    await tailoring(t);
    await draft("agent-1", {
      mustHaves: ["Python experience", "Works well in a team", "ROS 2 (plus)"],
    });
    assert.equal((await gateOne()).state, "released");
  });

  test("queues a job that needed critical new text, naming the item and why", async (t) => {
    await tailoring(t);
    const job = await draft("agent-1", {
      proposals: [
        { item: { id: "p-german", de: "Baute Python-Dienste." } },
        { item: { id: "p-held", en: "Built Python services." }, critical: true },
        { item: { id: "p-fine", en: "Shipped Python services for 3 teams." } },
      ],
    });

    const gated = await gateOne();
    assert.equal(gated.state, "queued");
    assert.deepEqual(gated.reasons, ["critical new text: p-german (German text); p-held (held by the agent)"]);
    assert.equal((await jobState(job.id)).reason, gated.reasons[0]);
  });

  test("lists every reason a job fails the rule", async (t) => {
    await tailoring(t);
    await draft("agent-1", {
      mustHaves: ["Python experience", "Works well in a team", "Kubernetes in production"],
      verdict: "fix-first",
      fixFirst: "Kubernetes",
      proposals: [{ item: { id: "p-number", en: "Cut Python build time by 25%." } }],
    });
    assert.deepEqual((await gateOne()).reasons, [
      "fit verdict fix-first: Python and team work covered. (fix first: Kubernetes)",
      "missing must-haves: Kubernetes in production",
      "critical new text: p-number (new number: 25)",
    ]);
  });

  test("writes a queued job to the tracker as Queued with channel autopilot", async (t) => {
    const resumes = await tailoring(t, { limit: 2 });
    const queued = await draft("agent-1", { verdict: "skip" });
    await draft("agent-2");

    const gated = await gate();
    assert.deepEqual(
      gated.map((g) => [g.state, g.tracker]).sort(),
      [["queued", "written"], ["released", null]],
    );
    const fm = (await kit.ok("get_draft", { job_id: queued.id }))["draft"] as { frontMatter: Record<string, string> };
    const today = new Date().toISOString().slice(0, 10);
    assert.deepEqual(tracker(resumes), [
      {
        company: fm.frontMatter["company"],
        role: fm.frontMatter["role"],
        folder: queued.folder,
        source_url: fm.frontMatter["url"],
        status: "Queued",
        verdict: "skip",
        date_added: today,
        date_status_changed: today,
        archived: false,
        channel: "autopilot",
        notes: "Queued by autopilot: fit verdict skip: Python and team work covered.",
      },
    ]);
  });

  test("a dry run queues without touching the tracker", async (t) => {
    const resumes = await tailoring(t, { dryRun: true });
    const job = await draft("agent-1", { verdict: "skip" });

    const gated = await gateOne();
    assert.deepEqual([gated.state, gated.tracker], ["queued", "dry-run"]);
    assert.equal((await jobState(job.id)).state, "queued");
    assert.deepEqual(tracker(resumes), []);
  });

  test("when the tracker write fails the job stays drafted, and the next call queues it", async (t) => {
    const resumes = await tailoring(t);
    const job = await draft("agent-1", { verdict: "skip" });
    const unlock = lockTracker(resumes);

    const failed = await gateOne();
    assert.equal(failed.state, "drafted");
    assert.equal(failed.tracker, null);
    assert.match(failed.error ?? "", /tracker add: EACCES/);
    assert.equal((await jobState(job.id)).state, "drafted");
    assert.deepEqual(tracker(resumes), []);

    unlock();
    assert.deepEqual([(await gateOne()).state, tracker(resumes).length], ["queued", 1]);
  });

  test("gates each job once, also in phase applying, and only while the run runs", async (t) => {
    await tailoring(t, { limit: 2 });
    const first = await draft("agent-1");
    assert.deepEqual((await gate()).map((g) => g.id), [first.id]);
    assert.deepEqual(await gate(), [], "a gated job is not gated again");

    const second = await draft("agent-2", { verdict: "skip" });
    await kit.ok("complete_phase", { phase: "tailoring" });
    assert.deepEqual((await gate()).map((g) => [g.id, g.state]), [[second.id, "queued"]]);
    assert.equal((await jobState(first.id)).state, "released");

    await kit.ok("stop_run");
    refused(await kit.h.call("gate_jobs"), /stopped; resume it first/);
  });

  test("refuses before tailoring", async (t) => {
    await kit.startServer({ AUTOPILOT_RESUMES: resumesCopy(t) });
    await kit.ok("start_run");
    refused(await kit.h.call("gate_jobs"), /works in phase tailoring or applying/);
  });
});
