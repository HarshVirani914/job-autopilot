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
import type { Change, NormalisedPosting, Posting } from "../discovery/posting.ts";
import {
  boardKey,
  REGISTRY_SOURCES,
  type BoardRef,
  type BoardStatus,
  type BoardSystem,
  type RegistrySource,
} from "../discovery/registry.ts";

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
  firstSeen: string | null;
  lastSeen: string | null;
  /** How the posting compared with the previous read when the job was (re-)evaluated. */
  change: Change | null;
  /** Weighted score, set for jobs that passed the hard filters. */
  score: number | null;
  scoreBreakdown: Record<string, unknown> | null;
  /** Every posting merged into this job: the job's own first, then cross-source duplicates. */
  sources: JobSource[];
}

export interface JobSource {
  id: string;
  source: string;
  board: string;
  sourceId: string;
  applyUrl: string;
  removed: boolean;
}

/** A company of the registry: its board, where it was listed and whether the board answers. */
export interface RegistryEntry {
  system: BoardSystem;
  board: string;
  /** The company's name from the first source that gives one: manual, work-in-germany, ats-scrapers, discovered. */
  company: string | null;
  sources: RegistrySource[];
  status: BoardStatus;
  /** Separate days in a row on which the board was not found (404). */
  misses: number;
  /** When the board was last read, by validation or discovery. */
  checkedAt: string | null;
  /** The last read's error, when it failed; a failure other than a 404 leaves the status as it was. */
  lastError: string | null;
  addedAt: string;
  /** For a discovered board: the posting whose apply URL named it. */
  discoveredFrom: string | null;
}

/** What one read of a registry board showed. */
export type BoardCheck = { kind: "live" } | { kind: "not-found"; error: string } | { kind: "failed"; error: string };

export interface RegistryFilter {
  system?: BoardSystem;
  source?: RegistrySource;
  status?: BoardStatus;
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
  first_seen: string | null;
  last_seen: string | null;
  change: string | null;
  score: number | null;
  breakdown: string | null;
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
  board: string;
  merge_key: string;
  canonical_id: string | null;
  removed_at: string | null;
  detail_read_at: string | null;
}

const JOB_SELECT = `
SELECT j.job_id, j.state, j.updated_at, j.reason, j.change, j.score, j.breakdown,
  p.title, p.company, p.location, p.posted_at, p.first_seen, p.last_seen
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
  change TEXT,
  score REAL,
  breakdown TEXT,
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
  last_seen TEXT NOT NULL,
  board TEXT NOT NULL DEFAULT '',
  merge_key TEXT NOT NULL DEFAULT '',
  canonical_id TEXT,
  removed_at TEXT,
  detail_read_at TEXT
);
CREATE TABLE IF NOT EXISTS registry (
  key TEXT PRIMARY KEY,
  system TEXT NOT NULL,
  board TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'unchecked',
  misses INTEGER NOT NULL DEFAULT 0,
  last_miss_on TEXT,
  checked_at TEXT,
  last_error TEXT,
  added_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS registry_sources (
  key TEXT NOT NULL REFERENCES registry(key) ON DELETE CASCADE,
  source TEXT NOT NULL,
  company TEXT,
  posting_id TEXT,
  added_at TEXT NOT NULL,
  PRIMARY KEY (key, source)
);
`;

