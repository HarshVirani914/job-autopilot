// What each run's sourcing has done: how far it is, the sources it read and every posting it
// saw with what became of it. A run's working state, not the ledger: a posting enters the
// ledger only when it is selected. Owns these tables.

import type { DatabaseSync } from "node:sqlite";
import { z } from "zod";

import { SOURCES, type Posting, type PostingSource } from "../discovery/posting.ts";
import type { ScoreBreakdown } from "../discovery/scoring.ts";
import type { ShareKind } from "../discovery/search.ts";
import { SITES } from "../pacing/config.ts";
import { Refusal } from "./refusal.ts";

const STATES = ["sourcing", "done", "batch_full", "out_of_time", "failed"] as const;
export type SourcingState = (typeof STATES)[number];

/**
 * filtered: a hard filter; known: the ledger has the role; merged: another source gave the
 * same job; scored: waiting for selection; selected: in the batch; left_out: ranked below it.
 */
export const OUTCOMES = ["filtered", "known", "merged", "scored", "selected", "left_out"] as const;
export type Outcome = (typeof OUTCOMES)[number];

export const sourcingShape = z.strictObject({
  state: z.enum(STATES),
  /** Whether the collected set was fresh enough to use: fresh, missing, invalid or stale. */
  collection: z.string().nullable(),
  sources: z.number(),
  read: z.number(),
  errors: z.array(z.strictObject({ system: z.string(), board: z.string(), error: z.string() })),
  found: z.number(),
  filtered: z.number(),
  known: z.number(),
  merged: z.number(),
  scored: z.number(),
  selected: z.number(),
  leftOut: z.number(),
  /** Why sourcing failed. */
  error: z.string().nullable(),
  startedAt: z.string(),
  finishedAt: z.string().nullable(),
});
export type Sourcing = z.infer<typeof sourcingShape>;

export const postingEntryShape = z.strictObject({
  id: z.string(),
  source: z.enum([...SOURCES, ...SITES]),
  board: z.string(),
  company: z.string(),
  title: z.string(),
  location: z.string(),
  url: z.string(),
  outcome: z.enum(OUTCOMES),
  reason: z.string().nullable(),
  score: z.number().nullable(),
  /** The ledger entry the posting became, or repeats. */
  jobId: z.string().nullable(),
});
export type PostingEntry = z.infer<typeof postingEntryShape>;

const numberOf = (runId: string): number => Number(runId.slice(4));

export function sourcingState(db: DatabaseSync, runId: string): SourcingState | null {
  const row = db.prepare("SELECT state FROM core_sourcing WHERE run = ?").get(numberOf(runId)) as { state: SourcingState } | undefined;
  return row?.state ?? null;
}

/** Records that a run's sourcing is under way; a resumed one keeps what it did. Earlier runs keep only the postings of their batches, except the last, whose details the new run reuses. */
export function beginSourcing(db: DatabaseSync, runId: string, sources: number, collection: string | null, quota: ReadonlyMap<ShareKind, number>, at: string): void {
  db.prepare("DELETE FROM core_postings WHERE run < ? AND outcome <> 'selected'").run(numberOf(runId) - 1);
  db.prepare(
    `INSERT INTO core_sourcing (run, state, sources, collection, quota, started_at) VALUES (?, 'sourcing', ?, ?, ?, ?)
     ON CONFLICT (run) DO UPDATE SET sources = excluded.sources, collection = excluded.collection, quota = excluded.quota`,
  ).run(numberOf(runId), sources, collection, JSON.stringify([...quota]), at);
}

/** The slots each kind of source has in a run's batch. */
export function quotaOf(db: DatabaseSync, runId: string): Map<ShareKind, number> {
  const row = db.prepare("SELECT quota FROM core_sourcing WHERE run = ?").get(numberOf(runId)) as { quota: string } | undefined;
  return new Map(row ? (JSON.parse(row.quota) as [ShareKind, number][]) : []);
}

export function endSourcing(db: DatabaseSync, runId: string, state: SourcingState, error: string | null, at: string): void {
  db.prepare(
    `INSERT INTO core_sourcing (run, state, sources, error, started_at, finished_at) VALUES (?, ?, 0, ?, ?, ?)
     ON CONFLICT (run) DO UPDATE SET state = excluded.state, error = excluded.error, finished_at = excluded.finished_at`,
  ).run(numberOf(runId), state, error, at, at);
}

