// A job's way through the pipeline: its stages, its side states, the one table of allowed
// moves, what each stage took in and produced, and the user's skip, retry, drop and hand
// back. Every move changes the job, its ledger status and the event log together. Owns the
// job tables; it does none of a stage's work.

import type { DatabaseSync } from "node:sqlite";
import { z } from "zod";

import { recordByHand, type TrackerStatus } from "../tracker/tracker.ts";
import { answerShape, attemptOf, proofShape } from "./attempts.ts";
import { eventShape, eventsOf, appendEvent } from "./events.ts";
import { addFromSource, jobShape, ledgerJob, setChannel, setStatus, type Name } from "./ledger.ts";
import { Refusal } from "./refusal.ts";
import type { Change } from "./runs.ts";
import { syncTask } from "./tasks.ts";

/** The stages in order; a job's state is the last one it reached. */
export const STAGES = ["sourced", "scored", "selected", "checked_open", "tailored", "gated", "staged", "applying", "applied"] as const;
export type Stage = (typeof STAGES)[number];
export const SIDE_STATES = ["needs_you", "retrying", "closed", "skipped"] as const;
type SideState = (typeof SIDE_STATES)[number];
const STATES = [...STAGES, ...SIDE_STATES] as const;
export type State = (typeof STATES)[number];

/**
 * Every allowed move. A job that waits (needs you, retrying) may also go back to the stage
 * where it stopped, and only there. Applied, closed and skipped are final. A job goes back
 * from applying to staged when an attempt is abandoned before anything was sent.
 */
const MOVES: Readonly<Record<State, readonly State[]>> = {
  sourced: ["scored", ...SIDE_STATES],
  scored: ["selected", ...SIDE_STATES],
  selected: ["checked_open", ...SIDE_STATES],
  checked_open: ["tailored", ...SIDE_STATES],
  tailored: ["gated", ...SIDE_STATES],
  gated: ["staged", ...SIDE_STATES],
  staged: ["applying", ...SIDE_STATES],
  applying: ["applied", "staged", ...SIDE_STATES],
  applied: [],
  needs_you: ["retrying", "closed", "skipped"],
  retrying: ["needs_you", "closed", "skipped"],
  closed: [],
  skipped: [],
};

export const DROP_CAUSES = ["other", "already_applied", "posting_closed", "no_way_to_apply", "duplicate"] as const;
export type DropCause = (typeof DROP_CAUSES)[number];

const progressShape = z.strictObject({
  state: z.enum(STATES),
  /** The stage a job that left the stages was at. */
  stoppedAt: z.enum(STAGES).nullable(),
  /** Why it left them, or what it waits for. */
  why: z.string().nullable(),
  cause: z.enum(DROP_CAUSES).nullable(),
  /** asked: the job waits for the user's yes; given: they said it, and are not asked again. */
  approval: z.enum(["asked", "given"]).nullable(),
});
type Progress = z.infer<typeof progressShape>;

const passShape = z.strictObject({ stage: z.enum(STAGES), tookIn: z.record(z.string(), z.unknown()), produced: z.record(z.string(), z.unknown()), at: z.string() });

export const recordShape = z.strictObject({
  job: jobShape,
  /** Null for a ledger entry that never entered the stages, such as an application made by hand. */
  progress: progressShape.nullable(),
  stages: z.array(passShape),
  /** What applying to it recorded; null before an application was written. */
  application: z.strictObject({ submitClickedAt: z.string().nullable(), proof: proofShape.nullable(), answers: z.array(answerShape) }).nullable(),
  events: z.array(eventShape),
});
export type JobRecord = z.infer<typeof recordShape>;

export interface Pass {
  tookIn?: Record<string, unknown>;
  produced?: Record<string, unknown>;
}

type Row = { state: State; stopped_at: Stage | null; why: string | null; cause: DropCause | null; approval: Progress["approval"] };

const numberOf = (id: string): number => Number(id.slice(4));

function progressOf(db: DatabaseSync, id: string): Progress | null {
  const row = db.prepare("SELECT state, stopped_at, why, cause, approval FROM core_jobs WHERE number = ?").get(numberOf(id)) as Row | undefined;
  return row ? { state: row.state, stoppedAt: row.stopped_at, why: row.why, cause: row.cause, approval: row.approval } : null;
}

/** A job's ledger entry, where it stands, every stage it passed and every event on it; refused for an unknown id. */
export function jobRecord(db: DatabaseSync, id: string): JobRecord {
  const job = ledgerJob(db, id);
  const rows = db.prepare("SELECT stage, took_in, produced, at FROM core_job_passes WHERE number = ? ORDER BY id").all(numberOf(id)) as Record<string, string>[];
  const stages = rows.map((r) => passShape.parse({ stage: r["stage"], tookIn: JSON.parse(r["took_in"] as string), produced: JSON.parse(r["produced"] as string), at: r["at"] }));
  const written = db.prepare("SELECT 1 FROM core_applications WHERE job = ?").get(numberOf(id)) !== undefined;
  const { submitClickedAt, proof, answers } = attemptOf(db, id);
  return { job, progress: progressOf(db, id), stages, application: written ? { submitClickedAt, proof, answers } : null, events: eventsOf(db, { kind: "job", id }) };
}

