// A run's jobs: adding them, moving them between states (the transitions are checked here), scoring, and
// reading them back with their postings. RunStore delegates here.

import { JOB_TRANSITIONS, type JobState } from "../states.ts";
import { type Change } from "../../discovery/posting.ts";
import { type Job, StateError } from "./types.ts";
import { type JobRow, type PostingRow, toJobState } from "./rows.ts";
import { JOB_SELECT } from "./schema.ts";
import type { StoreCore } from "./core.ts";
import type { RunLookup } from "./run-lookup.ts";

/** A run's jobs and their states; rejects state changes the state machine does not allow. */
export class JobStore {
  readonly core: StoreCore;
  readonly lookup: RunLookup;

  constructor(core: StoreCore, lookup: RunLookup) {
    this.core = core;
    this.lookup = lookup;
  }

  /** Adds a job to the open run in state `discovered`. */
  addJob(jobId: string, change: Change | null = null): Job {
    const run = this.lookup.open();
    this.core.db
      .prepare(
        "INSERT INTO jobs (run_id, job_id, state, updated_at, change) VALUES (?, ?, 'discovered', ?, ?)",
      )
      .run(run.id, jobId, this.core.timestamp(), change);
    return this.mustGetJob(run.id, jobId);
  }

  /**
   * What earlier real runs did with postings: jobs they submitted, handed to the user
   * (needs-you) or released to the user, and jobs whose Submit was clicked in any run.
   * Postings of other runs are matched by company and title, since one role gets a new
   * job id when a board names the company differently.
   */
  earlierAttempts(exceptRunId: string): { runId: string; state: string; company: string; title: string }[] {
    return this.core.db
      .prepare(
        `SELECT j.run_id AS runId, j.state AS state, p.company AS company, p.title AS title
           FROM jobs j
           JOIN postings p ON p.id = j.job_id
           JOIN runs r ON r.id = j.run_id
          WHERE j.run_id != ?
            AND ((r.dry_run = 0 AND j.state IN ('submitted', 'needs-you', 'released'))
                 OR EXISTS (SELECT 1 FROM applications a WHERE a.run_id = j.run_id AND a.job_id = j.job_id AND a.submit_clicked_at IS NOT NULL))`,
      )
      .all(exceptRunId) as { runId: string; state: string; company: string; title: string }[];
  }

  /** The state of a job of the open run, or undefined when the run does not have it. */
  jobState(jobId: string): JobState | undefined {
    const run = this.lookup.open();
    const row = this.core.db
      .prepare("SELECT state FROM jobs WHERE run_id = ? AND job_id = ?")
      .get(run.id, jobId) as { state: string } | undefined;
    return row && toJobState(row.state);
  }

  /** Records the weighted score of a job of the open run, with its breakdown. */
  setScore(jobId: string, score: number, breakdown: object): void {
    const run = this.lookup.open();
    this.core.db
      .prepare(
        "UPDATE jobs SET score = ?, breakdown = ? WHERE run_id = ? AND job_id = ?",
      )
      .run(score, JSON.stringify(breakdown), run.id, jobId);
  }

  /**
   * Puts a job of the running run back to `discovered` so a changed posting is
   * evaluated again. Only in phase discovery, where a job can only be discovered,
   * filtered or skipped by discovery itself.
   */
  reopenJob(jobId: string, change: Change): Job {
    const run = this.lookup.runningIn("discovery");
    this.core.db
      .prepare(
        "UPDATE jobs SET state = 'discovered', reason = NULL, score = NULL, breakdown = NULL, change = ?, updated_at = ? WHERE run_id = ? AND job_id = ?",
      )
      .run(change, this.core.timestamp(), run.id, jobId);
    return this.mustGetJob(run.id, jobId);
  }

  /** Moves a job of the open run to `to`, if the transition is allowed, recording why. */
  moveJob(jobId: string, to: JobState, reason: string | null = null): Job {
    const run = this.lookup.open();
    const row = this.core.db
      .prepare("SELECT state FROM jobs WHERE run_id = ? AND job_id = ?")
      .get(run.id, jobId) as { state: string } | undefined;
    if (!row)
      throw new StateError(`Job ${jobId} is not part of run ${run.id}.`);
    const from = toJobState(row.state);
    if (!JOB_TRANSITIONS[from].includes(to)) {
      throw new StateError(`Job ${jobId} cannot move from ${from} to ${to}.`);
    }
    const ts = this.core.timestamp();
    this.core.db
      .prepare(
        "UPDATE jobs SET state = ?, reason = ?, updated_at = ? WHERE run_id = ? AND job_id = ?",
      )
      .run(to, reason, ts, run.id, jobId);
    this.core.db
      .prepare(
        "INSERT INTO job_moves (run_id, job_id, state, at) VALUES (?, ?, ?, ?)",
      )
      .run(run.id, jobId, to, ts);
    return this.mustGetJob(run.id, jobId);
  }

