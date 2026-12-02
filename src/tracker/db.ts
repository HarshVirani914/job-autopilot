// The SQLite side: the otium.db file, its schema, opening it, and the row-level reads and
// writes every other tracker module builds on.

import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";

import { keyOf, normalize, today, type TrackerEntry } from "./entry.ts";

/** The tracker could not be opened or imported (a damaged database, an unreadable tracker.yml). */
export class TrackerError extends Error {}

/** The user data directory's database file. */
export const trackerDb = (dataDir: string): string => join(dataDir, "otium.db");

const SCHEMA = `
CREATE TABLE IF NOT EXISTS applications (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  key TEXT NOT NULL UNIQUE,
  company TEXT NOT NULL,
  role TEXT NOT NULL,
  folder TEXT NOT NULL DEFAULT '',
  source_url TEXT NOT NULL DEFAULT '',
  status TEXT NOT NULL,
  verdict TEXT NOT NULL DEFAULT '',
  date_added TEXT NOT NULL,
  date_status_changed TEXT NOT NULL,
  archived INTEGER NOT NULL DEFAULT 0,
  channel TEXT NOT NULL DEFAULT 'manual',
  notes TEXT NOT NULL DEFAULT ''
);
CREATE INDEX IF NOT EXISTS applications_folder ON applications (folder);
`;

type Row = Record<string, string | number>;

const fromRow = (r: Row): TrackerEntry => normalize({ ...r, archived: r["archived"] === 1 });

/** Opens (creating if needed) the database of a user data directory, WAL mode, schema applied. */
export function openDatabase(dataDir: string): DatabaseSync {
  try {
    mkdirSync(join(dataDir, "applications"), { recursive: true });
    const db = new DatabaseSync(trackerDb(dataDir));
    db.exec("PRAGMA busy_timeout = 10000; PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL;");
    db.exec(SCHEMA);
    return db;
  } catch (error) {
    throw new TrackerError(`Cannot open the tracker ${trackerDb(dataDir)}: ${error instanceof Error ? error.message : String(error)}`);
  }
}

/** One write transaction: BEGIN IMMEDIATE takes the lock first, so a read-modify-write cannot interleave with another process's. */
export function transaction<T>(db: DatabaseSync, work: () => T): T {
  db.exec("BEGIN IMMEDIATE");
  try {
    const result = work();
    db.exec("COMMIT");
    return result;
  } catch (error) {
    db.exec("ROLLBACK");
    throw error;
  }
}

export function selectAll(db: DatabaseSync, options: { all?: boolean } = {}): TrackerEntry[] {
  const where = options.all ? "" : "WHERE archived = 0";
  return (db.prepare(`SELECT * FROM applications ${where} ORDER BY date_added, id`).all() as Row[]).map(fromRow);
}

/** Every row, archived ones too, read on the caller's connection; the tracker's table must exist. */
export const trackerEntries = (db: DatabaseSync): TrackerEntry[] => selectAll(db, { all: true });

export function selectOne(db: DatabaseSync, company: string, role: string): TrackerEntry | undefined {
  const row = db.prepare("SELECT * FROM applications WHERE key = ?").get(keyOf(company, role)) as Row | undefined;
  return row ? fromRow(row) : undefined;
}

/** Writes a row in place (a row keeps its position when it changes), or adds it; `keep` leaves a row that is already there alone. */
export function writeRow(db: DatabaseSync, e: TrackerEntry, keep = false): void {
  const key = keyOf(e.company, e.role);
  const values = [e.company, e.role, e.folder, e.source_url, e.status, e.verdict, e.date_added || today(), e.date_status_changed || today(), e.archived ? 1 : 0, e.channel, e.notes];
  const exists = db.prepare("SELECT 1 FROM applications WHERE key = ?").get(key) !== undefined;
  if (exists && keep) return;
  if (exists) {
    db.prepare(
      "UPDATE applications SET company = ?, role = ?, folder = ?, source_url = ?, status = ?, verdict = ?, date_added = ?, date_status_changed = ?, archived = ?, channel = ?, notes = ? WHERE key = ?",
    ).run(...values, key);
    return;
  }
  db.prepare(
    "INSERT INTO applications (company, role, folder, source_url, status, verdict, date_added, date_status_changed, archived, channel, notes, key) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
  ).run(...values, key);
}

/** Writes the row of an application the autopilot submitted, on the caller's connection and in its transaction. */
export function recordSubmitted(db: DatabaseSync, application: { company: string; role: string; url: string; folder: string; verdict: string | null; note: string }): void {
  const { company, role, url, folder, verdict, note } = application;
  const prior = selectOne(db, company, role);
  writeRow(db, normalize({ ...(prior ?? { company, role }), status: "Submitted", folder, notes: note, source_url: url || (prior?.source_url ?? ""), channel: "autopilot", date_status_changed: today(), ...(verdict ? { verdict } : {}) }));
}

/** Statuses that say nothing was sent yet, so the user's own word replaces them. */
const UNSENT = ["Evaluated", "Skipped", "Drafting", "Queued", "NeedsYou"];

/**
 * Writes an application the user made themselves, on the caller's connection and in its
 * transaction. A row that already records something sent is left as it is.
 */
export function recordByHand(db: DatabaseSync, application: { company: string; role: string; url: string; status: string }): void {
  const { company, role, url, status } = application;
  const prior = selectOne(db, company, role);
  if (prior && !UNSENT.includes(prior.status)) return;
  writeRow(db, normalize({ ...(prior ?? { company, role }), status, source_url: url || (prior?.source_url ?? ""), channel: "manual", date_status_changed: today() }));
}

/** Writes the status and note the user set on an application they follow, on the caller's connection and in its transaction. */
export function recordFollowed(db: DatabaseSync, application: { company: string; role: string; url: string; status: string; notes: string; channel: string }): void {
  const { company, role, url, status, notes, channel } = application;
  const prior = selectOne(db, company, role);
  const changed = prior?.status === status ? prior.date_status_changed : today();
  writeRow(db, normalize({ ...(prior ?? { company, role, source_url: url, channel }), status, notes, date_status_changed: changed }));
}

export function markArchived(db: DatabaseSync, e: TrackerEntry, folder: string): void {
  db.prepare("UPDATE applications SET folder = ?, archived = 1 WHERE key = ?").run(folder, keyOf(e.company, e.role));
}

export function deleteRow(db: DatabaseSync, e: TrackerEntry): void {
  db.prepare("DELETE FROM applications WHERE key = ?").run(keyOf(e.company, e.role));
}
