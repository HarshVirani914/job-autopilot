// The reading of a run's portals as work an agent holds: queued when sourcing begins, held
// under a lease, and closed when the agent says it read the portal or was blocked, or when
// sourcing ends without it. Owns the table of these reads and its events; it reads nothing.

import type { DatabaseSync } from "node:sqlite";

import type { Site } from "../pacing/config.ts";
import { appendEvent } from "./events.ts";
import { Refusal } from "./refusal.ts";
import { latestRun, type Change } from "./runs.ts";

const LEASE_MS = 30 * 60_000;

type State = "queued" | "held" | "done" | "blocked" | "cancelled";
type Row = { number: number; run: number; site: Site; state: State; holder: string | null; expires_at: string | null };

export interface PortalRead {
  id: string;
  runId: string;
  site: Site;
  expiresAt: string;
}

const numberOf = (runId: string): number => Number(runId.slice(4));
const idOf = (number: number): string => `read-${number}`;
const toRead = (r: Row, expiresAt: string): PortalRead => ({ id: idOf(r.number), runId: `run-${r.run}`, site: r.site, expiresAt });

function move(c: Change, r: Row, to: State, kind: string, reason: string): void {
  c.db.prepare("UPDATE core_portal_reads SET state = ?, holder = CASE WHEN ? = 'queued' THEN NULL ELSE holder END WHERE number = ?").run(to, to, r.number);
  appendEvent(c.db, { subject: { kind: "source", id: r.site }, kind, who: c.who, reason, change: { from: r.state, to }, at: c.at });
}

function renew(c: Change, r: Row): PortalRead {
  const expiresAt = new Date(Date.parse(c.at) + LEASE_MS).toISOString();
  c.db.prepare("UPDATE core_portal_reads SET expires_at = ? WHERE number = ?").run(expiresAt, r.number);
  return toRead(r, expiresAt);
}

const open = (db: DatabaseSync, runId: string): Row[] =>
  db.prepare("SELECT * FROM core_portal_reads WHERE run = ? AND state IN ('queued', 'held') ORDER BY number").all(numberOf(runId)) as Row[];

/** Queues the reading of these portals for a run; one the run already has is left as it is. */
export function queueReads(c: Change, runId: string, sites: Site[]): void {
  for (const site of sites) c.db.prepare("INSERT OR IGNORE INTO core_portal_reads (run, site, state) VALUES (?, ?, 'queued')").run(numberOf(runId), site);
}

/** Whether a portal of the run is still to be read. */
export const readsPending = (db: DatabaseSync, runId: string): boolean => open(db, runId).length > 0;

export function cancelReads(c: Change, runId: string, why: string): void {
  for (const r of open(c.db, runId)) move(c, r, "cancelled", "portal_read_cancelled", why);
}

/** Starts the leases of a resumed run's held reads afresh. */
export function renewReads(c: Change, runId: string): void {
  for (const r of open(c.db, runId)) if (r.state === "held") renew(c, r);
}

const overdue = (db: DatabaseSync, at: string): Row[] =>
  db.prepare("SELECT p.* FROM core_portal_reads p JOIN core_runs r ON r.number = p.run WHERE r.status = 'running' AND r.paused IS NULL AND p.state = 'held' AND p.expires_at <= ?").all(at) as Row[];

export const anyReadOverdue = (db: DatabaseSync, at: string): boolean => overdue(db, at).length > 0;

export function expireReads(c: Change): void {
  for (const r of overdue(c.db, c.at)) move({ ...c, who: "pipeline" }, r, "queued", "portal_read_expired", `${idOf(r.number)}: the lease of ${r.holder} ran out`);
}

/**
 * The portal read `holder` holds, or a queued one, which it then holds. Null when none waits,
 * when the holder works a job, or while an application is in the browser. One portal is read at
 * a time, in the one browser.
 */
export function claimRead(c: Change, holder: string): PortalRead | null {
  expireReads(c);
  const run = latestRun(c.db);
  if (run?.status !== "running" || run.paused) return null;
  const held = c.db.prepare("SELECT * FROM core_portal_reads WHERE state = 'held'").all() as Row[];
  const mine = held.find((r) => r.holder === holder && r.run === numberOf(run.id));
  if (mine) return renew(c, mine);
  if (held.length > 0) return null;
  if (c.db.prepare("SELECT 1 FROM core_tasks WHERE state = 'held' AND (holder = ? OR kind IN ('apply', 'route'))").get(holder)) return null;
  const next = open(c.db, run.id).find((r) => r.state === "queued");
  if (!next) return null;
  c.db.prepare("UPDATE core_portal_reads SET holder = ? WHERE number = ?").run(holder, next.number);
  move(c, next, "held", "portal_read_claimed", `${idOf(next.number)} claimed by ${holder}`);
  return renew(c, next);
}

/** The read a command is about, with its lease renewed; refused unless `holder` holds it and its run is running. */
export function heldRead(c: Change, taskId: string, holder: string): PortalRead {
  const number = /^read-(\d+)$/.exec(taskId)?.[1];
  const r = number ? (c.db.prepare("SELECT * FROM core_portal_reads WHERE number = ?").get(Number(number)) as Row | undefined) : undefined;
  if (!r) throw new Refusal(`There is no task ${taskId}.`);
  if (r.state === "held" && r.holder !== holder) throw new Refusal(`Task ${taskId} is held by ${r.holder}, not ${holder}.`);
  if (r.state !== "held") throw new Refusal(`Task ${taskId} is ${r.state} and no longer current. Ask next_task for one.`);
  const run = latestRun(c.db);
  if (run?.id !== `run-${r.run}` || run.status !== "running") throw new Refusal(`Run run-${r.run} is not running.`);
  return renew(c, r);
}

/** Closes a held read with what its holder reported. */
export function closeRead(c: Change, read: PortalRead, to: "done" | "blocked", reason: string): void {
  const r = c.db.prepare("SELECT * FROM core_portal_reads WHERE number = ?").get(Number(read.id.slice(5))) as Row;
  move(c, r, to, "portal_read_reported", `${read.id}: ${reason}`);
}

/** Who is reading a portal of a run now. */
export const readers = (db: DatabaseSync, runId: string): { site: Site; holder: string }[] =>
  open(db, runId)
    .filter((r) => r.state === "held")
    .map((r) => ({ site: r.site, holder: r.holder as string }));
