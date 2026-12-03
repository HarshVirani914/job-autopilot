// The core's tables in the user data directory's otium.db: opening it and bringing it to the
// newest numbered migration. Owns the schema only. The database is shared with the settings
// and the tracker, so the core's tables carry a prefix and it counts its own migrations.

import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";

import { errorMessage } from "../util/error.ts";

/** Applied in order, each once; a released one is never edited, a change is a new one. */
const MIGRATIONS: string[] = [
  `
  CREATE TABLE core_runs (
    number INTEGER PRIMARY KEY AUTOINCREMENT,
    status TEXT NOT NULL CHECK (status IN ('running', 'stopped', 'closed')),
    dry_run INTEGER NOT NULL,
    started_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  );
  CREATE UNIQUE INDEX core_runs_one_open ON core_runs (status <> 'closed') WHERE status <> 'closed';
  CREATE TRIGGER core_runs_closed BEFORE UPDATE ON core_runs WHEN OLD.status = 'closed'
    BEGIN SELECT RAISE(ABORT, 'a closed run is never reopened'); END;

  CREATE TABLE core_events (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    subject_kind TEXT NOT NULL,
    subject_id TEXT NOT NULL,
    kind TEXT NOT NULL,
    who TEXT NOT NULL,
    reason TEXT NOT NULL,
    change TEXT NOT NULL,
    at TEXT NOT NULL
  );
  CREATE INDEX core_events_subject ON core_events (subject_kind, subject_id);
  CREATE TRIGGER core_events_no_edit BEFORE UPDATE ON core_events
    BEGIN SELECT RAISE(ABORT, 'an event is never edited'); END;
  CREATE TRIGGER core_events_no_delete BEFORE DELETE ON core_events
    BEGIN SELECT RAISE(ABORT, 'an event is never deleted'); END;
  `,
  `
  CREATE TABLE core_ledger (
    number INTEGER PRIMARY KEY AUTOINCREMENT,
    company TEXT NOT NULL,
    role TEXT NOT NULL,
    url TEXT NOT NULL,
    status TEXT NOT NULL,
    added_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  );
  CREATE TABLE core_ledger_names (
    source TEXT NOT NULL,
    ref TEXT NOT NULL,
    number INTEGER NOT NULL REFERENCES core_ledger(number),
    company TEXT NOT NULL,
    role TEXT NOT NULL,
    url TEXT NOT NULL,
    PRIMARY KEY (source, ref)
  );
  CREATE TABLE core_imports (
    source TEXT PRIMARY KEY,
    read INTEGER NOT NULL,
    stored INTEGER NOT NULL,
    replaced_at TEXT
  );
  `,
  `
  CREATE TABLE core_jobs (
    number INTEGER PRIMARY KEY REFERENCES core_ledger(number),
    state TEXT NOT NULL,
    stopped_at TEXT,
    why TEXT,
    cause TEXT
  );
  CREATE TABLE core_job_passes (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    number INTEGER NOT NULL REFERENCES core_jobs(number),
    stage TEXT NOT NULL,
    took_in TEXT NOT NULL,
    produced TEXT NOT NULL,
    at TEXT NOT NULL
  );
  CREATE INDEX core_job_passes_job ON core_job_passes (number);
  `,
  `
  ALTER TABLE core_runs ADD COLUMN left_out TEXT NOT NULL DEFAULT '[]';
  `,
  `
  CREATE TABLE core_sourcing (
    run INTEGER PRIMARY KEY REFERENCES core_runs(number),
    state TEXT NOT NULL,
    sources INTEGER NOT NULL,
    collection TEXT,
    error TEXT,
    started_at TEXT NOT NULL,
    finished_at TEXT
  );
  CREATE TABLE core_sources_read (
    run INTEGER NOT NULL REFERENCES core_runs(number),
    key TEXT NOT NULL,
    system TEXT NOT NULL,
    board TEXT NOT NULL,
    error TEXT,
    PRIMARY KEY (run, key)
  );
  CREATE TABLE core_postings (
    run INTEGER NOT NULL REFERENCES core_runs(number),
    id TEXT NOT NULL,
    merge_key TEXT NOT NULL,
    outcome TEXT NOT NULL,
    reason TEXT,
    score REAL,
    job INTEGER REFERENCES core_ledger(number),
    posting TEXT NOT NULL,
    breakdown TEXT,
    PRIMARY KEY (run, id)
  );
  CREATE INDEX core_postings_merge ON core_postings (run, merge_key);
  CREATE INDEX core_postings_id ON core_postings (id);
  `,
  `
  CREATE TABLE core_tasks (
    number INTEGER PRIMARY KEY AUTOINCREMENT,
    run INTEGER NOT NULL REFERENCES core_runs(number),
    job INTEGER NOT NULL REFERENCES core_jobs(number),
    kind TEXT NOT NULL,
    state TEXT NOT NULL CHECK (state IN ('queued', 'held', 'done', 'failed', 'expired', 'cancelled')),
    holder TEXT,
    expires_at TEXT
  );
  CREATE UNIQUE INDEX core_tasks_one_per_job ON core_tasks (job) WHERE state IN ('queued', 'held');
  CREATE UNIQUE INDEX core_tasks_one_per_holder ON core_tasks (holder) WHERE state = 'held';
  CREATE TABLE core_applications (
    run INTEGER NOT NULL REFERENCES core_runs(number),
    job INTEGER NOT NULL REFERENCES core_jobs(number),
    folder TEXT NOT NULL UNIQUE,
    front_matter TEXT,
    intake TEXT,
    fit TEXT,
    commands TEXT NOT NULL DEFAULT '[]',
    proposals TEXT NOT NULL DEFAULT '[]',
    PRIMARY KEY (run, job)
  );
  `,
  `
  ALTER TABLE core_jobs ADD COLUMN approval TEXT CHECK (approval IN ('asked', 'given'));
  `,
  `
  ALTER TABLE core_jobs ADD COLUMN open_at TEXT;
  ALTER TABLE core_applications ADD COLUMN attempt TEXT;
  `,
  `
  ALTER TABLE core_jobs ADD COLUMN failures INTEGER NOT NULL DEFAULT 0;
  ALTER TABLE core_jobs ADD COLUMN failed_at TEXT;
  ALTER TABLE core_jobs ADD COLUMN retry_at TEXT;
  ALTER TABLE core_runs ADD COLUMN paused TEXT;
  `,
  `
  ALTER TABLE core_ledger ADD COLUMN channel TEXT NOT NULL DEFAULT 'manual' CHECK (channel IN ('manual', 'autopilot'));
  ALTER TABLE core_ledger ADD COLUMN contacts TEXT NOT NULL DEFAULT '';
  ALTER TABLE core_ledger ADD COLUMN notes TEXT NOT NULL DEFAULT '';
  ALTER TABLE core_ledger ADD COLUMN follow_up TEXT;
  UPDATE core_ledger SET channel = 'autopilot' WHERE number IN (SELECT number FROM core_ledger_names WHERE source IN ('sourcing', 'run_history'));
  `,
  `
  ALTER TABLE core_ledger ADD COLUMN deadline TEXT;
  `,
  `
  CREATE TABLE core_replies (
    id TEXT PRIMARY KEY,
    received_at TEXT NOT NULL,
    sender TEXT NOT NULL,
    class TEXT NOT NULL,
    job INTEGER REFERENCES core_ledger(number),
    candidates TEXT NOT NULL,
    outcome TEXT NOT NULL CHECK (outcome IN ('applied', 'noted', 'to_confirm', 'confirmed', 'dismissed'))
  );
  CREATE TABLE core_mail (
    one INTEGER PRIMARY KEY CHECK (one = 1),
    requested_at TEXT,
    read_at TEXT,
    error TEXT
  );
  `,
  `
  CREATE TABLE core_edits (job INTEGER PRIMARY KEY, started_at TEXT NOT NULL);
  `,
  `
  CREATE TABLE core_sources (
    key TEXT PRIMARY KEY,
    off INTEGER NOT NULL,
    paused TEXT,
    failures INTEGER NOT NULL,
    last_read_at TEXT,
    postings INTEGER,
    error TEXT
  );
  `,
  `
  CREATE TABLE core_portal_reads (
    number INTEGER PRIMARY KEY AUTOINCREMENT,
    run INTEGER NOT NULL REFERENCES core_runs(number),
    site TEXT NOT NULL,
    state TEXT NOT NULL CHECK (state IN ('queued', 'held', 'done', 'blocked', 'cancelled')),
    holder TEXT,
    expires_at TEXT,
    UNIQUE (run, site)
  );
  ALTER TABLE core_sourcing ADD COLUMN quota TEXT NOT NULL DEFAULT '{}';
  `,
  `
  CREATE TABLE core_facts (
    path TEXT NOT NULL,
    version INTEGER NOT NULL,
    content TEXT NOT NULL,
    who TEXT NOT NULL,
    note TEXT NOT NULL,
    at TEXT NOT NULL,
    PRIMARY KEY (path, version)
  );
  CREATE TRIGGER core_facts_no_edit BEFORE UPDATE ON core_facts
    BEGIN SELECT RAISE(ABORT, 'a version is never edited'); END;
  CREATE TRIGGER core_facts_no_delete BEFORE DELETE ON core_facts
    BEGIN SELECT RAISE(ABORT, 'a version is never deleted'); END;
  `,
  // The user's documents and upload rules, every version kept.
  `CREATE TABLE core_documents (file TEXT NOT NULL, version INTEGER NOT NULL, sha TEXT NOT NULL, bytes INTEGER NOT NULL, pages INTEGER NOT NULL, content BLOB NOT NULL, who TEXT NOT NULL, at TEXT NOT NULL, PRIMARY KEY (file, version));
   CREATE TRIGGER core_documents_no_edit BEFORE UPDATE ON core_documents BEGIN SELECT RAISE(ABORT, 'a document version is never edited'); END;
   CREATE TRIGGER core_documents_no_delete BEFORE DELETE ON core_documents BEGIN SELECT RAISE(ABORT, 'a document version is never removed'); END;
   CREATE TABLE core_document_rules (version INTEGER PRIMARY KEY, config TEXT NOT NULL, who TEXT NOT NULL, note TEXT NOT NULL, at TEXT NOT NULL);
   CREATE TRIGGER core_document_rules_no_edit BEFORE UPDATE ON core_document_rules BEGIN SELECT RAISE(ABORT, 'a version of the rules is never edited'); END;
   CREATE TRIGGER core_document_rules_no_delete BEFORE DELETE ON core_document_rules BEGIN SELECT RAISE(ABORT, 'a version of the rules is never removed'); END;`,
  `
  CREATE TABLE core_told (event INTEGER NOT NULL);
  INSERT INTO core_told SELECT COALESCE(MAX(id), 0) FROM core_events;
  `,
  `
  CREATE TABLE core_routes (
    job INTEGER PRIMARY KEY REFERENCES core_jobs(number),
    pages INTEGER NOT NULL DEFAULT 0,
    system TEXT,
    site TEXT,
    url TEXT
  );
  `,
];

