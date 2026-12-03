// Tasks and leases: the work a job needs from an agent, who holds it and until when. A task is
// queued while its job waits for the work, held under a lease by one agent, and closed for good
// when it is reported, cancelled or its lease runs out. Owns the task table and its events; it
// does none of the work.

import type { Posting } from "../discovery/posting.ts";
import type { DatabaseSync } from "node:sqlite";

import { appendEvent, type Who } from "./events.ts";
import { anyReadOverdue, cancelReads, expireReads, renewReads } from "./portal-reads.ts";
import { Refusal } from "./refusal.ts";
import { latestRun, type Change } from "./runs.ts";
import { freshSince } from "./open-check.ts";
import { AGENT_STAGES, stageFor } from "./work/list.ts";

export const LEASE_MS = 30 * 60_000;

type TaskState = "queued" | "held" | "done" | "failed" | "expired" | "cancelled";

export interface Task {
  id: string;
  runId: string;
  jobId: string;
  /** The stage whose work it is. */
  kind: string;
  /** When the lease runs out unless it is renewed. */
  expiresAt: string;
}

type Row = { number: number; run: number; job: number; kind: string; state: TaskState; holder: string | null; expires_at: string | null };

const idOf = (number: number): string => `task-${number}`;
const toTask = (r: Row, expiresAt: string): Task => ({ id: idOf(r.number), runId: `run-${r.run}`, jobId: `job-${r.job}`, kind: r.kind, expiresAt });
const leaseFrom = (at: string): string => new Date(Date.parse(at) + LEASE_MS).toISOString();

/** The name a task is held under: the agent, and its worker where one harness runs several. */
export function holderOf(who: Who, worker?: string): string {
  return worker === undefined ? who : `${who}/${worker}`;
}

function event(c: Change, r: Row, kind: string, to: TaskState, reason: string): void {
  appendEvent(c.db, { subject: { kind: "job", id: `job-${r.job}` }, kind, who: c.who, reason, change: { from: r.state, to }, at: c.at });
}

function close(c: Change, r: Row, to: TaskState, kind: string, reason: string): void {
  c.db.prepare("UPDATE core_tasks SET state = ? WHERE number = ?").run(to, r.number);
  event(c, r, kind, to, reason);
}

const openTasks = (db: DatabaseSync, where: string, ...values: number[]): Row[] =>
  db.prepare(`SELECT * FROM core_tasks WHERE state IN ('queued', 'held') AND ${where} ORDER BY number`).all(...values) as Row[];

// A posting that cannot be read is nobody's special work: the ordinary stage takes it, and
// handing that task out parks the job with the reason.
function readable(posting: string): Posting | undefined {
  try {
    return JSON.parse(posting) as Posting;
  } catch {
    return undefined;
  }
}

/**
 * Brings a job's task in step with the job: one is queued while the job waits for a stage an
 * agent works and is in the open run's batch, and an open one is cancelled once it does not.
 */
export function syncTask(c: Change, jobId: string): void {
  const job = Number(jobId.slice(4));
  const state = (c.db.prepare("SELECT state FROM core_jobs WHERE number = ?").get(job) as { state: string } | undefined)?.state ?? "unknown";
  const run = latestRun(c.db);
  const number = run ? Number(run.id.slice(4)) : 0;
  const row = c.db.prepare("SELECT posting FROM core_postings WHERE run = ? AND job = ? AND outcome = 'selected'").get(number, job) as { posting: string } | undefined;
  const posting = row && readable(row.posting);
  const stage = stageFor(state, (s) => s.wants === undefined || (posting !== undefined && s.wants(c.db, jobId, posting)));
  const kind = stage?.kind;
  const [open] = openTasks(c.db, "job = ?", job);
  if (open && open.kind === kind) return;
  if (open) close(c, open, "cancelled", "task_cancelled", `${idOf(open.number)}: the job is ${state}`);
  if (kind === undefined || !run || run.status === "closed" || row === undefined) return;
  if (stage?.idle?.(c.db, run.id, jobId)) return;
  c.db.prepare("INSERT INTO core_tasks (run, job, kind, state) VALUES (?, ?, ?, 'queued')").run(number, job, kind);
}

/** Cancels every open task of a run that is closed for good. */
export function cancelTasks(c: Change, runId: string): void {
  cancelReads(c, runId, `${runId} is closed`);
  for (const r of openTasks(c.db, "run = ?", Number(runId.slice(4)))) close(c, r, "cancelled", "task_cancelled", `${idOf(r.number)}: ${runId} is closed`);
}

// A stopped run's tasks cannot be renewed and a paused run's agents have no model, so no lease
// runs out until the run goes on.
const overdue = (db: DatabaseSync, at: string): Row[] =>
  db.prepare("SELECT t.* FROM core_tasks t JOIN core_runs r ON r.number = t.run WHERE r.status = 'running' AND r.paused IS NULL AND t.state = 'held' AND t.expires_at <= ?").all(at) as Row[];

/** Starts the leases of a resumed run's held tasks afresh. */
export function renewTasks(c: Change, runId: string): void {
  renewReads(c, runId);
  for (const r of openTasks(c.db, "run = ?", Number(runId.slice(4)))) if (r.state === "held") renew(c, r);
}

