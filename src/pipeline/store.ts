// Run state persisted in SQLite (node:sqlite), so a restarted server picks up
// where it stopped. Every change is a single committed statement or transaction.

import { randomUUID } from "node:crypto";
import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { DatabaseSync } from "node:sqlite";

import {
  JOB_STATES,
  JOB_TRANSITIONS,
  nextPhase,
  type JobState,
  type Phase,
  type RunStatus,
} from "./states.ts";
import type { NormalisedPosting, Posting } from "../discovery/posting.ts";

export interface Run {
  id: string;
  dryRun: boolean;
  phase: Phase;
  status: RunStatus;
  startedAt: string;
  updatedAt: string;
  stopReason: string | null;
}

export interface Job {
  id: string;
  state: JobState;
  updatedAt: string;
  /** Why the job was filtered or skipped; null otherwise. */
  reason: string | null;
  /** From the job's posting; null for a job without a stored posting. */
  title: string | null;
  company: string | null;
  location: string | null;
  postedAt: string | null;
}

/** A request the current state does not allow; reported to the agent as a tool error. */
export class StateError extends Error {}

interface RunRow {
  id: string;
  dry_run: number;
  phase: string;
  status: string;
  started_at: string;
  updated_at: string;
  stop_reason: string | null;
}

interface JobRow {
  job_id: string;
  state: string;
  updated_at: string;
  reason: string | null;
  title: string | null;
  company: string | null;
  location: string | null;
  posted_at: string | null;
}

interface PostingRow {
  id: string;
  source: string;
  source_id: string;
  company: string;
  title: string;
  location: string;
  description: string;
  posted_at: string | null;
  apply_url: string;
  content_hash: string;
  first_seen: string;
  last_seen: string;
}

const JOB_SELECT = `
SELECT j.job_id, j.state, j.updated_at, j.reason, p.title, p.company, p.location, p.posted_at
FROM jobs j LEFT JOIN postings p ON p.id = j.job_id`;

const SCHEMA = `
CREATE TABLE IF NOT EXISTS runs (
  id TEXT PRIMARY KEY,
  dry_run INTEGER NOT NULL,
  phase TEXT NOT NULL,
  status TEXT NOT NULL,
  started_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  stop_reason TEXT
);
CREATE TABLE IF NOT EXISTS jobs (
  run_id TEXT NOT NULL REFERENCES runs(id),
  job_id TEXT NOT NULL,
  state TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  reason TEXT,
  PRIMARY KEY (run_id, job_id)
);
CREATE TABLE IF NOT EXISTS postings (
  id TEXT PRIMARY KEY,
  source TEXT NOT NULL,
  source_id TEXT NOT NULL,
  company TEXT NOT NULL,
  title TEXT NOT NULL,
  location TEXT NOT NULL,
  description TEXT NOT NULL,
  posted_at TEXT,
  apply_url TEXT NOT NULL,
  content_hash TEXT NOT NULL,
  first_seen TEXT NOT NULL,
  last_seen TEXT NOT NULL
);
`;

export class RunStore {
  readonly #db: DatabaseSync;
  readonly #now: () => Date;

  constructor(path: string, now: () => Date = () => new Date()) {
    if (path !== ":memory:") mkdirSync(dirname(path), { recursive: true });
    this.#db = new DatabaseSync(path);
    this.#db.exec("PRAGMA journal_mode = WAL; PRAGMA synchronous = FULL; PRAGMA foreign_keys = ON;");
    this.#db.exec(SCHEMA);
    this.#migrate();
    this.#now = now;
  }

  close(): void {
    this.#db.close();
  }

  /** The newest run, finished or not. */
  latestRun(): Run | undefined {
    const row = this.#db
      .prepare("SELECT * FROM runs ORDER BY started_at DESC, rowid DESC LIMIT 1")
      .get() as RunRow | undefined;
    return row && toRun(row);
  }

