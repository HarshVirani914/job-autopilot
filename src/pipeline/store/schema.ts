// The state database schema and the SQL fragments shared by the store modules.
// Adding a table also means deciding, below, whether a later run takes its rows over.

/** SQL: the application was handed back by the user after classify_landing settled where it is applied to. */
export const KEEP_LANDING = `(json_extract(applications.handoff, '$.mode') IN ('continue', 'refill')
  AND json_extract(applications.landing, '$.status') = 'classified'
  AND json_extract(applications.landing, '$.kind') IN ('runbook', 'board-form', 'linkedin-easy-apply'))`;

/** The columns of a job joined with its posting, for the queries that list jobs. */
export const JOB_SELECT = `
SELECT j.job_id, j.state, j.updated_at, j.reason, j.change, j.score, j.breakdown,
  p.title, p.company, p.location, p.posted_at, p.first_seen, p.last_seen
FROM jobs j LEFT JOIN postings p ON p.id = j.job_id`;

/** Creates every table and index if missing; run on every open. */
export const SCHEMA = `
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
CREATE TABLE IF NOT EXISTS drafts (
  run_id TEXT NOT NULL REFERENCES runs(id),
  job_id TEXT NOT NULL,
  agent TEXT NOT NULL,
  app TEXT NOT NULL,
  claimed_at TEXT NOT NULL,
  front_matter TEXT,
  intake TEXT,
  fit TEXT,
  PRIMARY KEY (run_id, job_id)
);
CREATE TABLE IF NOT EXISTS cv_runs (
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  run_id TEXT NOT NULL,
  job_id TEXT NOT NULL,
  command TEXT NOT NULL,
  exit_code INTEGER NOT NULL,
  result TEXT NOT NULL,
  at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS proposals (
  run_id TEXT NOT NULL,
  job_id TEXT NOT NULL,
  item_id TEXT NOT NULL,
  kind TEXT NOT NULL,
  critical INTEGER NOT NULL,
  reasons TEXT NOT NULL,
  at TEXT NOT NULL,
  PRIMARY KEY (run_id, item_id)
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
CREATE TABLE IF NOT EXISTS form_values (
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  run_id TEXT NOT NULL REFERENCES runs(id),
  job_id TEXT NOT NULL,
  field TEXT NOT NULL,
  value TEXT NOT NULL,
  required INTEGER NOT NULL,
  source TEXT NOT NULL,
  ref TEXT NOT NULL,
  match TEXT,
  confidence REAL NOT NULL,
  resolved TEXT,
  matches_resolved INTEGER,
  at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS applications (
  run_id TEXT NOT NULL REFERENCES runs(id),
  job_id TEXT NOT NULL,
  agent TEXT NOT NULL,
  system TEXT NOT NULL,
  apply_url TEXT NOT NULL,
  claimed_at TEXT NOT NULL,
  attempts INTEGER NOT NULL DEFAULT 1,
  open_check TEXT,
  steps TEXT NOT NULL DEFAULT '[]',
  submit_clicked_at TEXT,
  submission TEXT,
  flag TEXT,
  tracker TEXT,
  PRIMARY KEY (run_id, job_id)
);
CREATE TABLE IF NOT EXISTS job_moves (
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  run_id TEXT NOT NULL,
  job_id TEXT NOT NULL,
  state TEXT NOT NULL,
  at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS job_moves_run ON job_moves(run_id, state);
CREATE INDEX IF NOT EXISTS job_moves_job ON job_moves(job_id, state);
CREATE INDEX IF NOT EXISTS applications_job ON applications(job_id);
CREATE INDEX IF NOT EXISTS jobs_job ON jobs(job_id, state);
CREATE TABLE IF NOT EXISTS run_phases (
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  run_id TEXT NOT NULL,
  phase TEXT NOT NULL,
  at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS discovery_reads (
  run_id TEXT NOT NULL,
  key TEXT NOT NULL,
  at TEXT NOT NULL,
  PRIMARY KEY (run_id, key)
);
CREATE TABLE IF NOT EXISTS discovery_carryover (
  key TEXT PRIMARY KEY,
  system TEXT NOT NULL,
  board TEXT NOT NULL,
  run_id TEXT NOT NULL,
  at TEXT NOT NULL,
  seq INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS discovery_sessions (
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  run_id TEXT NOT NULL,
  started_at TEXT NOT NULL,
  ended_at TEXT,
  sources INTEGER NOT NULL,
  read INTEGER NOT NULL DEFAULT 0,
  unread INTEGER NOT NULL DEFAULT 0,
  outcome TEXT
);
CREATE TABLE IF NOT EXISTS replies (
  id TEXT PRIMARY KEY,
  received_at TEXT NOT NULL,
  sender TEXT NOT NULL,
  class TEXT NOT NULL,
  run_id TEXT,
  job_id TEXT,
  company TEXT,
  role TEXT,
  needs_review INTEGER NOT NULL,
  tracker TEXT NOT NULL,
  screenshot_deleted INTEGER NOT NULL DEFAULT 0,
  at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS run_usage (
  run_id TEXT PRIMARY KEY REFERENCES runs(id),
  calls INTEGER NOT NULL DEFAULT 0,
  prompt_tokens INTEGER NOT NULL DEFAULT 0,
  completion_tokens INTEGER NOT NULL DEFAULT 0,
  total_tokens INTEGER NOT NULL DEFAULT 0
);
CREATE TABLE IF NOT EXISTS handbacks (
  job_id TEXT NOT NULL,
  run_id TEXT NOT NULL REFERENCES runs(id),
  at TEXT NOT NULL,
  released_run_id TEXT,
  released_at TEXT,
  PRIMARY KEY (run_id, job_id)
);
CREATE TABLE IF NOT EXISTS routes (
  run_id TEXT NOT NULL REFERENCES runs(id),
  job_id TEXT NOT NULL,
  status TEXT NOT NULL,
  url TEXT,
  kind TEXT,
  description TEXT,
  detail TEXT,
  at TEXT NOT NULL,
  PRIMARY KEY (run_id, job_id)
);
CREATE TABLE IF NOT EXISTS queue_decisions (
  job_id TEXT NOT NULL,
  run_id TEXT NOT NULL REFERENCES runs(id),
  decision TEXT NOT NULL,
  at TEXT NOT NULL,
  released_run_id TEXT,
  released_at TEXT,
  PRIMARY KEY (run_id, job_id)
);
CREATE TABLE IF NOT EXISTS run_agents (
  run_id TEXT NOT NULL REFERENCES runs(id),
  name TEXT NOT NULL,
  first_seen TEXT NOT NULL,
  last_seen TEXT NOT NULL,
  calls INTEGER NOT NULL,
  PRIMARY KEY (run_id, name)
);
CREATE TABLE IF NOT EXISTS provisional_decisions (
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  item_id TEXT NOT NULL,
  decision TEXT NOT NULL,
  edited INTEGER NOT NULL,
  ok INTEGER NOT NULL,
  output TEXT NOT NULL,
  at TEXT NOT NULL
);
`;

