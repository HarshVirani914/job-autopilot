// Carry-over: the jobs earlier runs left unfinished join a new run's batch before it sources, so
// that they go on where they stopped and sourcing fills only the free slots. Owns that step.

import { appendEvent } from "./events.ts";
import type { Change } from "./runs.ts";
import { syncTask } from "./tasks.ts";

/** Puts every job that is neither applied, closed nor skipped into the batch of `runId`. */
export function carryOver(c: Change, runId: string): void {
  const run = Number(runId.slice(4));
  const rows = c.db
    .prepare(
      `SELECT p.job, p.run, p.id FROM core_postings p JOIN core_jobs j ON j.number = p.job
       WHERE p.outcome = 'selected' AND j.state NOT IN ('applied', 'closed', 'skipped')
       AND p.run = (SELECT MAX(run) FROM core_postings q WHERE q.job = p.job AND q.outcome = 'selected')
       ORDER BY p.job`,
    )
    .all() as { job: number; run: number; id: string }[];
  for (const r of rows) {
    c.db
      .prepare(
        `INSERT INTO core_postings (run, id, merge_key, outcome, reason, score, job, posting, breakdown)
         SELECT ?, id, merge_key, 'selected', ?, score, job, posting, breakdown FROM core_postings WHERE run = ? AND id = ?`,
      )
      .run(run, `carried over from run-${r.run}`, r.run, r.id);
    appendEvent(c.db, { subject: { kind: "job", id: `job-${r.job}` }, kind: "job_carried", who: c.who, reason: c.reason, change: { from: `run-${r.run}`, to: runId }, at: c.at });
    syncTask(c, `job-${r.job}`);
  }
}