/** Whether any lease has run out, so that a caller need not lock the database to find none. */
export const anyOverdue = (db: DatabaseSync, at: string): boolean => overdue(db, at).length > 0 || anyReadOverdue(db, at);

/** Closes every task whose lease ran out and queues its job again. */
export function expireTasks(c: Change): void {
  const pipeline: Change = { ...c, who: "pipeline" };
  expireReads(c);
  for (const r of overdue(c.db, c.at)) {
    close(pipeline, r, "expired", "task_expired", `${idOf(r.number)}: the lease of ${r.holder} ran out`);
    syncTask(pipeline, `job-${r.job}`);
  }
}

function renew(c: Change, r: Row): Task {
  const expiresAt = leaseFrom(c.at);
  c.db.prepare("UPDATE core_tasks SET expires_at = ? WHERE number = ?").run(expiresAt, r.number);
  return toTask(r, expiresAt);
}

/** The task `holder` holds, or the best-scored queued one, which it then holds; null when none waits or the run is paused. Refused while no run is running. */
export function claimTask(c: Change, holder: string, boards: { stopped: string[]; full: string[] }): Task | null {
  expireTasks(c);
  const run = latestRun(c.db);
  if (run?.status !== "running") throw new Refusal("No run is running.");
  if (run.paused) return null;
  const number = Number(run.id.slice(4));
  const [held] = c.db.prepare("SELECT * FROM core_tasks WHERE state = 'held' AND holder = ?").all(holder) as Row[];
  if (held) return renew(c, held);
  // Stages that run one at a time, and those whose work needs a posting known to be open.
  const alone = AGENT_STAGES.filter((s) => s.exclusive).map((s) => s.kind);
  const open = AGENT_STAGES.filter((s) => s.needsOpen).map((s) => s.kind);
  const next = c.db
    .prepare(
      `SELECT t.* FROM core_tasks t
       JOIN core_postings p ON p.run = t.run AND p.job = t.job AND p.outcome = 'selected'
       JOIN core_jobs j ON j.number = t.job
       WHERE t.run = ? AND t.state = 'queued'
       AND NOT (t.kind IN (SELECT value FROM json_each(?)) AND EXISTS (SELECT 1 FROM core_tasks h WHERE h.state = 'held' AND h.kind = t.kind))
       AND NOT (t.kind IN ('apply', 'route') AND EXISTS (SELECT 1 FROM core_portal_reads r WHERE r.state = 'held'))
       AND NOT (t.kind IN ('apply', 'route') AND EXISTS (SELECT 1 FROM core_tasks h WHERE h.state = 'held' AND h.kind IN ('apply', 'route')))
       AND NOT (t.kind = 'apply' AND EXISTS (SELECT 1 FROM core_routes u WHERE u.job = t.job AND u.site IN (SELECT value FROM json_each(?))))
       AND NOT (t.kind = 'route' AND json_extract(p.posting, '$.source') IN (SELECT value FROM json_each(?)))
       AND NOT (t.kind IN (SELECT value FROM json_each(?)) AND (j.open_at IS NULL OR j.open_at < ?))
       ORDER BY p.score DESC, t.number LIMIT 1`,
    )
    .get(number, JSON.stringify(alone), JSON.stringify(boards.full), JSON.stringify(boards.stopped), JSON.stringify(open), freshSince(new Date(c.at))) as Row | undefined;
  if (!next) return null;
  c.db.prepare("UPDATE core_tasks SET state = 'held', holder = ? WHERE number = ?").run(holder, next.number);
  event(c, next, "task_claimed", "held", `${idOf(next.number)} claimed by ${holder}`);
  return renew(c, next);
}

/** The task a command is about, with its lease renewed; refused unless `holder` holds it, it is current and its run is running. */
export function heldTask(c: Change, taskId: string, holder: string): Task {
  const number = /^task-(\d+)$/.exec(taskId)?.[1];
  const r = number ? (c.db.prepare("SELECT * FROM core_tasks WHERE number = ?").get(Number(number)) as Row | undefined) : undefined;
  if (!r) throw new Refusal(`There is no task ${taskId}.`);
  const run = latestRun(c.db);
  const own = `run-${r.run}`;
  const waiting = run?.id === own && (run.status === "stopped" || run.paused !== null);
  const state: TaskState = !waiting && r.state === "held" && (r.expires_at as string) <= c.at ? "expired" : r.state;
  if (state === "held" && r.holder !== holder) throw new Refusal(`Task ${taskId} is held by ${r.holder}, not ${holder}.`);
  if (state !== "held") throw new Refusal(`Task ${taskId} is ${state} and no longer current. Ask next_task for one.`);
  if (run?.id !== own || run.status !== "running") throw new Refusal(`Run ${own} is ${run?.id === own ? run.status : "closed"}, not running.`);
  return renew(c, r);
}

/** Closes a held task with what its holder reported. */
export function reportTask(c: Change, task: Task, to: "done" | "failed", reason: string): void {
  const r = c.db.prepare("SELECT * FROM core_tasks WHERE number = ?").get(Number(task.id.slice(5))) as Row;
  close(c, r, to, "task_reported", `${task.id}: ${reason}`);
}
