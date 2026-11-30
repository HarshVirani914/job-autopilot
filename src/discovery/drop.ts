// An agent's own removal of a job from the run, with a reason that is checked and kept.
// It owns which jobs may be dropped and how many; it does not decide whether a job is worth
// applying to (scoring and selection do) and never touches a job that has a draft.

import { Tracker } from "../tracker/store.ts";
import { StateError, type RunStore } from "../pipeline/store.ts";

export const DROP_KINDS = ["already-applied", "posting-closed", "no-way-to-apply", "duplicate"] as const;
export type DropKind = (typeof DROP_KINDS)[number];

/** Jobs an agent may drop from one run; past it the user decides, so a confused agent cannot empty the run. */
export const MAX_DROPS_PER_RUN = 8;

const MIN_REASON = 30;
const PREFIX = "dropped by agent";

export interface DropRequest {
  jobId: string;
  kind: DropKind;
  /** Why, in a sentence: what was seen and where. */
  detail: string;
  /** For already-applied: where the application is on record (a tracker row, a confirmation mail, the user's word). */
  evidence?: string | undefined;
  /** For duplicate: the id of the job that stays. */
  keptJobId?: string | undefined;
}

export interface DropResult {
  jobId: string;
  state: "skipped";
  reason: string;
  /** Dropped by this agent so far in the run, out of MAX_DROPS_PER_RUN. */
  dropped: number;
  /** For already-applied: null when the tracker row was written, else what went wrong. */
  tracker: string | null;
}

/**
 * Moves a discovered or selected job of the open run to skipped with a reason of its own
 * (reason, kind, and for already-applied the evidence). Fails for any other state, a thin
 * reason, a duplicate with no job that stays, or when the run's drop limit is used up.
 * An already-applied job also gets an Applied row in the tracker, so no later run picks it up.
 */
export function dropJob(store: RunStore, dataDir: string, req: DropRequest): DropResult {
  const run = store.lookup.open();
  const detail = req.detail.trim();
  if (detail.length < MIN_REASON) throw new StateError(`Give the reason in at least ${MIN_REASON} characters: what you saw and where.`);
  const evidence = req.evidence?.trim() ?? "";
  if (req.kind === "already-applied" && evidence.length < 10) {
    throw new StateError("already-applied needs evidence: where the application is on record (a tracker row, a confirmation mail, or the user's word).");
  }
  const jobs = store.jobs.inRun(run.id);
  const job = jobs.find((j) => j.id === req.jobId);
  if (!job) throw new StateError(`Job ${req.jobId} is not part of run ${run.id}.`);
  if (job.state !== "discovered" && job.state !== "selected") {
    throw new StateError(`Job ${job.id} is ${job.state}: only a discovered or selected job can be dropped. Flag a job in work with flag_job.`);
  }
  if (req.kind === "duplicate") {
    const kept = jobs.find((j) => j.id === req.keptJobId);
    if (!kept || kept.id === job.id) throw new StateError("duplicate needs kept_job_id: the id of another job of this run that stays.");
    if (kept.state === "skipped" || kept.state === "filtered") throw new StateError(`Job ${kept.id} is ${kept.state}, so it cannot be the one that stays.`);
  }
  const dropped = jobs.filter((j) => j.reason?.startsWith(PREFIX)).length;
  if (dropped >= MAX_DROPS_PER_RUN) {
    throw new StateError(`This run already has ${dropped} jobs dropped by agents (the limit is ${MAX_DROPS_PER_RUN}). Leave the rest and tell the user.`);
  }
  const extra = req.kind === "already-applied" ? `; evidence: ${evidence}` : req.kind === "duplicate" ? `; kept: ${req.keptJobId}` : "";
  const reason = `${PREFIX} (${req.kind}): ${detail}${extra}`;
  store.jobs.moveJob(job.id, "skipped", reason);

  let tracker: string | null = null;
  if (req.kind === "already-applied") {
    const posting = store.postings.posting(job.id);
    try {
      Tracker.use(dataDir, (t) =>
        t.upsert({
          company: job.company ?? posting?.company ?? "unknown",
          role: job.title ?? posting?.title ?? "unknown",
          status: "Applied",
          channel: "manual",
          notes: `Recorded by an agent: ${detail}; evidence: ${evidence}`,
          ...(posting?.applyUrl ? { source_url: posting.applyUrl } : {}),
        }),
      );
    } catch (error) {
      tracker = `tracker add: ${(error as Error).message}`;
    }
  }
  return { jobId: job.id, state: "skipped", reason, dropped: dropped + 1, tracker };
}