  startRun(dryRun: boolean): Run {
    const open = this.latestRun();
    if (open && open.status !== "finished") {
      throw new StateError(
        `Run ${open.id} is ${open.status} in phase ${open.phase}; resume or finish it before starting a new run.`,
      );
    }
    const ts = this.#timestamp();
    const id = `run-${randomUUID()}`;
    this.#db
      .prepare(
        "INSERT INTO runs (id, dry_run, phase, status, started_at, updated_at) VALUES (?, ?, 'warm-up', 'running', ?, ?)",
      )
      .run(id, dryRun ? 1 : 0, ts, ts);
    return this.#mustGetRun(id);
  }

  stopRun(reason: string | null): Run {
    const run = this.#openRun();
    if (run.status === "stopped") return run;
    this.#db
      .prepare("UPDATE runs SET status = 'stopped', stop_reason = ?, updated_at = ? WHERE id = ?")
      .run(reason, this.#timestamp(), run.id);
    return this.#mustGetRun(run.id);
  }

  /** Continues the open run from its saved phase. A running run is returned unchanged. */
  resumeRun(): Run {
    const run = this.#openRun();
    if (run.status === "running") return run;
    this.#db
      .prepare("UPDATE runs SET status = 'running', stop_reason = NULL, updated_at = ? WHERE id = ?")
      .run(this.#timestamp(), run.id);
    return this.#mustGetRun(run.id);
  }

  /**
   * Marks `phase` done and moves to the next one; after reporting the run is finished.
   * The caller names the phase it finished, so a retried call cannot skip a phase.
   */
  completePhase(phase: Phase): Run {
    const run = this.#openRun();
    if (run.status !== "running") {
      throw new StateError(`Run ${run.id} is ${run.status}; resume it first.`);
    }
    if (run.phase !== phase) {
      throw new StateError(`Run ${run.id} is in phase ${run.phase}, not ${phase}.`);
    }
    const next = nextPhase(phase);
    const ts = this.#timestamp();
    if (next) {
      this.#db.prepare("UPDATE runs SET phase = ?, updated_at = ? WHERE id = ?").run(next, ts, run.id);
    } else {
      this.#db.prepare("UPDATE runs SET status = 'finished', updated_at = ? WHERE id = ?").run(ts, run.id);
    }
    return this.#mustGetRun(run.id);
  }

  /**
   * The open run, if it is running and in `phase`. Tools that do the work of one
   * phase call this first, so they cannot run out of order or while stopped.
   */
  runningRunIn(phase: Phase): Run {
    const run = this.#openRun();
    if (run.status !== "running") throw new StateError(`Run ${run.id} is ${run.status}; resume it first.`);
    if (run.phase !== phase) {
      throw new StateError(`Run ${run.id} is in phase ${run.phase}; this tool works in phase ${phase}.`);
    }
    return run;
  }

  /**
   * Stores a posting found by discovery. A new posting gets first seen = last seen = now;
   * a known one keeps its first seen, and its fields and last seen are updated.
   */
  upsertPosting(p: NormalisedPosting): Posting {
    const ts = this.#timestamp();
    this.#db
      .prepare(
        `INSERT INTO postings (id, source, source_id, company, title, location, description, posted_at, apply_url, content_hash, first_seen, last_seen)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT (id) DO UPDATE SET company = excluded.company, title = excluded.title,
           location = excluded.location, description = excluded.description, posted_at = excluded.posted_at,
           apply_url = excluded.apply_url, content_hash = excluded.content_hash, last_seen = excluded.last_seen`,
      )
      .run(p.id, p.source, p.sourceId, p.company, p.title, p.location, p.description, p.postedAt, p.applyUrl, p.contentHash, ts, ts);
    const row = this.#db.prepare("SELECT * FROM postings WHERE id = ?").get(p.id) as unknown as PostingRow;
    return toPosting(row);
  }

  posting(id: string): Posting | undefined {
    const row = this.#db.prepare("SELECT * FROM postings WHERE id = ?").get(id) as PostingRow | undefined;
    return row && toPosting(row);
  }

  /** Adds a job to the open run in state `discovered`. */
  addJob(jobId: string): Job {
    const run = this.#openRun();
    this.#db
      .prepare("INSERT INTO jobs (run_id, job_id, state, updated_at) VALUES (?, ?, 'discovered', ?)")
      .run(run.id, jobId, this.#timestamp());
    return this.#mustGetJob(run.id, jobId);
  }

  /** Whether the open run already has this job. */
  hasJob(jobId: string): boolean {
    const run = this.#openRun();
    return this.#db.prepare("SELECT 1 FROM jobs WHERE run_id = ? AND job_id = ?").get(run.id, jobId) !== undefined;
  }

  /** Moves a job of the open run to `to`, if the transition is allowed, recording why. */
  moveJob(jobId: string, to: JobState, reason: string | null = null): Job {
    const run = this.#openRun();
    const row = this.#db
      .prepare("SELECT state FROM jobs WHERE run_id = ? AND job_id = ?")
      .get(run.id, jobId) as { state: string } | undefined;
    if (!row) throw new StateError(`Job ${jobId} is not part of run ${run.id}.`);
    const from = toJobState(row.state);
    if (!JOB_TRANSITIONS[from].includes(to)) {
      throw new StateError(`Job ${jobId} cannot move from ${from} to ${to}.`);
    }
    this.#db
      .prepare("UPDATE jobs SET state = ?, reason = ?, updated_at = ? WHERE run_id = ? AND job_id = ?")
      .run(to, reason, this.#timestamp(), run.id, jobId);
    return this.#mustGetJob(run.id, jobId);
  }

  jobs(runId: string): Job[] {
    const rows = this.#db
      .prepare(`${JOB_SELECT} WHERE j.run_id = ? ORDER BY j.rowid`)
      .all(runId) as unknown as JobRow[];
    return rows.map(toJob);
  }

  /** Runs `fn` in one transaction: all of its changes are committed, or none. */
  transaction<T>(fn: () => T): T {
    this.#db.exec("BEGIN IMMEDIATE");
    try {
      const value = fn();
      this.#db.exec("COMMIT");
      return value;
    } catch (error) {
      this.#db.exec("ROLLBACK");
      throw error;
    }
  }

  /** Brings a state database from an older version up to the current schema. */
  #migrate(): void {
    const columns = this.#db.prepare("PRAGMA table_info(jobs)").all() as unknown as { name: string }[];
    if (!columns.some((c) => c.name === "reason")) this.#db.exec("ALTER TABLE jobs ADD COLUMN reason TEXT");
  }

  #mustGetJob(runId: string, jobId: string): Job {
    const row = this.#db
      .prepare(`${JOB_SELECT} WHERE j.run_id = ? AND j.job_id = ?`)
      .get(runId, jobId) as JobRow | undefined;
    if (!row) throw new Error(`Job ${jobId} vanished from the store.`);
    return toJob(row);
  }

  #openRun(): Run {
    const run = this.latestRun();
    if (!run || run.status === "finished") throw new StateError("No run is open; start one first.");
    return run;
  }

  #mustGetRun(id: string): Run {
    const row = this.#db.prepare("SELECT * FROM runs WHERE id = ?").get(id) as RunRow | undefined;
    if (!row) throw new Error(`Run ${id} vanished from the store.`);
    return toRun(row);
  }

  #timestamp(): string {
    return this.#now().toISOString();
  }
}

function toRun(row: RunRow): Run {
  return {
    id: row.id,
    dryRun: row.dry_run === 1,
    phase: row.phase as Phase,
    status: row.status as RunStatus,
    startedAt: row.started_at,
    updatedAt: row.updated_at,
    stopReason: row.stop_reason,
  };
}

function toJob(r: JobRow): Job {
  return {
    id: r.job_id,
    state: toJobState(r.state),
    updatedAt: r.updated_at,
    reason: r.reason,
    title: r.title,
    company: r.company,
    location: r.location,
    postedAt: r.posted_at,
  };
}

function toPosting(r: PostingRow): Posting {
  return {
    id: r.id,
    source: r.source as Posting["source"],
    sourceId: r.source_id,
    company: r.company,
    title: r.title,
    location: r.location,
    description: r.description,
    postedAt: r.posted_at,
    applyUrl: r.apply_url,
    contentHash: r.content_hash,
    firstSeen: r.first_seen,
    lastSeen: r.last_seen,
  };
}

function toJobState(value: string): JobState {
  if ((JOB_STATES as readonly string[]).includes(value)) return value as JobState;
  throw new Error(`Unknown job state in store: ${value}`);
}