/** Where a job in the pipeline stands; refused for an unknown id or an entry outside it. */
function standing(db: DatabaseSync, id: string): Progress {
  const job = ledgerJob(db, id);
  const progress = progressOf(db, id);
  if (!progress) throw new Refusal(`Job ${id} is not in the pipeline: the ledger has it as ${job.status}.`);
  return progress;
}

function ledgerStatus(state: State, stoppedAt: Stage | null): TrackerStatus {
  if (state === "needs_you") return "NeedsYou";
  if (state === "closed" || state === "skipped") return "Skipped";
  const stage = state === "retrying" ? (stoppedAt as Stage) : state;
  if (stage === "applied") return "Submitted";
  return STAGES.indexOf(stage) < STAGES.indexOf("tailored") ? "Evaluated" : "Drafting";
}

interface Move {
  kind: string;
  why?: string;
  cause?: DropCause;
  /** The ledger status, where the new state does not say it. */
  status?: TrackerStatus;
}

function record(c: Change, id: string, kind: string, from: State | null, to: State): void {
  appendEvent(c.db, { subject: { kind: "job", id }, kind, who: c.who, reason: c.reason, change: { from, to }, at: c.at });
}

/** The one way a job changes state; refused when the table does not allow the move. */
function move(c: Change, id: string, to: State, m: Move): void {
  const from = standing(c.db, id);
  const resumes = (from.state === "needs_you" || from.state === "retrying") && to === from.stoppedAt;
  if (!resumes && !MOVES[from.state].includes(to)) throw new Refusal(`Job ${id} is ${from.state}; it cannot become ${to}.`);
  const left = (SIDE_STATES as readonly State[]).includes(to);
  const stoppedAt = left ? (from.stoppedAt ?? (from.state as Stage)) : null;
  c.db
    .prepare("UPDATE core_jobs SET state = ?, stopped_at = ?, why = ?, cause = ?, retry_at = NULL WHERE number = ?")
    .run(to, stoppedAt, left ? (m.why ?? c.reason) : null, m.cause ?? null, numberOf(id));
  record(c, id, m.kind, from.state, to);
  setStatus(c, id, m.status ?? ledgerStatus(to, stoppedAt));
  syncTask(c, id);
}

function addPass(c: Change, id: string, stage: Stage, pass: Pass): void {
  c.db
    .prepare("INSERT INTO core_job_passes (number, stage, took_in, produced, at) VALUES (?, ?, ?, ?, ?)")
    .run(numberOf(id), stage, JSON.stringify(pass.tookIn ?? {}), JSON.stringify(pass.produced ?? {}), c.at);
}

/** Takes a sourced posting into the ledger and the first stage; refused when the ledger has the role. */
export function addSourced(c: Change, role: Name, pass: Pass): string {
  const id = addFromSource(c, role, ledgerStatus("sourced", null));
  c.db.prepare("INSERT INTO core_jobs (number, state) VALUES (?, 'sourced')").run(numberOf(id));
  record(c, id, "job_moved", null, "sourced");
  addPass(c, id, "sourced", pass);
  return id;
}

/** Records that a job reached its next stage, with what the work took in and produced. */
export function advance(c: Change, id: string, to: Stage, pass: Pass): void {
  move(c, id, to, { kind: "job_moved" });
  addPass(c, id, to, pass);
}

/** Records when the posting of a job was last known to take applications. */
export function markOpen(c: Change, id: string, at: string): void {
  c.db.prepare("UPDATE core_jobs SET open_at = ? WHERE number = ?").run(at, numberOf(id));
}

/** Puts a job whose attempt ended before anything was sent back to staged, with nothing recorded as passed. */
export function backToStaged(c: Change, id: string): void {
  move(c, id, "staged", { kind: "job_moved" });
}

/** Sets a job aside until the user acts or its cause is fixed; `why` says what it waits for. */
export function park(c: Change, id: string, as: "needs_you" | "retrying", why: string): void {
  move(c, id, as, { kind: "job_parked", why });
}

/**
 * Parks a job whose work at a stage failed, counting the failure against that stage.
 * `retryAt` gives, for the count so far, when the pipeline tries again by itself, or null
 * when it no longer does.
 */
export function parkFailed(c: Change, id: string, why: (failures: number) => string, retryAt: (failures: number) => string | null): void {
  const { state, stoppedAt } = standing(c.db, id);
  const stage = stoppedAt ?? (state as Stage);
  const row = c.db.prepare("SELECT failures, failed_at FROM core_jobs WHERE number = ?").get(numberOf(id)) as { failures: number; failed_at: string | null };
  const failures = (row.failed_at === stage ? row.failures : 0) + 1;
  const reason = why(failures);
  park({ ...c, reason }, id, "retrying", reason);
  c.db.prepare("UPDATE core_jobs SET failures = ?, failed_at = ?, retry_at = ? WHERE number = ?").run(failures, stage, retryAt(failures), numberOf(id));
}

