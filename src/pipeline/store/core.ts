// The database handle every store module shares: the connection, the clock, the transaction helper and
// the migration of an older database. Each aggregate (registry, ...) takes a StoreCore, so none reaches
// into RunStore's private state.

import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { DatabaseSync } from "node:sqlite";

import { SCHEMA } from "./schema.ts";

/** The shared connection, clock and transaction helper; migrates an older database on open. */
export class StoreCore {
  /** The connection. For the store modules only; callers go through RunStore. */
  readonly db: DatabaseSync;
  readonly #now: () => Date;

  constructor(path: string, now: () => Date = () => new Date()) {
    if (path !== ":memory:") mkdirSync(dirname(path), { recursive: true });
    this.db = new DatabaseSync(path);
    // Several server processes (one per agent harness) may share the database: a writer
    // waits for another's transaction instead of failing with "database is locked".
    this.db.exec(
      "PRAGMA busy_timeout = 10000; PRAGMA journal_mode = WAL; PRAGMA synchronous = FULL; PRAGMA foreign_keys = ON;",
    );
    this.db.exec(SCHEMA);
    this.#migrate();
    this.#now = now;
  }

  close(): void {
    this.db.close();
  }

  timestamp(): string {
    return this.#now().toISOString();
  }

  transaction<T>(fn: () => T): T {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const value = fn();
      this.db.exec("COMMIT");
      return value;
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }

  /** Brings a state database from an older version up to the current schema. */
  #migrate(): void {
    const add = (table: string, column: string, type: string): void => {
      const columns = this.db
        .prepare(`PRAGMA table_info(${table})`)
        .all() as unknown as { name: string }[];
      if (!columns.some((c) => c.name === column))
        this.db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${type}`);
    };
    add("runs", "round", "INTEGER NOT NULL DEFAULT 1");
    add("runs", "apply_only", "INTEGER NOT NULL DEFAULT 0");
    add("runs", "round_seq", "INTEGER NOT NULL DEFAULT 0");
    add("jobs", "reason", "TEXT");
    add("jobs", "change", "TEXT");
    add("jobs", "score", "REAL");
    add("jobs", "breakdown", "TEXT");
    add("postings", "board", "TEXT NOT NULL DEFAULT ''");
    add("postings", "merge_key", "TEXT NOT NULL DEFAULT ''");
    add("postings", "canonical_id", "TEXT");
    add("postings", "removed_at", "TEXT");
    add("postings", "detail_read_at", "TEXT");
    add("applications", "held_since", "TEXT");
    add("applications", "handoff", "TEXT");
    add("applications", "landing", "TEXT");
    add("applications", "document_warnings", "TEXT");
    // Built after the columns exist. Without them every posting insert (twin lookup),
    // board sweep and job listing scans the whole postings table.
    this.db.exec(`
      CREATE INDEX IF NOT EXISTS postings_merge_key ON postings(merge_key);
      CREATE INDEX IF NOT EXISTS postings_canonical ON postings(canonical_id);
      CREATE INDEX IF NOT EXISTS postings_board ON postings(source, board);
    `);
  }
}