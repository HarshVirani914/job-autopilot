// Whether each source is read and how its reads have gone: the user's switch, the failures in
// a row that pause it and what the last read gave. Owns the core_sources table. Which sources
// there are comes from the settings and the collected set, not from here.

import type { DatabaseSync } from "node:sqlite";
import { z } from "zod";

import { SOURCES } from "../discovery/posting.ts";
import { SITES, type Site } from "../pacing/config.ts";
import { appendEvent } from "./events.ts";
import type { Change } from "./runs.ts";
import { sourceKey } from "./sources/list.ts";
import type { Source } from "./sources/source.ts";

const FAILURES_TO_PAUSE = 3;

export const sourceStateShape = z.strictObject({
  /** The name set_source takes. */
  key: z.string(),
  system: z.enum([...SOURCES, ...SITES]),
  board: z.string(),
  kind: z.enum(["portal", "company_board", "agency_search", "collected"]),
  state: z.enum(["on", "off", "paused"]),
  /** Why it is paused. */
  why: z.string().nullable(),
  lastReadAt: z.string().nullable(),
  /** How many postings the last read gave. */
  postings: z.number().nullable(),
  /** Runs in a row in which it could not be read. */
  failures: z.number(),
  /** What went wrong in the last read. */
  error: z.string().nullable(),
  /** Whether the settings list it, so that remove_board can take it out. */
  removable: z.boolean(),
});
export type SourceState = z.infer<typeof sourceStateShape>;

type Row = { off: number; paused: string | null; failures: number; last_read_at: string | null; postings: number | null; error: string | null };

const NEVER: Row = { off: 0, paused: null, failures: 0, last_read_at: null, postings: null, error: null };

const rowOf = (db: DatabaseSync, key: string): Row => (db.prepare("SELECT * FROM core_sources WHERE key = ?").get(key) as Row | undefined) ?? NEVER;

const stateOf = (row: Row): SourceState["state"] => (row.off ? "off" : row.paused === null ? "on" : "paused");

function save(db: DatabaseSync, key: string, r: Row): void {
  db.prepare("INSERT OR REPLACE INTO core_sources (key, off, paused, failures, last_read_at, postings, error) VALUES (?, ?, ?, ?, ?, ?, ?)").run(key, r.off, r.paused, r.failures, r.last_read_at, r.postings, r.error);
}

/** A source as the list of sources names it, whatever reads it. */
export type SourceEntry = Pick<SourceState, "key" | "system" | "board" | "kind">;

export const entryOf = (source: Source): SourceEntry => ({
  key: sourceKey(source),
  system: source.system,
  board: source.board,
  kind: source.system === "bundesagentur" ? "agency_search" : source.origin === "collected" ? "collected" : "company_board",
});

export const portalEntry = (site: Site): SourceEntry => ({ key: site, system: site, board: site, kind: "portal" });

/** The state of one source, as the list of sources shows it; `stopped` says why a portal's pacing holds it back. */
export function sourceState(db: DatabaseSync, source: SourceEntry, listed: ReadonlySet<string>, stopped?: string): SourceState {
  const row = rowOf(db, source.key);
  const held = stopped !== undefined && !row.off;
  return {
    ...source,
    state: held ? "paused" : stateOf(row),
    why: held ? stopped : row.paused,
    lastReadAt: row.last_read_at,
    postings: row.postings,
    failures: row.failures,
    error: row.error,
    removable: (source.kind === "company_board" || source.kind === "collected") && listed.has(source.key),
  };
}

/** Whether a run reads the source: not when the user switched it off or its failures paused it. */
export const isRead = (db: DatabaseSync, key: string): boolean => stateOf(rowOf(db, key)) === "on";

/** Forgets a source's switch and health, for one that is no longer listed. */
export const forgetSource = (db: DatabaseSync, key: string): void => void db.prepare("DELETE FROM core_sources WHERE key = ?").run(key);

/** Records what a read gave, and pauses a source that has now failed too many runs in a row. A read that gave postings is no failure, even with an error. */
export function recordRead(c: Change, key: string, postings: number, error: string | null): void {
  const row = rowOf(c.db, key);
  const failures = error !== null && postings === 0 ? row.failures + 1 : 0;
  const pause = failures >= FAILURES_TO_PAUSE && row.paused === null;
  const paused = pause ? `failed ${failures} runs in a row: ${error}` : row.paused;
  save(c.db, key, { off: row.off, paused, failures, last_read_at: c.at, postings, error });
  if (pause) appendEvent(c.db, { subject: { kind: "source", id: key }, kind: "source_paused", who: c.who, reason: paused as string, change: { from: "on", to: "paused" }, at: c.at });
}

/** Switches a source on or off; switching it on also ends a pause and forgets its failures. */
export function switchSource(c: Change, key: string, on: boolean): void {
  const row = rowOf(c.db, key);
  const next: Row = on ? { ...row, off: 0, paused: null, failures: 0 } : { ...row, off: 1 };
  save(c.db, key, next);
  appendEvent(c.db, { subject: { kind: "source", id: key }, kind: "source_switched", who: c.who, reason: c.reason, change: { from: stateOf(row), to: stateOf(next) }, at: c.at });
}
