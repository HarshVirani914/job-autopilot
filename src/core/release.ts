// The stages the pipeline works itself between tailoring and applying: the gate releases a
// tailored job or asks the user, staging puts a released job's uploads in its folder, and a job
// parked for a cause goes on once the cause is fixed. Owns when each happens and what a job
// records of it; the rules are the gate's and the files are the staging module's.

import type { DatabaseSync } from "node:sqlite";
import { join } from "node:path";

import { siteOfUrl } from "../boards/sites.ts";
import { loadSearch, type SearchConfig } from "../discovery/search.ts";
import { readStaging, stageFiles } from "../documents/stage-files.ts";
import { checkReasons } from "../gate/rules.ts";
import { loadPipelineConfig, type PipelineConfig } from "../pacing/config.ts";
import { Settings } from "../settings/store.ts";
import { errorMessage } from "../util/error.ts";
import { checkContext, fixed, MODEL_WAIT } from "./causes.ts";
import type { Places } from "./command.ts";
import { isolated, transaction } from "./db.ts";
import { checkStale } from "./open-check.ts";
import type { CheckContext } from "./preflight/check.ts";
import { dueRetries, failJob } from "./failure.ts";
import { judge, matchOf } from "./match.ts";
import { latestRun, type Change } from "./runs.ts";
import { refill } from "./sourcing.ts";
import { postingOfJob } from "./sourcing-store.ts";
import { advance, askApproval, jobRecord, park, retryAgain, retryJob, skipJob, type State } from "./stages.ts";
import { systemOf, systemUsed } from "./system.ts";
import { applicationFor } from "./work/tailor.ts";

interface Ready {
  context: CheckContext;
  approval: PipelineConfig["approval"];
  runbooksDir: string;
  stagingDir: string;
  search: SearchConfig;
}

function prepare(places: Places, now: Date): Ready {
  const settings = Settings.open(places.dataDir);
  try {
    const context = checkContext(places, now);
    const { env } = context;
    return {
      context,
      approval: loadPipelineConfig(settings).approval,
      runbooksDir: env["AUTOPILOT_RUNBOOKS"] || "runbooks",
      stagingDir: env["AUTOPILOT_STAGING"] || "runs/staging",
      search: loadSearch(settings),
    };
  } finally {
    settings.close();
  }
}

/** The jobs of a run's batch that are in this state, or left it for a side state from this stage. */
function jobsOf(db: DatabaseSync, runId: string, state: State, stoppedAt: string | null = null): { id: string; why: string }[] {
  const rows = db
    .prepare(
      `SELECT j.number, j.why FROM core_jobs j JOIN core_postings p ON p.job = j.number AND p.outcome = 'selected'
       WHERE p.run = ? AND j.state = ? AND (? IS NULL OR j.stopped_at = ?) ORDER BY p.score DESC, j.number`,
    )
    .all(Number(runId.slice(4)), state, stoppedAt, stoppedAt) as { number: number; why: string | null }[];
  return rows.map((r) => ({ id: `job-${r.number}`, why: r.why ?? "" }));
}

const running = (db: DatabaseSync): string | null => {
  const run = latestRun(db);
  return run?.status === "running" ? run.id : null;
};

/** Gates one tailored job: a released one stays gated for staging, the others wait for the user's yes or are skipped. */
function gate(c: Change, runId: string, id: string, search: SearchConfig): void {
  const application = applicationFor(c.db, id);
  const { breakdown } = postingOfJob(c.db, runId, id);
  const fit = application?.fit;
  const match = fit && breakdown ? matchOf(breakdown, fit, search) : null;
  const judged =
    application && fit && match
      ? judge(fit, match, checkReasons({ fit, commands: application.commands, proposals: application.proposals }), search)
      : { action: "ask" as const, reasons: ["nothing was recorded of its tailoring"] };
  const given = jobRecord(c.db, id).progress?.approval === "given";
  advance(c, id, "gated", { tookIn: { folder: application ? join("applications", application.folder) : null }, produced: { released: judged.action === "release", reasons: judged.reasons, match } });
  if (given || judged.action === "release") return;
  if (judged.action === "skip") return skipJob({ ...c, reason: judged.reasons.join("; ") }, id);
  askApproval(c, id, `approve: ${judged.reasons.join("; ")}`);
}

/** Whether the user is to be asked before this job is submitted, and why. */
function approvalNeeded(c: Change, id: string, system: string, ready: Ready): string | null {
  if (jobRecord(c.db, id).progress?.approval === "given") return null;
  if (ready.approval.always) return "approve before submitting: you asked to approve every application";
  if (ready.approval.newSystem && !systemUsed(c.db, ready.runbooksDir, system)) return `approve before submitting: first application through ${system}`;
  return null;
}