/** Forgets that a run's sourcing failed, so that it is tried again. */
export function retryFailedSourcing(db: DatabaseSync, runId: string): void {
  db.prepare("DELETE FROM core_sourcing WHERE run = ? AND state = 'failed'").run(numberOf(runId));
}

export function sourcesRead(db: DatabaseSync, runId: string): Set<string> {
  const rows = db.prepare("SELECT key FROM core_sources_read WHERE run = ?").all(numberOf(runId)) as { key: string }[];
  return new Set(rows.map((r) => r.key));
}

export function markSourceRead(db: DatabaseSync, runId: string, source: { key: string; system: string; board: string; error: string | null }): void {
  db.prepare("INSERT INTO core_sources_read (run, key, system, board, error) VALUES (?, ?, ?, ?, ?)").run(numberOf(runId), source.key, source.system, source.board, source.error);
}

export interface Kept {
  posting: Posting;
  outcome: Outcome;
  reason?: string;
  breakdown?: ScoreBreakdown;
  jobId?: string;
}

export function keepPosting(db: DatabaseSync, runId: string, k: Kept): void {
  db.prepare("INSERT INTO core_postings (run, id, merge_key, outcome, reason, score, job, posting, breakdown) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)").run(
    numberOf(runId),
    k.posting.id,
    k.posting.mergeKey,
    k.outcome,
    k.reason ?? null,
    k.breakdown?.total ?? null,
    k.jobId ? Number(k.jobId.slice(4)) : null,
    JSON.stringify(k.posting),
    k.breakdown ? JSON.stringify(k.breakdown) : null,
  );
}

export function decidePosting(db: DatabaseSync, runId: string, id: string, outcome: Outcome, reason: string | null, jobId: string | null): void {
  db.prepare("UPDATE core_postings SET outcome = ?, reason = ?, job = ? WHERE run = ? AND id = ?").run(outcome, reason, jobId ? Number(jobId.slice(4)) : null, numberOf(runId), id);
}

export const hasPosting = (db: DatabaseSync, runId: string, id: string): boolean =>
  db.prepare("SELECT 1 FROM core_postings WHERE run = ? AND id = ?").get(numberOf(runId), id) !== undefined;

/** The posting of a run that others with this key merge into. */
export function mergedInto(db: DatabaseSync, runId: string, mergeKey: string): Posting | undefined {
  const row = db.prepare("SELECT posting FROM core_postings WHERE run = ? AND merge_key = ? AND outcome <> 'merged'").get(numberOf(runId), mergeKey) as { posting: string } | undefined;
  return row ? (JSON.parse(row.posting) as Posting) : undefined;
}

/** A posting as any run last kept it, for its first-seen time and its detail. */
export function storedPosting(db: DatabaseSync, id: string): Posting | undefined {
  const row = db.prepare("SELECT posting FROM core_postings WHERE id = ? ORDER BY run DESC LIMIT 1").get(id) as { posting: string } | undefined;
  return row ? (JSON.parse(row.posting) as Posting) : undefined;
}

/** The posting a job of a run's batch was selected from, with its score; refused when the run did not select it. */
export function postingOfJob(db: DatabaseSync, runId: string, jobId: string): { posting: Posting; score: number | null; breakdown: ScoreBreakdown | null } {
  const row = db.prepare("SELECT posting, score, breakdown FROM core_postings WHERE run = ? AND job = ? AND outcome = 'selected'").get(numberOf(runId), Number(jobId.slice(4))) as { posting: string; score: number | null; breakdown: string | null } | undefined;
  if (!row) throw new Refusal(`${runId} has no posting for ${jobId}.`);
  return { posting: JSON.parse(row.posting) as Posting, score: row.score, breakdown: row.breakdown ? (JSON.parse(row.breakdown) as ScoreBreakdown) : null };
}

/** The slots of a run's batch that are taken: a job dropped as closed, a repeat or with no way to apply frees its slot. */
export const selectedCount = (db: DatabaseSync, runId: string): number =>
  Number(
    (
      db
        .prepare("SELECT COUNT(*) AS n FROM core_postings p LEFT JOIN core_jobs j ON j.number = p.job WHERE p.run = ? AND p.outcome = 'selected' AND COALESCE(j.state, '') <> 'closed' AND COALESCE(j.cause, '') NOT IN ('no_way_to_apply', 'duplicate')")
        .get(numberOf(runId)) as { n: number }
    ).n,
  );

