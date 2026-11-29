// Handing a job to an agent to draft, and finding the one it already holds. RunStore delegates here.

import { type Job, type Draft, StateError } from "./types.ts";
import { type JobRow } from "./rows.ts";
import { JOB_SELECT } from "./schema.ts";
import type { StoreCore } from "./core.ts";
import type { DraftStore } from "./drafts.ts";
import type { JobStore } from "./jobs.ts";
import type { RunLookup } from "./run-lookup.ts";

/** Hands jobs to agents for drafting. */
export class TailoringClaims {
  readonly core: StoreCore;
  readonly lookup: RunLookup;
  readonly jobs: JobStore;
  readonly drafts: DraftStore;

  constructor(core: StoreCore, lookup: RunLookup, jobs: JobStore, drafts: DraftStore) {
    this.core = core;
    this.lookup = lookup;
    this.jobs = jobs;
    this.drafts = drafts;
  }

  /**
   * Hands `agent` a job to draft in the running run's tailoring phase: the job it
   * already holds (resumed), or else the best-ranked selected job, which moves to
   * drafting and is held by `agent` from then on. `folderFor` names the job's
   * application folder; it runs inside the claim, so two claims never pick the same
   * job or folder, even from two server processes. Undefined when no job is left.
   */
  claimJob(
    agent: string,
    folderFor: (job: Job, taken: Set<string>) => string,
  ): { job: Job; draft: Draft; resumed: boolean } | undefined {
    return this.core.transaction(() => {
      const run = this.lookup.runningIn("tailoring");
      const held = this.core.db
        .prepare(
          `SELECT d.job_id FROM drafts d JOIN jobs j ON j.run_id = d.run_id AND j.job_id = d.job_id
           WHERE d.run_id = ? AND d.agent = ? AND j.state = 'drafting' ORDER BY d.claimed_at, d.job_id LIMIT 1`,
        )
        .get(run.id, agent) as { job_id: string } | undefined;
      if (held) {
        return {
          job: this.jobs.mustGetJob(run.id, held.job_id),
          draft: this.drafts.mustGet(run.id, held.job_id),
          resumed: true,
        };
      }
      const next = this.core.db
        .prepare(
          `${JOB_SELECT} WHERE j.run_id = ? AND j.state = 'selected'
           ORDER BY j.score IS NULL, j.score DESC, p.posted_at IS NULL, p.posted_at DESC, j.job_id LIMIT 1`,
        )
        .get(run.id) as JobRow | undefined;
      if (!next) return undefined;
      const taken = new Set(
        (
          this.core.db.prepare("SELECT app FROM drafts").all() as unknown as {
            app: string;
          }[]
        ).map((r) => r.app),
      );
      const app = folderFor(this.jobs.toJob(next), taken);
      const job = this.jobs.moveJob(next.job_id, "drafting");
      this.core.db
        .prepare(
          "INSERT INTO drafts (run_id, job_id, agent, app, claimed_at) VALUES (?, ?, ?, ?, ?)",
        )
        .run(run.id, next.job_id, agent, app, this.core.timestamp());
      return {
        job,
        draft: this.drafts.mustGet(run.id, next.job_id),
        resumed: false,
      };
    });
  }

  /**
   * The draft of a job the running run is tailoring, when `agent` holds it. Tools that
   * work on one draft call this first, so only the agent the job was handed to can.
   */
  heldDraft(jobId: string, agent: string): { job: Job; draft: Draft } {
    const run = this.lookup.runningIn("tailoring");
    const draft = this.drafts.get(run.id, jobId);
    if (!draft)
      throw new StateError(
        `Job ${jobId} was not handed to an agent in run ${run.id}; ask next_job for one.`,
      );
    if (draft.agent !== agent)
      throw new StateError(
        `Job ${jobId} is held by agent ${draft.agent}, not ${agent}.`,
      );
    const job = this.jobs.mustGetJob(run.id, jobId);
    if (job.state !== "drafting")
      throw new StateError(`Job ${jobId} is ${job.state}, no longer drafting.`);
    return { job, draft };
  }
}