/** Stages a job's uploads from what its tailoring recorded; returns where they are and what they are. */
async function uploads(db: DatabaseSync, places: Places, runId: string, id: string, ready: Ready) {
  const application = applicationFor(db, id);
  if (!application?.frontMatter) throw new Error(`nothing was recorded of the tailoring of ${id}`);
  const { posting } = postingOfJob(db, runId, id);
  const fm = application.frontMatter;
  const staging = await stageFiles(
    { configPath: ready.context.paths.documentsConfigPath, documentsDir: ready.context.paths.documentsDir, stagingDir: ready.stagingDir, dataDir: places.dataDir },
    { jobId: id, app: application.folder, language: fm["cv_lang"] === "de" ? "de" : "en", roleType: String(fm["role_type"] ?? "unknown"), coverLetter: fm["cover_letter"] !== false },
  );
  return { application, posting, staging };
}

async function stage(db: DatabaseSync, places: Places, runId: string, id: string, ready: Ready, now: () => Date): Promise<void> {
  const change = (reason: string): Change => ({ db, who: "pipeline", reason, at: now().toISOString() });
  const still = (): boolean => running(db) === runId && jobRecord(db, id).progress?.state === "gated";
  try {
    const { application, posting, staging } = await uploads(db, places, runId, id, ready);
    const system = systemOf(ready.runbooksDir, posting.source, posting.applyUrl);
    const board = siteOfUrl(posting.applyUrl);
    transaction(db, () => {
      if (!still()) return;
      const c = change("documents staged");
      advance(c, id, "staged", {
        tookIn: { folder: join("applications", application.folder) },
        produced: { system, folder: staging.folder, documents: staging.documents.map((d) => d.name), anlagen: staging.anlagen.name, warnings: staging.warnings ?? [] },
      });
      // Applying on a board needs its caps, pacing and landing rules, which the core does not have yet.
      if (board) return park(c, id, "needs_you", `apply by hand on ${board}: the new core does not apply on job boards yet`);
      const ask = approvalNeeded(c, id, system, ready);
      if (ask) askApproval(c, id, ask);
    });
  } catch (error) {
    const failure = errorMessage(error);
    transaction(db, () => {
      if (still()) failJob(change(failure), id, `staging failed: ${failure}`, ready.context);
    });
  }
}

/** Sends the parked jobs on whose next try is due, or whose cause is fixed. */
function requeue(db: DatabaseSync, runId: string, ready: Ready, now: () => Date): void {
  const pipeline = (reason: string): Change => ({ db, who: "pipeline", reason, at: now().toISOString() });
  const retrying = (id: string): boolean => running(db) === runId && jobRecord(db, id).progress?.state === "retrying";
  for (const job of dueRetries(db, runId, now().toISOString())) {
    transaction(db, () => {
      if (retrying(job.id)) retryAgain(pipeline(`trying again after: ${job.why}`), job.id);
    });
  }
  const paused = latestRun(db)?.paused != null;
  for (const job of jobsOf(db, runId, "retrying")) {
    if (job.why === MODEL_WAIT ? paused : !fixed(ready.context, job.why)) continue;
    transaction(db, () => {
      if (retrying(job.id)) retryJob(pipeline(`${job.why.replace("waiting for: ", "")} is there now`), job.id);
    });
  }
}

/** Moves every job of the running run on as far as the pipeline can by itself; does nothing without one. */
export async function releaseJobs(db: DatabaseSync, places: Places, now: () => Date, signal: AbortSignal): Promise<void> {
  const runId = running(db);
  if (!runId) return;
  const ready = prepare(places, now());
  const pipeline = (reason: string): Change => ({ db, who: "pipeline", reason, at: now().toISOString() });
  await checkStale(db, { ...ready.context, runbooksDir: ready.runbooksDir }, runId, now, signal);
  transaction(db, () => {
    if (running(db) === runId) refill(db, runId, ready.search.batchSize, now);
  });
  requeue(db, runId, ready, now);
  for (const job of jobsOf(db, runId, "tailored")) {
    transaction(db, () => {
      if (running(db) !== runId || jobRecord(db, job.id).progress?.state !== "tailored") return;
      isolated(db, () => gate(pipeline("gate"), runId, job.id, ready.search), (failure) => failJob(pipeline(failure), job.id, `the gate failed: ${failure}`, ready.context));
    });
  }
  for (const job of jobsOf(db, runId, "gated")) {
    if (signal.aborted) return;
    await stage(db, places, runId, job.id, ready, now);
  }
  // The staging folder is not kept as long as a job may wait, so a staged job's uploads are made again when they are gone.
  for (const job of jobsOf(db, runId, "staged")) {
    if (signal.aborted) return;
    if (readStaging(ready, job.id)) continue;
    await uploads(db, places, runId, job.id, ready).catch((error: unknown) => {
      const failure = errorMessage(error);
      transaction(db, () => {
        if (running(db) === runId && jobRecord(db, job.id).progress?.state === "staged") failJob(pipeline(failure), job.id, `staging again failed: ${failure}`, ready.context);
      });
    });
  }
}