/** Sets a job aside until the user says yes to it; `why` says what they are asked to approve. */
export function askApproval(c: Change, id: string, why: string): void {
  move(c, id, "needs_you", { kind: "approval_asked", why });
  setApproval(c, id, "asked");
}

function setApproval(c: Change, id: string, approval: Progress["approval"]): void {
  c.db.prepare("UPDATE core_jobs SET approval = ? WHERE number = ?").run(approval, numberOf(id));
}

/** How long an edit of a job's letter holds the job; a build that takes longer is dead. */
const EDIT_MS = 15 * 60_000;

const editing = (c: Change, id: string): boolean =>
  c.db.prepare("SELECT 1 FROM core_edits WHERE job = ? AND started_at > ?").get(numberOf(id), new Date(Date.parse(c.at) - EDIT_MS).toISOString()) !== undefined;

/** Holds a job while its letter is rewritten, so that it is not approved half written; refused while it is held. */
export function editStarted(c: Change, id: string): void {
  if (editing(c, id)) throw new Refusal(`The letter of ${id} is being edited. Wait for it to finish.`);
  c.db.prepare("INSERT OR REPLACE INTO core_edits (job, started_at) VALUES (?, ?)").run(numberOf(id), c.at);
}

/** The user's yes to a job that waits for it: it goes on from the stage where it stopped, and is not asked about again. */
export function approveJob(c: Change, id: string): void {
  const { state, stoppedAt, approval } = standing(c.db, id);
  if (state !== "needs_you" || approval !== "asked") throw new Refusal(`Job ${id} is ${state} and does not wait for your approval.`);
  if (editing(c, id)) throw new Refusal(`The letter of ${id} is being edited. Wait for it to finish.`);
  setApproval(c, id, "given");
  move(c, id, stoppedAt as Stage, { kind: "job_approved" });
}

export function skipJob(c: Change, id: string): void {
  move(c, id, "skipped", { kind: "job_skipped" });
}

/**
 * Ends a job for the reason given. A closed posting ends as closed. A role already applied
 * to is Applied in the ledger and the tracker, so that nothing works on it again.
 */
export function dropJob(c: Change, id: string, cause: DropCause): void {
  const applied = cause === "already_applied";
  move(c, id, cause === "posting_closed" ? "closed" : "skipped", { kind: "job_dropped", cause, ...(applied ? { status: "Applied" as const } : {}) });
  if (!applied) return;
  setChannel(c.db, id, "manual");
  const { company, role, url } = ledgerJob(c.db, id);
  recordByHand(c.db, { company, role, url, status: "Applied" });
}

function resume(c: Change, id: string, from: SideState, kind: string, refused: string): void {
  const { state, stoppedAt } = standing(c.db, id);
  if (state !== from) throw new Refusal(`Job ${id} is ${state}, ${refused}`);
  move(c, id, stoppedAt as Stage, { kind });
}

/** Sends a retrying job on from the stage where it stopped, keeping count of its failures there. */
export function retryAgain(c: Change, id: string): void {
  resume(c, id, "retrying", "job_retried", "not retrying. Only a retrying job is retried.");
}

/** Sends a retrying job on as if it had never failed: the user asked, or what it waited for is fixed. */
export function retryJob(c: Change, id: string): void {
  retryAgain(c, id);
  c.db.prepare("UPDATE core_jobs SET failures = 0 WHERE number = ?").run(numberOf(id));
}

/** Gives a job that needed the user back to the pipeline, at the stage where it stopped. A job waiting for approval is approved instead. */
export function handBackJob(c: Change, id: string): void {
  const { state, approval } = standing(c.db, id);
  if (state === "needs_you" && approval === "asked") throw new Refusal(`Job ${id} waits for your approval. Approve or skip it.`);
  resume(c, id, "needs_you", "job_handed_back", "not waiting for you. Only a job that needs you is handed back.");
}

export const waitingShape = z.strictObject({ job: jobShape, stoppedAt: z.enum(STAGES), why: z.string(), approval: progressShape.shape.approval });

/** The jobs that wait for the user, the oldest first. */
export function jobsWaiting(db: DatabaseSync): z.infer<typeof waitingShape>[] {
  const rows = db.prepare("SELECT number, stopped_at, why, approval FROM core_jobs WHERE state = 'needs_you' ORDER BY number").all() as (Row & { number: number })[];
  return rows.map((r) => waitingShape.parse({ job: ledgerJob(db, `job-${r.number}`), stoppedAt: r.stopped_at, why: r.why, approval: r.approval }));
}
