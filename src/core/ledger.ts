// The ledger: one entry per role the user has been in touch with, the names it has been seen
// under, and the import of the old stores into it. A role is the same by its posting's URL, or
// by company and role as discovery matches them. Owns the ledger tables and their events; it
// reads no old store itself.

import type { DatabaseSync } from "node:sqlite";
import { z } from "zod";

import { normaliseCompany, sameRole } from "../discovery/dedupe.ts";
import { keyOf, recordByHand, sameCompany, TRACKER_STATUSES, type TrackerStatus } from "../tracker/tracker.ts";
import { appendEvent } from "./events.ts";
import { OLD_STORES, type OldRow, type OldStore, type Reading } from "./old-stores.ts";
import { Refusal } from "./refusal.ts";
import type { Change } from "./runs.ts";

const SOURCES = [...OLD_STORES, "manual", "sourcing"] as const;
type Source = (typeof SOURCES)[number];

const nameShape = z.strictObject({ source: z.enum(SOURCES), ref: z.string(), company: z.string(), role: z.string(), url: z.string() });

export const jobShape = z.strictObject({
  id: z.string(),
  company: z.string(),
  role: z.string(),
  url: z.string(),
  status: z.enum(TRACKER_STATUSES),
  /** Every row this entry stands for, as each store named it. */
  origins: z.array(nameShape),
  addedAt: z.string(),
  updatedAt: z.string(),
});
export type LedgerJob = z.infer<typeof jobShape>;

export const importShape = z.strictObject({ source: z.enum(OLD_STORES), read: z.number(), stored: z.number(), replaced: z.boolean() });

export const reportShape = importShape.extend({ found: z.boolean(), unstored: z.array(z.strictObject({ ref: z.string(), why: z.string() })) });

/** The title similarity at which two roles at one company count as the same. */
const SIMILARITY = 0.75;

type Row = { number: number; company: string; role: string; url: string; status: TrackerStatus; added_at: string; updated_at: string };
type NameRow = { number: number; source: Source; ref: string; company: string; role: string; url: string };
export type Name = { company: string; role: string; url: string };

const idOf = (number: number): string => `job-${number}`;

function namesOf(db: DatabaseSync): NameRow[] {
  return db.prepare("SELECT * FROM core_ledger_names ORDER BY rowid").all() as NameRow[];
}

// Old rows hold placeholders in the URL column, which many unrelated roles share.
const isPostingUrl = (url: string): boolean => /^https?:\/\/\S+$/i.test(url);

/** The entry `role` repeats, if any: an exact URL or name wins over a near one. */
function matching(names: NameRow[], role: Name): number | undefined {
  const key = keyOf(role.company, role.role);
  const company = normaliseCompany(role.company);
  return (
    names.find((n) => isPostingUrl(role.url) && n.url === role.url) ??
    names.find((n) => keyOf(n.company, n.role) === key) ??
    names.find((n) => sameCompany(normaliseCompany(n.company), company) && sameRole(n.role, role.role, SIMILARITY))
  )?.number;
}

function toJob(row: Row, names: NameRow[]): LedgerJob {
  return {
    id: idOf(row.number),
    company: row.company,
    role: row.role,
    url: row.url,
    status: row.status,
    origins: names.filter((n) => n.number === row.number).map(({ source, ref, company, role, url }) => ({ source, ref, company, role, url })),
    addedAt: row.added_at,
    updatedAt: row.updated_at,
  };
}

/** Every entry, oldest first. */
export function ledgerJobs(db: DatabaseSync): LedgerJob[] {
  const names = namesOf(db);
  return (db.prepare("SELECT * FROM core_ledger ORDER BY number").all() as Row[]).map((row) => toJob(row, names));
}

/** One entry; refused when the ledger has none of that id. */
export function ledgerJob(db: DatabaseSync, id: string): LedgerJob {
  const number = /^job-(\d+)$/.exec(id)?.[1];
  const row = number ? (db.prepare("SELECT * FROM core_ledger WHERE number = ?").get(Number(number)) as Row | undefined) : undefined;
  if (!row) throw new Refusal(`There is no job ${id} in the ledger.`);
  return toJob(row, db.prepare("SELECT * FROM core_ledger_names WHERE number = ? ORDER BY rowid").all(row.number) as NameRow[]);
}

/** The entry a posting repeats, so that nothing is spent on it again; undefined for a role new to the ledger. */
export function findInLedger(db: DatabaseSync, role: Name): LedgerJob | undefined {
  const number = matching(namesOf(db), role);
  return number === undefined ? undefined : ledgerJob(db, idOf(number));
}

/** findInLedger for many postings: reads the ledger once, so what is added afterwards is not seen. */
export function ledgerMatcher(db: DatabaseSync): (role: Name) => LedgerJob | undefined {
  const names = namesOf(db);
  return (role) => {
    const number = matching(names, role);
    return number === undefined ? undefined : ledgerJob(db, idOf(number));
  };
}

function event(c: Change, number: number, kind: string, from: string | null, to: string): void {
  appendEvent(c.db, { subject: { kind: "job", id: idOf(number) }, kind, who: c.who, reason: c.reason, change: { from, to }, at: c.at });
}

function addEntry(c: Change, role: Name, status: TrackerStatus): number {
  const { lastInsertRowid } = c.db
    .prepare("INSERT INTO core_ledger (company, role, url, status, added_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)")
    .run(role.company, role.role, role.url, status, c.at, c.at);
  const number = Number(lastInsertRowid);
  event(c, number, "job_added", null, status);
  return number;
}

function addName(c: Change, number: number, source: Source, ref: string, name: Name): void {
  c.db
    .prepare("INSERT INTO core_ledger_names (source, ref, number, company, role, url) VALUES (?, ?, ?, ?, ?, ?)")
    .run(source, ref, number, name.company, name.role, name.url);
}

