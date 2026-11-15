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
}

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
  PRIMARY KEY (run_id, job_id)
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

  /** Adds a job to the open run in state `discovered`. */
  addJob(jobId: string): Job {
    const run = this.#openRun();
    const ts = this.#timestamp();
    this.#db
      .prepare("INSERT INTO jobs (run_id, job_id, state, updated_at) VALUES (?, ?, 'discovered', ?)")
      .run(run.id, jobId, ts);
    return { id: jobId, state: "discovered", updatedAt: ts };
  }

  /** Moves a job of the open run to `to`, if the transition is allowed. */
  moveJob(jobId: string, to: JobState): Job {
    const run = this.#openRun();
    const row = this.#db
      .prepare("SELECT job_id, state, updated_at FROM jobs WHERE run_id = ? AND job_id = ?")
      .get(run.id, jobId) as JobRow | undefined;
    if (!row) throw new StateError(`Job ${jobId} is not part of run ${run.id}.`);
    const from = toJobState(row.state);
    if (!JOB_TRANSITIONS[from].includes(to)) {
      throw new StateError(`Job ${jobId} cannot move from ${from} to ${to}.`);
    }
    const ts = this.#timestamp();
    this.#db
      .prepare("UPDATE jobs SET state = ?, updated_at = ? WHERE run_id = ? AND job_id = ?")
      .run(to, ts, run.id, jobId);
    return { id: jobId, state: to, updatedAt: ts };
  }

  jobs(runId: string): Job[] {
    const rows = this.#db
      .prepare("SELECT job_id, state, updated_at FROM jobs WHERE run_id = ? ORDER BY rowid")
      .all(runId) as unknown as JobRow[];
    return rows.map((r) => ({ id: r.job_id, state: toJobState(r.state), updatedAt: r.updated_at }));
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

function toJobState(value: string): JobState {
  if ((JOB_STATES as readonly string[]).includes(value)) return value as JobState;
  throw new Error(`Unknown job state in store: ${value}`);
}
