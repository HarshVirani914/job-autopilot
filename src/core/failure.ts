// What a failed stage does to its job: it waits and is tried again a few times, each wait
// longer than the last, then stays parked with its cause. A failure with a cause outside the
// job waits for that cause instead, and one while the model is away counts against nothing.
// Owns the policy and finding what is due; the job's move is the stages module's.

import type { DatabaseSync } from "node:sqlite";

import { causeOf, MODEL_WAIT } from "./causes.ts";
import type { CheckContext } from "./preflight/check.ts";
import { latestRun, type Change } from "./runs.ts";
import { parkFailed, park } from "./stages.ts";

/** How long after each failure of a stage it is tried again; one more failure and it is left parked. */
export const RETRY_AFTER_MS = [60_000, 5 * 60_000, 15 * 60_000] as const;

/** Parks a job whose stage failed, with the cause, and says when it is tried again. */
export function failJob(c: Change, jobId: string, failure: string, context: CheckContext): void {
  if (latestRun(c.db)?.paused) return park({ ...c, reason: MODEL_WAIT }, jobId, "retrying", MODEL_WAIT);
  const cause = causeOf(context, failure);
  if (cause !== failure) return park({ ...c, reason: cause }, jobId, "retrying", cause);
  const delay = (failures: number): number | undefined => RETRY_AFTER_MS[failures - 1];
  parkFailed(
    c,
    jobId,
    (failures) => (delay(failures) === undefined ? `${failure} (failed ${failures} times)` : failure),
    (failures) => {
      const wait = delay(failures);
      return wait === undefined ? null : new Date(Date.parse(c.at) + wait).toISOString();
    },
  );
}

/** The retrying jobs of a run whose next try is due. */
export function dueRetries(db: DatabaseSync, runId: string, at: string): { id: string; why: string }[] {
  const rows = db
    .prepare(
      `SELECT j.number, j.why FROM core_jobs j JOIN core_postings p ON p.job = j.number AND p.outcome = 'selected'
       WHERE p.run = ? AND j.state = 'retrying' AND j.retry_at <= ? ORDER BY j.retry_at, j.number`,
    )
    .all(Number(runId.slice(4)), at) as { number: number; why: string }[];
  return rows.map((r) => ({ id: `job-${r.number}`, why: r.why }));
}
