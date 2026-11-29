// The queue of jobs waiting for the user: what is queued, the user's decisions on them, and releasing the
// approved ones into a run. RunStore delegates here.

import { type QueueDecision, type QueuedJob, StateError } from "./types.ts";
import { type JobRow } from "./rows.ts";
import { JOB_SELECT } from "./schema.ts";
import type { StoreCore } from "./core.ts";
import type { DraftStore } from "./drafts.ts";
import type { JobStore } from "./jobs.ts";
import type { RetentionStore } from "./retention.ts";
import type { RunLookup } from "./run-lookup.ts";
import type { Takeover } from "./takeover.ts";

/** Queued jobs, the user's decisions on them and the release of approved ones. */
export class QueueStore {
  readonly core: StoreCore;
  readonly lookup: RunLookup;
  readonly jobs: JobStore;
  readonly takeover: Takeover;
  readonly retention: RetentionStore;
  readonly drafts: DraftStore;

  constructor(core: StoreCore, lookup: RunLookup, jobs: JobStore, takeover: Takeover, retention: RetentionStore, drafts: DraftStore) {
    this.core = core;
    this.lookup = lookup;
    this.jobs = jobs;
    this.takeover = takeover;
    this.retention = retention;
    this.drafts = drafts;
  }

  /**
   * Every job the gate queued for the user, in any run, newest run first, with their decision.
   * A job queued in several runs is listed once, from the newest.
   */
  queuedJobs(): QueuedJob[] {
    const rows = this.core.db
      .prepare(
        `SELECT j.run_id, j.job_id FROM jobs j JOIN runs r ON r.id = j.run_id
         LEFT JOIN queue_decisions q ON q.run_id = j.run_id AND q.job_id = j.job_id
         WHERE j.state = 'queued' OR q.job_id IS NOT NULL
         ORDER BY r.started_at DESC, r.rowid DESC, j.score IS NULL, j.score DESC, j.job_id`,
      )
      .all() as unknown as { run_id: string; job_id: string }[];
    const seen = new Set<string>();
    const out: QueuedJob[] = [];
    for (const { run_id: runId, job_id: jobId } of rows) {
      if (seen.has(jobId)) continue;
      seen.add(jobId);
      const d = this.core.db
        .prepare(
          "SELECT * FROM queue_decisions WHERE run_id = ? AND job_id = ?",
        )
        .get(runId, jobId) as
        | {
            decision: string;
            at: string;
            released_run_id: string | null;
            released_at: string | null;
          }
        | undefined;
      out.push({
        runId,
        job: this.jobs.mustGetJob(runId, jobId),
        draft: this.drafts.get(runId, jobId) ?? null,
        decision: d ? (d.decision as QueueDecision) : null,
        decidedAt: d?.at ?? null,
        releasedInRun: d?.released_run_id ?? null,
        releasedAt: d?.released_at ?? null,
      });
    }
    return out;
  }

  /**
   * Records the user's decision on a job queued in `runId`. Approved waits for a later
   * night's run (releaseApproved); skipped ends the job at once. A job is decided once.
   */
  decideQueued(runId: string, jobId: string, decision: QueueDecision): void {
    this.core.transaction(() => {
      const row = this.core.db
        .prepare("SELECT state FROM jobs WHERE run_id = ? AND job_id = ?")
        .get(runId, jobId) as { state: string } | undefined;
      if (!row)
        throw new StateError(`Job ${jobId} is not part of run ${runId}.`);
      if (
        this.core.db
          .prepare(
            "SELECT 1 FROM queue_decisions WHERE run_id = ? AND job_id = ?",
          )
          .get(runId, jobId)
      ) {
        throw new StateError(`Job ${jobId} was already decided.`);
      }
      if (row.state !== "queued")
        throw new StateError(`Job ${jobId} is ${row.state}, not queued.`);
      const ts = this.core.timestamp();
      this.core.db
        .prepare(
          "INSERT INTO queue_decisions (job_id, run_id, decision, at) VALUES (?, ?, ?, ?)",
        )
        .run(jobId, runId, decision, ts);
      if (decision === "skipped") {
        this.core.db
          .prepare(
            "UPDATE jobs SET state = 'skipped', reason = ?, updated_at = ? WHERE run_id = ? AND job_id = ?",
          )
          .run("skipped by the user in the morning review", ts, runId, jobId);
      }
    });
  }