export interface ByHand {
  company: string;
  role: string;
  url: string;
  status: TrackerStatus;
}

/**
 * Adds an application the user made themselves; refused when the ledger has the role. It is
 * written to the tracker as well, which is what runs of the current pipeline skip by.
 */
export function addByHand(c: Change, application: ByHand): LedgerJob {
  const number = addNew(c, application, application.status);
  addName(c, number, "manual", keyOf(application.company, application.role), application);
  recordByHand(c.db, application);
  return ledgerJob(c.db, idOf(number));
}

/** Adds the entry of a posting a run sourced and returns its id; refused when the ledger has the role. */
export function addFromSource(c: Change, role: Name, status: TrackerStatus): string {
  const number = addNew(c, role, status);
  addName(c, number, "sourcing", idOf(number), role);
  return idOf(number);
}

function addNew(c: Change, role: Name, status: TrackerStatus): number {
  const known = findInLedger(c.db, role);
  if (known) throw new Refusal(`The ledger already has this role as ${known.id}: ${known.role} at ${known.company} (${known.status}).`);
  return addEntry(c, role, status);
}

/** Sets an entry's status, with an event when it changes. */
export function setStatus(c: Change, id: string, status: TrackerStatus): void {
  const job = ledgerJob(c.db, id);
  if (job.status === status) return;
  const number = Number(id.slice(4));
  c.db.prepare("UPDATE core_ledger SET status = ?, updated_at = ? WHERE number = ?").run(status, c.at, number);
  event(c, number, "job_status_changed", job.status, status);
}

const RANK = (status: TrackerStatus): number => ["Queued", "NeedsYou", "Submitted"].indexOf(status);

/**
 * The status an entry takes from the rows just read. The tracker is the user's own word: the
 * row changed last wins. Run history only speaks for entries that nothing else knows.
 */
function statusFrom(job: LedgerJob, rows: Map<string, OldRow>): TrackerStatus {
  const read = (source: OldStore) => job.origins.filter((o) => o.source === source).flatMap((o) => rows.get(`${source} ${o.ref}`) ?? []);
  const tracked = read("tracker").sort((a, b) => a.changed.localeCompare(b.changed) || a.ref.localeCompare(b.ref));
  if (tracked.length > 0) return (tracked.at(-1) as OldRow).status;
  if (job.origins.some((o) => o.source !== "run_history")) return job.status;
  const ran = read("run_history").sort((a, b) => RANK(a.status) - RANK(b.status));
  return ran.at(-1)?.status ?? job.status;
}

/** Records whether a store's rows are all in the ledger, with an event when that changes. */
function mark(c: Change, source: OldStore, read: number, stored: number, replaced: boolean): void {
  const before = c.db.prepare("SELECT replaced_at FROM core_imports WHERE source = ?").get(source) as { replaced_at: string | null } | undefined;
  const replacedAt = replaced ? (before?.replaced_at ?? c.at) : null;
  c.db
    .prepare(
      `INSERT INTO core_imports (source, read, stored, replaced_at) VALUES (?, ?, ?, ?)
       ON CONFLICT (source) DO UPDATE SET read = excluded.read, stored = excluded.stored, replaced_at = excluded.replaced_at`,
    )
    .run(source, read, stored, replacedAt);
  const was = before?.replaced_at != null;
  if (was === replaced) return;
  const [from, to] = replaced ? ["in use", "replaced"] : ["replaced", "in use"];
  appendEvent(c.db, { subject: { kind: "source", id: source }, kind: replaced ? "source_replaced" : "source_in_use", who: c.who, reason: c.reason, change: { from, to }, at: c.at });
}

/** Where each store stands after its latest import. */
export function imports(db: DatabaseSync): z.infer<typeof importShape>[] {
  const rows = db.prepare("SELECT * FROM core_imports ORDER BY source").all() as { source: OldStore; read: number; stored: number; replaced_at: string | null }[];
  return rows.map((r) => ({ source: r.source, read: r.read, stored: r.stored, replaced: r.replaced_at !== null }));
}

/**
 * Takes the rows of the old stores into the ledger. A row already taken in stays with its entry,
 * so importing again adds nothing. A store counts as replaced only when it was found and every
 * row read is in the ledger.
 */
export function importOldStores(c: Change, readings: Reading[]): z.infer<typeof reportShape>[] {
  const names = namesOf(c.db);
  const rows = new Map<string, OldRow>();
  const touched = new Set<number>();
  for (const { source, rows: read } of readings) {
    for (const row of read) {
      rows.set(`${source} ${row.ref}`, row);
      let number = names.find((n) => n.source === source && n.ref === row.ref)?.number;
      if (number === undefined) {
        number = matching(names, row);
        if (number === undefined) number = addEntry(c, row, row.status);
        else event(c, number, "job_matched", null, `${source} ${row.ref}`);
        addName(c, number, source, row.ref, row);
        names.push({ number, source, ref: row.ref, company: row.company, role: row.role, url: row.url });
      }
      touched.add(number);
    }
  }
  for (const job of ledgerJobs(c.db)) {
    const number = Number(job.id.slice(4));
    if (!touched.has(number)) continue;
    setStatus(c, job.id, statusFrom(job, rows));
  }
  const taken = new Set(namesOf(c.db).map((n) => `${n.source} ${n.ref}`));
  return readings.map(({ source, found, rows: read, unstored }) => {
    const total = read.length + unstored.length;
    const stored = read.filter((r) => taken.has(`${source} ${r.ref}`)).length;
    const replaced = found && stored === total;
    mark(c, source, total, stored, replaced);
    return { source, found, read: total, stored, unstored, replaced };
  });
}
