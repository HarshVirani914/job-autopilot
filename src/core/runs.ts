// Runs in the core: their statuses, the moves between them and the event each move appends.
// A run is running, stopped or closed; at most one is not closed, and a closed one stays
// closed. A running run may be paused while the model is unreachable. Owns the run table; it
// sequences no work.

import type { DatabaseSync } from "node:sqlite";
import { z } from "zod";

import { appendEvent, type Who } from "./events.ts";
import { Refusal } from "./refusal.ts";

export const RUN_STATUSES = ["running", "stopped", "closed"] as const;
type RunStatus = (typeof RUN_STATUSES)[number];

export const runShape = z.strictObject({
  id: z.string(),
  status: z.enum(RUN_STATUSES),
  dryRun: z.boolean(),
  /** Why a running run hands out no work just now: the model is unreachable. Null otherwise. */
  paused: z.string().nullable(),
  /** The portals preflight left out of the run. */
  leftOut: z.array(z.string()),
  startedAt: z.string(),
  updatedAt: z.string(),
});
export type Run = z.infer<typeof runShape>;

/** What a change to a run is made with. */
export interface Change {
  db: DatabaseSync;
  who: Who;
  reason: string;
  at: string;
}

type Row = { number: number; status: RunStatus; dry_run: number; paused: string | null; left_out: string; started_at: string; updated_at: string };

const fromRow = (r: Row): Run => ({ id: `run-${r.number}`, status: r.status, dryRun: r.dry_run === 1, paused: r.paused, leftOut: JSON.parse(r.left_out) as string[], startedAt: r.started_at, updatedAt: r.updated_at });

/** The newest run, or null before the first. */
export function latestRun(db: DatabaseSync): Run | null {
  const row = db.prepare("SELECT * FROM core_runs ORDER BY number DESC LIMIT 1").get() as Row | undefined;
  return row ? fromRow(row) : null;
}

/** One run; refused when there is none of that id. */
export function findRun(db: DatabaseSync, id: string): Run {
  const number = /^run-(\d+)$/.exec(id)?.[1];
  const row = number ? (db.prepare("SELECT * FROM core_runs WHERE number = ?").get(Number(number)) as Row | undefined) : undefined;
  if (!row) throw new Refusal(`There is no run ${id}.`);
  return fromRow(row);
}

/** The run a command means: the one named, else the newest while it is not closed. */
function target(db: DatabaseSync, id: string | undefined, none: string): Run {
  if (id !== undefined) return findRun(db, id);
  const latest = latestRun(db);
  if (!latest || latest.status === "closed") throw new Refusal(none);
  return latest;
}

function record(c: Change, run: Run, kind: string, from: RunStatus | null): Run {
  appendEvent(c.db, { subject: { kind: "run", id: run.id }, kind, who: c.who, reason: c.reason, change: { from, to: run.status }, at: c.at });
  return run;
}

function move(c: Change, run: Run, to: RunStatus, kind: string): Run {
  c.db.prepare("UPDATE core_runs SET status = ?, updated_at = ?, paused = NULL WHERE number = ?").run(to, c.at, Number(run.id.slice(4)));
  return record(c, { ...run, status: to, paused: null, updatedAt: c.at }, kind, run.status);
}

/** Starts a new run; refused while one is running or stopped. */
export function startRun(c: Change, dryRun: boolean, leftOut: string[]): Run {
  const open = latestRun(c.db);
  if (open?.status === "running") throw new Refusal(`Run ${open.id} is running. Stop it, then close it, before you start a new one.`);
  if (open?.status === "stopped") throw new Refusal(`Run ${open.id} is stopped. Resume it or close it before you start a new one.`);
  const { lastInsertRowid } = c.db
    .prepare("INSERT INTO core_runs (status, dry_run, left_out, started_at, updated_at) VALUES ('running', ?, ?, ?, ?)")
    .run(dryRun ? 1 : 0, JSON.stringify(leftOut), c.at, c.at);
  return record(c, { id: `run-${lastInsertRowid}`, status: "running", dryRun, paused: null, leftOut, startedAt: c.at, updatedAt: c.at }, "run_started", null);
}

/** Stops the running run; refused when it is not running. */
export function stopRun(c: Change, id: string | undefined): Run {
  const run = target(c.db, id, "No run is running.");
  if (run.status !== "running") throw new Refusal(`Run ${run.id} is ${run.status}, not running.`);
  return move(c, run, "stopped", "run_stopped");
}

/** Resumes a stopped run; a running one is refused, a closed one for good. */
export function resumeRun(c: Change, id: string | undefined): Run {
  const run = target(c.db, id, "No run is stopped.");
  if (run.status === "running") throw new Refusal(`Run ${run.id} is already running.`);
  if (run.status === "closed") throw new Refusal(`Run ${run.id} is closed, and a closed run is never resumed. Start a new run.`);
  return move(c, run, "running", "run_resumed");
}

/** Closes a stopped run for good; refused while it runs or when it is closed already. */
export function closeRun(c: Change, id: string | undefined): Run {
  const run = target(c.db, id, "No run is stopped.");
  if (run.status === "running") throw new Refusal(`Run ${run.id} is running. Stop it before you close it.`);
  if (run.status === "closed") throw new Refusal(`Run ${run.id} is already closed.`);
  return move(c, run, "closed", "run_closed");
}

function setPaused(c: Change, run: Run, paused: string | null, kind: string, from: string, to: string): void {
  c.db.prepare("UPDATE core_runs SET paused = ? WHERE number = ?").run(paused, Number(run.id.slice(4)));
  appendEvent(c.db, { subject: { kind: "run", id: run.id }, kind, who: c.who, reason: c.reason, change: { from, to }, at: c.at });
}

/** Pauses a running run for the reason given; does nothing to one that is paused or not running. */
export function pauseRun(c: Change): void {
  const run = latestRun(c.db);
  if (run?.status === "running" && !run.paused) setPaused(c, run, c.reason, "run_paused", "running", "paused");
}

/** Lets a paused run go on; true when there was one. */
export function unpauseRun(c: Change): boolean {
  const run = latestRun(c.db);
  if (run?.status !== "running" || !run.paused) return false;
  setPaused(c, run, null, "run_unpaused", "paused", "running");
  return true;
}