  /**
   * Releases into the running live run (never a dry run) every job the user approved and no run
   * took yet, the moment it is asked, not on a later night. A job queued in this run moves
   * from queued to released; one from an earlier run joins this run as released, with its
   * draft. Returns the released job ids.
   */
  releaseApproved(): string[] {
    return this.core.transaction(() => {
      const run = this.lookup.open();
      if (run.status !== "running" || run.dryRun) return [];
      const pending = this.core.db
        .prepare(
          "SELECT job_id, run_id, at FROM queue_decisions WHERE decision = 'approved' AND released_run_id IS NULL ORDER BY at, job_id",
        )
        .all() as unknown as { job_id: string; run_id: string; at: string }[];
      const released: string[] = [];
      const ts = this.core.timestamp();
      const reason = "approved by the user in the morning review";
      // A job whose application is over (submitted or skipped in a later run, or proven by
      // mail) is never released again: the approval is used up, so it stops waiting and the
      // job is not applied to twice.
      const over = this.retention.finishedJobIds();
      const useUp = this.core.db.prepare(
        "UPDATE queue_decisions SET released_run_id = ?, released_at = ? WHERE run_id = ? AND job_id = ?",
      );
      for (const d of pending) {
        const queued = this.core.db
          .prepare(`${JOB_SELECT} WHERE j.run_id = ? AND j.job_id = ?`)
          .get(d.run_id, d.job_id) as JobRow | undefined;
        if (!queued) continue;
        if (over.has(d.job_id)) {
          useUp.run(run.id, ts, d.run_id, d.job_id);
          continue;
        }
        if (d.run_id === run.id) {
          if (queued.state !== "queued") continue;
          this.core.db
            .prepare(
              "UPDATE jobs SET state = 'released', reason = ?, updated_at = ? WHERE run_id = ? AND job_id = ?",
            )
            .run(reason, ts, run.id, d.job_id);
        } else {
          // Tonight's discovery may have listed the job again (and skipped it as already in
          // the tracker); the approval takes over such a row, never one already in work.
          const here = this.core.db
            .prepare("SELECT state FROM jobs WHERE run_id = ? AND job_id = ?")
            .get(run.id, d.job_id) as { state: string } | undefined;
          if (
            here &&
            !["discovered", "filtered", "skipped"].includes(here.state)
          )
            continue;
          this.core.db
            .prepare(
              `INSERT INTO jobs (run_id, job_id, state, updated_at, reason, change, score, breakdown) VALUES (?, ?, 'released', ?, ?, ?, ?, ?)
               ON CONFLICT (run_id, job_id) DO UPDATE SET state = 'released', reason = excluded.reason, updated_at = excluded.updated_at,
                 score = excluded.score, breakdown = excluded.breakdown`,
            )
            .run(
              run.id,
              d.job_id,
              ts,
              reason,
              queued.change,
              queued.score,
              queued.breakdown,
            );
          this.takeover.takeOver(d.run_id, run.id, d.job_id);
        }
        this.core.db
          .prepare(
            "UPDATE queue_decisions SET released_run_id = ?, released_at = ? WHERE run_id = ? AND job_id = ?",
          )
          .run(run.id, ts, d.run_id, d.job_id);
        released.push(d.job_id);
      }
      // Jobs the user handed back after their run finished: the same takeover, with the
      // application too, so the agent gets the handoff (continue or refill) and knows
      // whether Submit was clicked before.
      const handbacks = this.core.db
        .prepare(
          "SELECT job_id, run_id FROM handbacks WHERE released_run_id IS NULL AND run_id <> ? ORDER BY at, job_id",
        )
        .all(run.id) as unknown as { job_id: string; run_id: string }[];
      for (const h of handbacks) {
        const from = this.core.db
          .prepare(`${JOB_SELECT} WHERE j.run_id = ? AND j.job_id = ?`)
          .get(h.run_id, h.job_id) as JobRow | undefined;
        const here = this.core.db
          .prepare("SELECT state FROM jobs WHERE run_id = ? AND job_id = ?")
          .get(run.id, h.job_id) as { state: string } | undefined;
        if (
          !from ||
          from.state !== "released" ||
          over.has(h.job_id) ||
          (here && !["discovered", "filtered", "skipped"].includes(here.state))
        ) {
          this.core.db
            .prepare(
              "UPDATE handbacks SET released_run_id = ?, released_at = ? WHERE run_id = ? AND job_id = ?",
            )
            .run(run.id, ts, h.run_id, h.job_id);
          continue;
        }
        this.core.db
          .prepare(
            `INSERT INTO jobs (run_id, job_id, state, updated_at, reason, change, score, breakdown) VALUES (?, ?, 'released', ?, ?, ?, ?, ?)
             ON CONFLICT (run_id, job_id) DO UPDATE SET state = 'released', reason = excluded.reason, updated_at = excluded.updated_at,
               score = excluded.score, breakdown = excluded.breakdown`,
          )
          .run(
            run.id,
            h.job_id,
            ts,
            from.reason,
            from.change,
            from.score,
            from.breakdown,
          );
        this.core.db
          .prepare(
            "INSERT INTO job_moves (run_id, job_id, state, at) VALUES (?, ?, 'released', ?)",
          )
          .run(run.id, h.job_id, ts);
        this.takeover.takeOver(h.run_id, run.id, h.job_id);
        this.core.db
          .prepare(
            "UPDATE handbacks SET released_run_id = ?, released_at = ? WHERE run_id = ? AND job_id = ?",
          )
          .run(run.id, ts, h.run_id, h.job_id);
        released.push(h.job_id);
      }
      return released;
    });
  }
}