  /**
   * Jobs of the open run that were ever selected, wherever they are now: they count
   * against the nightly limit, so running selection and select_jobs never pick more.
   */
  selectedCount(): number {
    const run = this.lookup.open();
    const { round, since } = this.round();
    if (round > 1) {
      // A later round has its own batch: the jobs selected since it began.
      const moved = this.core.db
        .prepare(
          "SELECT COUNT(DISTINCT job_id) AS n FROM job_moves WHERE run_id = ? AND state = 'selected' AND seq > ?",
        )
        .get(run.id, since) as { n: number };
      return moved.n;
    }
    const row = this.core.db
      .prepare(
        `SELECT COUNT(*) AS n FROM jobs WHERE run_id = ? AND (state NOT IN ('discovered', 'filtered', 'skipped')
           OR job_id IN (SELECT job_id FROM job_moves WHERE run_id = ? AND state = 'selected'))`,
      )
      .get(run.id, run.id) as { n: number };
    return row.n;
  }

  /** A run's discovery round (1 for the first; the open run by default) and the last job move before it began. */
  round(runId: string = this.lookup.open().id): { round: number; since: number } {
    const row = this.core.db
      .prepare("SELECT round, round_seq FROM runs WHERE id = ?")
      .get(runId) as { round: number; round_seq: number };
    return { round: row.round, since: row.round_seq };
  }

  inRun(runId: string): Job[] {
    const rows = this.core.db
      .prepare(`${JOB_SELECT} WHERE j.run_id = ? ORDER BY j.rowid`)
      .all(runId) as unknown as JobRow[];
    return rows.map((r) => this.toJob(r));
  }

  /** How many jobs of the run are in each state: one query, no job rows loaded. */
  stateCounts(runId: string): Partial<Record<JobState, number>> {
    const rows = this.core.db
      .prepare(
        "SELECT state, COUNT(*) AS n FROM jobs WHERE run_id = ? GROUP BY state",
      )
      .all(runId) as unknown as { state: string; n: number }[];
    const counts: Partial<Record<JobState, number>> = {};
    for (const r of rows) counts[toJobState(r.state)] = r.n;
    return counts;
  }

  /** Every job state change of a run, in order, with its time. */
  jobMoves(runId: string): { jobId: string; state: JobState; at: string }[] {
    const rows = this.core.db
      .prepare(
        "SELECT job_id, state, at FROM job_moves WHERE run_id = ? ORDER BY seq",
      )
      .all(runId) as unknown as { job_id: string; state: string; at: string }[];
    return rows.map((r) => ({
      jobId: r.job_id,
      state: toJobState(r.state),
      at: r.at,
    }));
  }

  toJob(r: JobRow): Job {
    const sources = this.core.db
      .prepare(
        `SELECT id, source, board, source_id, apply_url, removed_at FROM postings
         WHERE id = ? OR canonical_id = ? ORDER BY id = ? DESC, first_seen, id`,
      )
      .all(r.job_id, r.job_id, r.job_id) as unknown as Pick<
      PostingRow,
      "id" | "source" | "board" | "source_id" | "apply_url" | "removed_at"
    >[];
    return {
      id: r.job_id,
      state: toJobState(r.state),
      updatedAt: r.updated_at,
      reason: r.reason,
      title: r.title,
      company: r.company,
      location: r.location,
      postedAt: r.posted_at,
      firstSeen: r.first_seen,
      lastSeen: r.last_seen,
      change: r.change as Change | null,
      score: r.score,
      scoreBreakdown:
        r.breakdown === null
          ? null
          : (JSON.parse(r.breakdown) as Record<string, unknown>),
      sources: sources.map((p) => ({
        id: p.id,
        source: p.source,
        board: p.board,
        sourceId: p.source_id,
        applyUrl: p.apply_url,
        removed: p.removed_at !== null,
      })),
    };
  }

  mustGetJob(runId: string, jobId: string): Job {
    const row = this.core.db
      .prepare(`${JOB_SELECT} WHERE j.run_id = ? AND j.job_id = ?`)
      .get(runId, jobId) as JobRow | undefined;
    if (!row) throw new Error(`Job ${jobId} vanished from the store.`);
    return this.toJob(row);
  }
}