/** One write transaction; the lock is taken first so a check and its change cannot be split by another process. */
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

/** Runs one job's work inside a transaction: when it throws, what it wrote is undone and `failed` records why. */
export function isolated<T>(db: DatabaseSync, work: () => T, failed: (failure: string) => T): T {
  db.exec("SAVEPOINT job");
  try {
    const result = work();
    db.exec("RELEASE job");
    return result;
  } catch (error) {
    db.exec("ROLLBACK TO job; RELEASE job");
    return failed(errorMessage(error));
  }
}

/** Opens (creating if needed) otium.db of a user data directory and applies the migrations it lacks. */
export function openCoreDatabase(dataDir: string): DatabaseSync {
  mkdirSync(dataDir, { recursive: true });
  const db = new DatabaseSync(join(dataDir, "otium.db"));
  db.exec("PRAGMA busy_timeout = 10000; PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL;");
  transaction(db, () => {
    db.exec("CREATE TABLE IF NOT EXISTS core_migrations (number INTEGER PRIMARY KEY, applied_at TEXT NOT NULL)");
    const done = Number((db.prepare("SELECT COALESCE(MAX(number), 0) AS n FROM core_migrations").get() as { n: number }).n);
    MIGRATIONS.slice(done).forEach((sql, i) => {
      db.exec(sql);
      db.prepare("INSERT INTO core_migrations (number, applied_at) VALUES (?, ?)").run(done + i + 1, new Date().toISOString());
    });
  });
  return db;
}
