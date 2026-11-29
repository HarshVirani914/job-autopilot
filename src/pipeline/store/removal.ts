// Removing a job from the pipeline at the user's request, with its application. RunStore delegates here.

import { type Job, StateError } from "./types.ts";
import type { StoreCore } from "./core.ts";
import type { ApplicationStore } from "./applications.ts";
import type { JobStore } from "./jobs.ts";
import type { RunLookup } from "./run-lookup.ts";

/** Removes a job at the user's request. */
export class JobRemoval {
  readonly core: StoreCore;
  readonly lookup: RunLookup;
  readonly jobs: JobStore;
  readonly applications: ApplicationStore;

  constructor(core: StoreCore, lookup: RunLookup, jobs: JobStore, applications: ApplicationStore) {
    this.core = core;
    this.lookup = lookup;
    this.jobs = jobs;
    this.applications = applications;
  }

  /**
   * The user removes a job from the review UI: one waiting for them (needs-you), or one they
   * handed back that no agent has picked up yet (released with a handoff). It ends
   * skipped, so no later run selects or hands it out again, and a pending carry into the
   * next run is dropped. A job an agent is applying to is refused.
   */
  removeJob(jobId: string, reason: string): Job {
    return this.core.transaction(() => {
      const run = this.lookup.mustLatest();
      const row = this.core.db
        .prepare("SELECT state FROM jobs WHERE run_id = ? AND job_id = ?")
        .get(run.id, jobId) as { state: string } | undefined;
      const app = this.applications.application(jobId);
      const handedBack = row?.state === "released" && app?.handoff != null;
      if (row?.state !== "needs-you" && !handedBack) {
        throw new StateError(
          `Job ${jobId} is ${row?.state ?? "not in the latest run"}; only a job waiting for you or handed back can be removed.`,
        );
      }
      const ts = this.core.timestamp();
      this.core.db
        .prepare(
          "UPDATE applications SET held_since = NULL WHERE run_id = ? AND job_id = ?",
        )
        .run(run.id, jobId);
      this.core.db
        .prepare(
          "UPDATE jobs SET state = 'skipped', reason = ?, updated_at = ? WHERE run_id = ? AND job_id = ?",
        )
        .run(reason, ts, run.id, jobId);
      this.core.db
        .prepare(
          "INSERT INTO job_moves (run_id, job_id, state, at) VALUES (?, ?, 'skipped', ?)",
        )
        .run(run.id, jobId, ts);
      this.core.db
        .prepare(
          "DELETE FROM handbacks WHERE run_id = ? AND job_id = ? AND released_run_id IS NULL",
        )
        .run(run.id, jobId);
      return this.jobs.mustGetJob(run.id, jobId);
    });
  }
}