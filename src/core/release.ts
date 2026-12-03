// The stages the pipeline works itself between tailoring and applying: the gate releases a
// tailored job or asks the user, staging puts a released job's uploads in its folder, and a job
// parked for a cause goes on once the cause is fixed. Owns when each happens and what a job
// records of it; the rules are the gate's and the files are the staging module's.

import { routeOf, systemFor } from "./routes.ts";
import type { DatabaseSync } from "node:sqlite";
import { join } from "node:path";

import { findRunbook, GENERIC } from "../applying/runbook.ts";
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
import { casesOf, neverReason, recorded, switched, type Matched } from "./gate-switches.ts";
import { judge, matchOf, type Judged, type Match } from "./match.ts";
import { latestRun, type Change } from "./runs.ts";
import { refill } from "./sourcing.ts";
import { postingOfJob } from "./sourcing-store.ts";
import { advance, askApproval, jobRecord, park, retryAgain, retryJob, skipJob, type State } from "./stages.ts";
import { systemUsed } from "./system.ts";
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

interface Assessed {
  judged: Judged;
  match: Match | null;
  /** The cases of the gate's switches the job falls under. */
  cases: Matched[];
  system: string;
}

/** What the rules and the switches say of a tailored job as things stand now. */
function assess(db: DatabaseSync, runId: string, id: string, ready: Ready): Assessed {
  const application = applicationFor(db, id);
  const { posting, breakdown } = postingOfJob(db, runId, id);
  const system = systemFor(db, ready.runbooksDir, id, posting);
  const route = routeOf(db, id);
  const fit = application?.fit;
  const match = fit && breakdown ? matchOf(breakdown, fit, ready.search) : null;
  const judged: Judged =
    application && fit && match
      ? judge(fit, match, checkReasons({ fit, commands: application.commands, proposals: application.proposals }), ready.search)
      : { action: "ask", reasons: ["nothing was recorded of its tailoring"], askBand: null };
  const letter = application?.frontMatter?.["cover_letter"] !== false;
  const cases = casesOf(
    {
      company: posting.company,
      system,
      covered: route ? route.system !== GENERIC : findRunbook(ready.runbooksDir, posting.source, posting.applyUrl) !== null,
      newSystem: !systemUsed(db, ready.runbooksDir, system),
      askBand: judged.askBand,
      newText: letter ? (application?.proposals ?? []).filter((p) => p.kind.startsWith("letter-")).map((p) => p.id) : [],
    },
    ready.approval,
  );
  return { judged, match, cases, system };
}

const approved = (db: DatabaseSync, id: string): boolean => jobRecord(db, id).progress?.approval === "given";

/**
 * Gates one tailored job. A skip ends it, and a switch on never leaves it to the user. It is asked
 * about here for anything but a new system, which is asked about once its documents are staged.
 */
function gate(c: Change, runId: string, id: string, ready: Ready): void {
  const { judged, match, cases } = assess(c.db, runId, id, ready);
  const application = applicationFor(c.db, id);
  const never = judged.action === "skip" ? null : neverReason(cases);
  const asks = switched(cases, "ask");
  const here = judged.action !== "skip" && (judged.reasons.length > 0 || asks.some((m) => m.case !== "new_system"));
  const reasons =
    judged.action === "skip"
      ? judged.reasons
      : never !== null
        ? [never]
        : here
          ? [...asks.filter((m) => m.case === "ask_band").map((m) => m.why), ...judged.reasons, ...asks.filter((m) => m.case !== "ask_band").map((m) => m.why)]
          : [];
  const released = reasons.length === 0;
  advance(c, id, "gated", { tookIn: { folder: application ? join("applications", application.folder) : null }, produced: { released, reasons, match, cases: judged.action === "skip" ? [] : recorded(cases) } });
  if (judged.action === "skip") {
    if (!approved(c.db, id)) skipJob({ ...c, reason: reasons.join("; ") }, id);
  } else if (never !== null) park({ ...c, reason: never }, id, "needs_you", never);
  else if (!released && !approved(c.db, id)) askApproval(c, id, `approve: ${reasons.join("; ")}`);
}

/**
 * Holds a staged job when the switches, as they are now, say so: never leaves it to the user,
 * ask waits for their yes unless they gave it. Returns whether it was held.
 */
function holdStaged(c: Change, runId: string, id: string, ready: Ready): boolean {
  const { cases } = assess(c.db, runId, id, ready);
  const never = neverReason(cases);
  if (never !== null) {
    park({ ...c, reason: never }, id, "needs_you", never);
    return true;
  }
  if (approved(c.db, id)) return false;
  const asks = [...(ready.approval.always ? ["you asked to approve every application"] : []), ...switched(cases, "ask").map((m) => m.why)];
  if (asks.length > 0) askApproval(c, id, `approve before submitting: ${asks.join("; ")}`);
  return asks.length > 0;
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
    const system = systemFor(db, ready.runbooksDir, id, posting);
    // A page on a board is applied to only where an agent followed the job to.
    const board = routeOf(db, id) ? null : siteOfUrl(posting.applyUrl);
    transaction(db, () => {
      if (!still()) return;
      const c = change("documents staged");
      advance(c, id, "staged", {
        tookIn: { folder: join("applications", application.folder) },
        produced: { system, folder: staging.folder, documents: staging.documents.map((d) => d.name), anlagen: staging.anlagen.name, warnings: staging.warnings ?? [] },
      });
      if (board) return park(c, id, "needs_you", `apply by hand on ${board}: where this job is applied to was never recorded`);
      holdStaged(c, runId, id, ready);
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
      isolated(db, () => gate(pipeline("gate"), runId, job.id, ready), (failure) => failJob(pipeline(failure), job.id, `the gate failed: ${failure}`, ready.context));
    });
  }
  for (const job of jobsOf(db, runId, "gated")) {
    if (signal.aborted) return;
    await stage(db, places, runId, job.id, ready, now);
  }
  // The staging folder is not kept as long as a job may wait, so a staged job's uploads are made again when they are gone.
  for (const job of jobsOf(db, runId, "staged")) {
    if (signal.aborted) return;
    // A switch or the watch list may have changed since the job was staged.
    const held = transaction(db, () => running(db) === runId && jobRecord(db, job.id).progress?.state === "staged" && holdStaged(pipeline("gate"), runId, job.id, ready));
    if (held || readStaging(ready, job.id)) continue;
    await uploads(db, places, runId, job.id, ready).catch((error: unknown) => {
      const failure = errorMessage(error);
      transaction(db, () => {
        if (running(db) === runId && jobRecord(db, job.id).progress?.state === "staged") failJob(pipeline(failure), job.id, `staging again failed: ${failure}`, ready.context);
      });
    });
  }
}