/** How many postings of a run have one of these outcomes, by source. A dropped job's slot is not taken. */
export function countBySource(db: DatabaseSync, runId: string, outcomes: Outcome[]): { source: PostingSource; n: number }[] {
  return db
    .prepare(
      `SELECT json_extract(p.posting, '$.source') AS source, COUNT(*) AS n FROM core_postings p LEFT JOIN core_jobs j ON j.number = p.job
       WHERE p.run = ? AND p.outcome IN (${outcomes.map(() => "?").join(", ")}) AND COALESCE(j.state, '') <> 'closed' GROUP BY 1`,
    )
    .all(numberOf(runId), ...outcomes) as { source: PostingSource; n: number }[];
}

export interface Waiting {
  id: string;
  posting: Posting;
  postedAt: string | null;
  score: number;
  breakdown: ScoreBreakdown;
}

/** The scored postings of a run that selection has not decided, or with `leftOut` those it left out. */
export function waiting(db: DatabaseSync, runId: string, outcome: "scored" | "left_out" = "scored"): Waiting[] {
  const rows = db.prepare("SELECT id, score, posting, breakdown FROM core_postings WHERE run = ? AND outcome = ?").all(numberOf(runId), outcome) as { id: string; score: number; posting: string; breakdown: string }[];
  return rows.map((r) => {
    const posting = JSON.parse(r.posting) as Posting;
    return { id: r.id, posting, postedAt: posting.postedAt, score: r.score, breakdown: JSON.parse(r.breakdown) as ScoreBreakdown };
  });
}

type Row = { id: string; outcome: Outcome; reason: string | null; score: number | null; job: number | null; posting: string };

/** A run's postings in the order they were seen, all or those with one outcome. */
export function postingEntries(db: DatabaseSync, runId: string, outcome?: Outcome): PostingEntry[] {
  const rows = db
    .prepare("SELECT id, outcome, reason, score, job, posting FROM core_postings WHERE run = ? AND outcome = COALESCE(?, outcome) ORDER BY rowid")
    .all(numberOf(runId), outcome ?? null) as Row[];
  return rows.map((r) => {
    const { source, board, company, title, location, applyUrl } = JSON.parse(r.posting) as Posting;
    return postingEntryShape.parse({ id: r.id, source, board, company, title, location, url: applyUrl, outcome: r.outcome, reason: r.reason, score: r.score, jobId: r.job === null ? null : `job-${r.job}` });
  });
}

/** Where a run's sourcing stands, or null before it began. */
export function sourcingOf(db: DatabaseSync, runId: string): Sourcing | null {
  const run = numberOf(runId);
  const row = db.prepare("SELECT * FROM core_sourcing WHERE run = ?").get(run) as Record<string, string | number | null> | undefined;
  if (!row) return null;
  const counts = new Map(
    (db.prepare("SELECT outcome, COUNT(*) AS n FROM core_postings WHERE run = ? GROUP BY outcome").all(run) as { outcome: Outcome; n: number }[]).map((c) => [c.outcome, Number(c.n)]),
  );
  const of = (o: Outcome): number => counts.get(o) ?? 0;
  const count = (sql: string): number => Number((db.prepare(sql).get(run) as { n: number }).n);
  return sourcingShape.parse({
    state: row["state"],
    collection: row["collection"],
    sources: row["sources"],
    read: count("SELECT COUNT(*) AS n FROM core_sources_read WHERE run = ?"),
    errors: db.prepare("SELECT system, board, error FROM core_sources_read WHERE run = ? AND error IS NOT NULL ORDER BY rowid").all(run).map((e) => ({ ...e })),
    found: count("SELECT COUNT(*) AS n FROM core_postings WHERE run = ?"),
    filtered: of("filtered"),
    known: of("known"),
    merged: of("merged"),
    scored: count("SELECT COUNT(*) AS n FROM core_postings WHERE run = ? AND score IS NOT NULL"),
    selected: of("selected"),
    leftOut: of("left_out"),
    error: row["error"],
    startedAt: row["started_at"],
    finishedAt: row["finished_at"],
  });
}