/**
 * The per-job records a later run takes over with a job: a needs-you job carried on, an
 * approved job released, a handed-back job. The draft and what it was built from, the
 * application page found for it, the application so far. `skip` names columns left behind
 * (the tab is nobody's until the user resolves it again; a sequence number is new).
 * Every other table keyed by run and job is in NOT_TAKEN_OVER, with why: a test fails when a
 * table is in neither, so a new one cannot be forgotten in one of the takeovers.
 */
export const TAKEN_OVER: Record<string, { onConflict: "REPLACE" | "IGNORE"; skip: string[] }> = {
  drafts: { onConflict: "REPLACE", skip: [] },
  // Keyed by library item: tonight's own proposal of the same item stays.
  proposals: { onConflict: "IGNORE", skip: [] },
  routes: { onConflict: "REPLACE", skip: [] },
  applications: { onConflict: "REPLACE", skip: ["held_since"] },
  cv_runs: { onConflict: "REPLACE", skip: ["seq"] },
};

/** Tables keyed by run and job that a takeover leaves behind, each with the reason. */
export const NOT_TAKEN_OVER: Record<string, string> = {
  jobs: "each takeover writes the row itself, in the state it needs",
  job_moves: "each takeover records its own move",
  form_values: "recorded again when the form is filled in the new run",
  handbacks: "the decision stays with the run it was made in; released_run_id marks the takeover",
  queue_decisions: "the decision stays with the run it was made in; released_run_id marks the takeover",
  replies: "an employer's reply belongs to the job, not to a run's work",
};