interface RegistryRow {
  key: string;
  system: string;
  board: string;
  status: string;
  misses: number;
  last_miss_on: string | null;
  checked_at: string | null;
  last_error: string | null;
  added_at: string;
}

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
   * Stores a posting found by discovery and says how it compares with the stored
   * version. A new posting gets first seen = last seen = now, or the times `seen` gives
   * (a posting from the collected set); a known one keeps the earlier first seen and
   * the later last seen, and its fields are updated. A posting that was gone
   * from its board and is listed again counts as changed.
   *
   * A new posting whose merge key matches a listed posting already stored merges into
   * that posting's job (canonicalId). The link is kept from then on, so the job id
   * stays the same across runs.
   */
  upsertPosting(
    p: NormalisedPosting,
    mergeKey: string,
    seen?: { firstSeen: string; lastSeen: string },
  ): { posting: Posting; change: Change } {
    const prev = this.posting(p.id);
    const change: Change = !prev
      ? "new"
      : prev.contentHash !== p.contentHash || prev.removedAt !== null
        ? "changed"
        : "unchanged";
    const ts = this.#timestamp();
    this.#db
      .prepare(
        `INSERT INTO postings (id, source, source_id, board, company, title, location, description, posted_at, apply_url, content_hash, merge_key, first_seen, last_seen, detail_read_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT (id) DO UPDATE SET board = excluded.board, company = excluded.company, title = excluded.title,
           location = excluded.location, description = excluded.description, posted_at = excluded.posted_at,
           apply_url = excluded.apply_url, content_hash = excluded.content_hash, merge_key = excluded.merge_key,
           first_seen = min(first_seen, excluded.first_seen), last_seen = max(last_seen, excluded.last_seen),
           removed_at = NULL, detail_read_at = excluded.detail_read_at`,
      )
      .run(p.id, p.source, p.sourceId, p.board, p.company, p.title, p.location, p.description, p.postedAt, p.applyUrl, p.contentHash, mergeKey, seen?.firstSeen ?? ts, seen?.lastSeen ?? ts, p.detailReadAt ?? null);
    if (!prev && mergeKey !== "") {
      const twin = this.#db
        .prepare(
          `SELECT id FROM postings WHERE merge_key = ? AND id != ? AND canonical_id IS NULL AND removed_at IS NULL
           ORDER BY first_seen, id LIMIT 1`,
        )
        .get(mergeKey, p.id) as { id: string } | undefined;
      if (twin) this.#db.prepare("UPDATE postings SET canonical_id = ? WHERE id = ?").run(twin.id, p.id);
    }
    const posting = this.posting(p.id);
    if (!posting) throw new Error(`Posting ${p.id} vanished from the store.`);
    return { posting, change };
  }

  posting(id: string): Posting | undefined {
    const row = this.#db.prepare("SELECT * FROM postings WHERE id = ?").get(id) as PostingRow | undefined;
    return row && toPosting(row);
  }

  /**
   * Marks the listed postings of a board that a complete read of it no longer
   * returned as removed, and returns their ids.
   */
  markRemoved(source: string, board: string, seen: Set<string>): string[] {
    const rows = this.#db
      .prepare("SELECT id FROM postings WHERE source = ? AND board = ? AND removed_at IS NULL")
      .all(source, board) as unknown as { id: string }[];
    const gone = rows.map((r) => r.id).filter((id) => !seen.has(id));
    const ts = this.#timestamp();
    const mark = this.#db.prepare("UPDATE postings SET removed_at = ? WHERE id = ?");
    for (const id of gone) mark.run(ts, id);
    return gone;
  }

  /** Whether every posting merged into this job is gone from its board. */
  jobRemoved(jobId: string): boolean {
    const live = this.#db
      .prepare("SELECT 1 FROM postings WHERE (id = ? OR canonical_id = ?) AND removed_at IS NULL")
      .get(jobId, jobId);
    return live === undefined;
  }

  /** Adds a job to the open run in state `discovered`. */
  addJob(jobId: string, change: Change | null = null): Job {
    const run = this.#openRun();
    this.#db
      .prepare("INSERT INTO jobs (run_id, job_id, state, updated_at, change) VALUES (?, ?, 'discovered', ?, ?)")
      .run(run.id, jobId, this.#timestamp(), change);
    return this.#mustGetJob(run.id, jobId);
  }

  /** The state of a job of the open run, or undefined when the run does not have it. */
  jobState(jobId: string): JobState | undefined {
    const run = this.#openRun();
    const row = this.#db.prepare("SELECT state FROM jobs WHERE run_id = ? AND job_id = ?").get(run.id, jobId) as
      | { state: string }
      | undefined;
    return row && toJobState(row.state);
  }

  /**
   * Puts a job of the running run back to `discovered` so a changed posting is
   * evaluated again. Only in phase discovery, where a job can only be discovered,
   * filtered or skipped by discovery itself.
   */
  reopenJob(jobId: string, change: Change): Job {
    const run = this.runningRunIn("discovery");
    this.#db
      .prepare(
        "UPDATE jobs SET state = 'discovered', reason = NULL, score = NULL, breakdown = NULL, change = ?, updated_at = ? WHERE run_id = ? AND job_id = ?",
      )
      .run(change, this.#timestamp(), run.id, jobId);
    return this.#mustGetJob(run.id, jobId);
  }

  /** Records the weighted score of a job of the open run, with its breakdown. */
  setScore(jobId: string, score: number, breakdown: object): void {
    const run = this.#openRun();
    this.#db
      .prepare("UPDATE jobs SET score = ?, breakdown = ? WHERE run_id = ? AND job_id = ?")
      .run(score, JSON.stringify(breakdown), run.id, jobId);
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
    return rows.map((r) => this.#toJob(r));
  }

  /**
   * Makes `entries` the registry's entries from `source`: each is added (or gains the
   * source), and entries the source no longer lists lose it. An entry left with no
   * source is removed. Status and misses are kept for entries that stay.
   */
  syncRegistrySource(source: RegistrySource, entries: BoardRef[]): { entries: number; added: number; dropped: number } {
    return this.transaction(() => {
      const ts = this.#timestamp();
      const before = new Set(
        (this.#db.prepare("SELECT key FROM registry_sources WHERE source = ?").all(source) as unknown as { key: string }[]).map((r) => r.key),
      );
      const insertEntry = this.#db.prepare(
        "INSERT INTO registry (key, system, board, added_at) VALUES (?, ?, ?, ?) ON CONFLICT (key) DO NOTHING",
      );
      const upsertSource = this.#db.prepare(
        `INSERT INTO registry_sources (key, source, company, added_at) VALUES (?, ?, ?, ?)
         ON CONFLICT (key, source) DO UPDATE SET company = excluded.company`,
      );
      const listed = new Set<string>();
      let added = 0;
      for (const e of entries) {
        const key = boardKey(e.system, e.board);
        if (listed.has(key)) continue;
        listed.add(key);
        insertEntry.run(key, e.system, e.board, ts);
        upsertSource.run(key, source, e.company, ts);
        if (!before.has(key)) added++;
      }
      const drop = this.#db.prepare("DELETE FROM registry_sources WHERE key = ? AND source = ?");
      let dropped = 0;
      for (const key of before) {
        if (listed.has(key)) continue;
        drop.run(key, source);
        dropped++;
      }
      this.#db.exec("DELETE FROM registry WHERE key NOT IN (SELECT key FROM registry_sources)");
      return { entries: listed.size, added, dropped };
    });
  }

  /**
   * Records a board seen in a posting's apply URL with source `discovered`. Returns
   * true when the board gained the source (it was new, or listed only by others).
   */
  addDiscoveredBoard(entry: BoardRef, postingId: string): boolean {
    const key = boardKey(entry.system, entry.board);
    const ts = this.#timestamp();
    return this.transaction(() => {
      this.#db
        .prepare("INSERT INTO registry (key, system, board, added_at) VALUES (?, ?, ?, ?) ON CONFLICT (key) DO NOTHING")
        .run(key, entry.system, entry.board, ts);
      const res = this.#db
        .prepare(
          `INSERT INTO registry_sources (key, source, company, posting_id, added_at) VALUES (?, 'discovered', ?, ?, ?)
           ON CONFLICT (key, source) DO NOTHING`,
        )
        .run(key, entry.company, postingId, ts);
      return Number(res.changes) > 0;
    });
  }

  /**
   * Records a read of a registry board. A board that answers is live (and misses
   * reset); one not found is dead, with one more miss when its last miss was on
   * another day, and pruned at `pruneAfter` misses. A read that failed otherwise (a
   * bot wall, a timeout) keeps the status. Returns the entry, or undefined when the
   * board is not in the registry.
   */
  recordBoardCheck(system: BoardSystem, board: string, check: BoardCheck, pruneAfter: number): RegistryEntry | undefined {
    const key = boardKey(system, board);
    const row = this.#db.prepare("SELECT * FROM registry WHERE key = ?").get(key) as RegistryRow | undefined;
    if (!row) return undefined;
    const ts = this.#timestamp();
    if (check.kind === "live") {
      this.#db
        .prepare("UPDATE registry SET status = 'live', misses = 0, last_miss_on = NULL, checked_at = ?, last_error = NULL WHERE key = ?")
        .run(ts, key);
    } else if (check.kind === "not-found") {
      const day = ts.slice(0, 10);
      const misses = row.last_miss_on === day ? row.misses : row.misses + 1;
      this.#db
        .prepare("UPDATE registry SET status = ?, misses = ?, last_miss_on = ?, checked_at = ?, last_error = ? WHERE key = ?")
        .run(misses >= pruneAfter ? "pruned" : "dead", misses, day, ts, check.error, key);
    } else {
      this.#db.prepare("UPDATE registry SET checked_at = ?, last_error = ? WHERE key = ?").run(ts, check.error, key);
    }
    return this.registryEntry(system, board);
  }

  registryEntry(system: BoardSystem, board: string): RegistryEntry | undefined {
    const row = this.#db.prepare("SELECT * FROM registry WHERE key = ?").get(boardKey(system, board)) as RegistryRow | undefined;
    return row && this.#toRegistryEntry(row);
  }

  /** Registry entries matching the filter, by system and board; `limit` caps how many. */
  registryEntries(filter: RegistryFilter = {}, limit = -1): RegistryEntry[] {
    const { sql, params } = registryWhere(filter);
    const rows = this.#db
      .prepare(`SELECT * FROM registry r ${sql} ORDER BY r.system, r.key LIMIT ?`)
      .all(...params, limit) as unknown as RegistryRow[];
    return rows.map((r) => this.#toRegistryEntry(r));
  }

  /** How many entries match the filter, per status and per source. */
  registryCounts(filter: RegistryFilter = {}): { total: number; status: Record<string, number>; source: Record<string, number> } {
    const { sql, params } = registryWhere(filter);
    const byStatus = this.#db
      .prepare(`SELECT r.status AS name, COUNT(*) AS n FROM registry r ${sql} GROUP BY r.status`)
      .all(...params) as unknown as { name: string; n: number }[];
    const bySource = this.#db
      .prepare(
        `SELECT s.source AS name, COUNT(*) AS n FROM registry r JOIN registry_sources s ON s.key = r.key ${sql} GROUP BY s.source`,
      )
      .all(...params) as unknown as { name: string; n: number }[];
    const status = Object.fromEntries(byStatus.map((r) => [r.name, Number(r.n)]));
    return {
      total: Object.values(status).reduce((a, b) => a + b, 0),
      status,
      source: Object.fromEntries(bySource.map((r) => [r.name, Number(r.n)])),
    };
  }

  /** Entries due for validation: never read first, then longest since their last read. Pruned ones only on request. */
  registryDue(limit: number, filter: RegistryFilter, includePruned: boolean): RegistryEntry[] {
    const { sql, params } = registryWhere(filter);
    const pruned = includePruned ? "" : `${sql === "" ? "WHERE" : "AND"} r.status != 'pruned'`;
    const rows = this.#db
      .prepare(`SELECT * FROM registry r ${sql} ${pruned} ORDER BY r.checked_at IS NOT NULL, r.checked_at, r.key LIMIT ?`)
      .all(...params, limit) as unknown as RegistryRow[];
    return rows.map((r) => this.#toRegistryEntry(r));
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
    const add = (table: string, column: string, type: string): void => {
      const columns = this.#db.prepare(`PRAGMA table_info(${table})`).all() as unknown as { name: string }[];
      if (!columns.some((c) => c.name === column)) this.#db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${type}`);
    };
    add("jobs", "reason", "TEXT");
    add("jobs", "change", "TEXT");
    add("jobs", "score", "REAL");
    add("jobs", "breakdown", "TEXT");
    add("postings", "board", "TEXT NOT NULL DEFAULT ''");
    add("postings", "merge_key", "TEXT NOT NULL DEFAULT ''");
    add("postings", "canonical_id", "TEXT");
    add("postings", "removed_at", "TEXT");
    add("postings", "detail_read_at", "TEXT");
    // Built after the columns exist. Without them every posting insert (twin lookup),
    // board sweep and job listing scans the whole postings table.
    this.#db.exec(`
      CREATE INDEX IF NOT EXISTS postings_merge_key ON postings(merge_key);
      CREATE INDEX IF NOT EXISTS postings_canonical ON postings(canonical_id);
      CREATE INDEX IF NOT EXISTS postings_board ON postings(source, board);
    `);
  }

  #toRegistryEntry(r: RegistryRow): RegistryEntry {
    const rows = this.#db
      .prepare("SELECT source, company, posting_id FROM registry_sources WHERE key = ?")
      .all(r.key) as unknown as { source: string; company: string | null; posting_id: string | null }[];
    const ordered = [...rows].sort(
      (a, b) => REGISTRY_SOURCES.indexOf(sourceOrder(a.source)) - REGISTRY_SOURCES.indexOf(sourceOrder(b.source)),
    );
    return {
      system: r.system as BoardSystem,
      board: r.board,
      company: COMPANY_ORDER.map((s) => ordered.find((o) => o.source === s)?.company).find((c) => c) ?? null,
      sources: ordered.map((o) => o.source as RegistrySource),
      status: r.status as BoardStatus,
      misses: r.misses,
      checkedAt: r.checked_at,
      lastError: r.last_error,
      addedAt: r.added_at,
      discoveredFrom: rows.find((o) => o.source === "discovered")?.posting_id ?? null,
    };
  }

  #toJob(r: JobRow): Job {
    const sources = this.#db
      .prepare(
        `SELECT id, source, board, source_id, apply_url, removed_at FROM postings
         WHERE id = ? OR canonical_id = ? ORDER BY id = ? DESC, first_seen, id`,
      )
      .all(r.job_id, r.job_id, r.job_id) as unknown as Pick<PostingRow, "id" | "source" | "board" | "source_id" | "apply_url" | "removed_at">[];
    return {
      id: r.job_id,
      state: toJobState(r.state),
      updatedAt: r.updated_at,
      reason: r.reason,
      title: r.title,
      company: r.company,
      location: r.location,
      postedAt: r.posted_at,
      firstSeen: r.first_seen,
      lastSeen: r.last_seen,
      change: r.change as Change | null,
      score: r.score,
      scoreBreakdown: r.breakdown === null ? null : (JSON.parse(r.breakdown) as Record<string, unknown>),
      sources: sources.map((p) => ({
        id: p.id,
        source: p.source,
        board: p.board,
        sourceId: p.source_id,
        applyUrl: p.apply_url,
        removed: p.removed_at !== null,
      })),
    };
  }

  #mustGetJob(runId: string, jobId: string): Job {
    const row = this.#db
      .prepare(`${JOB_SELECT} WHERE j.run_id = ? AND j.job_id = ?`)
      .get(runId, jobId) as JobRow | undefined;
    if (!row) throw new Error(`Job ${jobId} vanished from the store.`);
    return this.#toJob(row);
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

/** Whose company name wins when several sources name one: Harsh's own first. */
const COMPANY_ORDER: RegistrySource[] = ["manual", "work-in-germany", "ats-scrapers", "discovered"];

function sourceOrder(source: string): RegistrySource {
  return (REGISTRY_SOURCES as readonly string[]).includes(source) ? (source as RegistrySource) : "discovered";
}

function registryWhere(filter: RegistryFilter): { sql: string; params: string[] } {
  const clauses: string[] = [];
  const params: string[] = [];
  if (filter.system !== undefined) {
    clauses.push("r.system = ?");
    params.push(filter.system);
  }
  if (filter.status !== undefined) {
    clauses.push("r.status = ?");
    params.push(filter.status);
  }
  if (filter.source !== undefined) {
    clauses.push("r.key IN (SELECT key FROM registry_sources WHERE source = ?)");
    params.push(filter.source);
  }
  return { sql: clauses.length === 0 ? "" : `WHERE ${clauses.join(" AND ")}`, params };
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
    board: r.board,
    mergeKey: r.merge_key,
    canonicalId: r.canonical_id,
    removedAt: r.removed_at,
    ...(r.detail_read_at === null ? {} : { detailReadAt: r.detail_read_at }),
  };
}

function toJobState(value: string): JobState {
  if ((JOB_STATES as readonly string[]).includes(value)) return value as JobState;
  throw new Error(`Unknown job state in store: ${value}`);
}
