// Jobs that still need the user when a run ends are taken over by the next run of the same kind.
// RunStore delegates here.

import { TAKEN_OVER } from "./schema.ts";
import type { StoreCore } from "./core.ts";

/** Carries unfinished jobs and their records into the next run. */
export class Takeover {
  readonly core: StoreCore;

  constructor(core: StoreCore) {
    this.core = core;
  }

  /**
   * Jobs that still need the user when a run ends stay in their queue: the next run of the same
   * kind (live after live, dry after dry; a dry run's job never reaches a live run) takes
   * them over in state needs-you, with their draft, application and flag, so Resolve and
   * Done work on them there. Discovery leaves a job the run already has alone.
   */
  carryNeedsYou(runId: string, dryRun: boolean, ts: string): void {
    const from = this.core.db
      .prepare(
        "SELECT id FROM runs WHERE id <> ? AND dry_run = ? ORDER BY started_at DESC, rowid DESC LIMIT 1",
      )
      .get(runId, dryRun ? 1 : 0) as { id: string } | undefined;
    if (!from) return;
    const ids = this.core.db
      .prepare(
        "SELECT job_id FROM jobs WHERE run_id = ? AND state = 'needs-you' ORDER BY updated_at, job_id",
      )
      .all(from.id) as unknown as {
      job_id: string;
    }[];
    for (const { job_id: jobId } of ids) {
      this.core.db
        .prepare(
          `INSERT INTO jobs (run_id, job_id, state, updated_at, reason, change, score, breakdown)
           SELECT ?, job_id, state, ?, reason, change, score, breakdown FROM jobs WHERE run_id = ? AND job_id = ?`,
        )
        .run(runId, ts, from.id, jobId);
      this.core.db
        .prepare(
          "INSERT INTO job_moves (run_id, job_id, state, at) VALUES (?, ?, 'needs-you', ?)",
        )
        .run(runId, jobId, ts);
      this.takeOver(from.id, runId, jobId);
    }
  }

  /**
   * Copies the records TAKEN_OVER lists from `from` to `to` for one job: what a later run needs
   * to go on with it. Columns come from the table itself, so one added later travels too.
   */
  takeOver(from: string, to: string, jobId: string): void {
    for (const [table, spec] of Object.entries(TAKEN_OVER)) {
      const columns = (
        this.core.db
          .prepare(`SELECT name FROM pragma_table_info('${table}')`)
          .all() as unknown as { name: string }[]
      )
        .map((c) => c.name)
        .filter((name) => name !== "run_id" && !spec.skip.includes(name))
        .join(", ");
      this.core.db
        .prepare(
          `INSERT OR ${spec.onConflict} INTO ${table} (run_id, ${columns}) SELECT ?, ${columns} FROM ${table} WHERE run_id = ? AND job_id = ? ORDER BY rowid`,
        )
        .run(to, from, jobId);
    }
  }
}