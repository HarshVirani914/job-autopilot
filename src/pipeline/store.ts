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
  phasesAllowing,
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
  /** Why the job was filtered, skipped, failed or queued for Harsh; null otherwise. */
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

/** One discovery read of a run: when it started and ended, and how many sources it read. */
export interface DiscoverySession {
  startedAt: string;
  endedAt: string | null;
  sources: number;
  read: number;
  unread: number;
  /** done, out-of-time, stopped or failed; null while reading (or after a crash). */
  outcome: string | null;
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

/** A selected job handed to one agent for tailoring, and what the agent recorded for it. */
export interface Draft {
  jobId: string;
  /** The agent the job was handed to; only it may work on the draft. */
  agent: string;
  /** The application folder's name under Resumes/applications ({Company}_{Role}). */
  app: string;
  claimedAt: string;
  /** The front matter written to job_posting.md, intake answers included. */
  frontMatter: Record<string, unknown> | null;
  intake: Record<string, unknown> | null;
  /** The fit rows and verdict written to fit.md. */
  fit: Record<string, unknown> | null;
  /** The latest run of each Resumes/cv command, oldest first. */
  commands: CvRun[];
  proposals: Proposal[];
}

export interface CvRun {
  /** Increases with every command run, so the order of runs is known even with a fixed clock. */
  seq: number;
  command: string;
  exitCode: number;
  at: string;
  result: Record<string, unknown>;
}

export interface Proposal {
  id: string;
  kind: string;
  critical: boolean;
  reasons: string[];
  at: string;
}

/** A value written into a job's application form, with where it came from (issue #15). */
export interface FormValue {
  jobId: string;
  field: string;
  value: string;
  required: boolean;
  source: string;
  ref: string;
  match: string | null;
  confidence: number;
  /** What the source says, when the pipeline resolved it (answer bank, profile, rule). */
  resolved: string | null;
  matchesResolved: boolean | null;
  at: string;
}

interface FormValueRow {
  job_id: string;
  field: string;
  value: string;
  required: number;
  source: string;
  ref: string;
  match: string | null;
  confidence: number;
  resolved: string | null;
  matches_resolved: number | null;
  at: string;
}

interface DraftRow {
  job_id: string;
  agent: string;
  app: string;
  claimed_at: string;
  front_matter: string | null;
  intake: string | null;
  fit: string | null;
}

interface CvRunRow {
  seq: number;
  command: string;
  exit_code: number;
  result: string;
  at: string;
}

interface ProposalRow {
  item_id: string;
  kind: string;
  critical: number;
  reasons: string;
  at: string;
}

/**
 * One job's application in the browser (issue #21): which agent holds it, the open
 * check, the pages it went through, when Submit was clicked, and how it ended.
 */
export interface Application {
  jobId: string;
  agent: string;
  /** The application system whose runbook applies, for example greenhouse. */
  system: string;
  /** The URL the browser agent opens. */
  applyUrl: string;
  claimedAt: string;
  /** How often the job was handed out; a job Harsh releases again after a flag gets another attempt. */
  attempts: number;
  openCheck: Record<string, unknown> | null;
  /** Every page recorded with record_step in the current attempt, oldest first. */
  steps: { url: string; note: string | null; at: string }[];
  /** Set once, when the agent was cleared to click Submit; never reset, so a resumed job is not submitted twice. */
  submitClickedAt: string | null;
  /** The proof of a submission: final URL, how success was detected, the saved files. */
  submission: Record<string, unknown> | null;
  /** Why the job needs Harsh, with the saved form progress. */
  flag: Record<string, unknown> | null;
  /** The last tracker write for the job: written, dry-run or failed with the error. */
  tracker: Record<string, unknown> | null;
  /** Since when Harsh holds the job's browser tab (issue #24); agents leave the browser alone meanwhile. */
  heldSince: string | null;
  /** How the agent takes the job back from Harsh: continue from his page, or refill up to the blocking step. */
  handoff: Handoff | null;
}

/** What Harsh's Resolve or Done left for the agent (issue #24). */
export interface Handoff {
  /** continue: carry on from the page Harsh left the tab on. refill: fill the form up to the blocking page, then hand_over. */
  mode: "continue" | "refill";
  /** continue: the page Harsh left the tab on. refill: the blocking page. */
  url: string | null;
  /** The flag the job had when Harsh took it, restored by hand_over after a refill. */
  flag: Record<string, unknown> | null;
  at: string;
}

interface ApplicationRow {
  job_id: string;
  agent: string;
  system: string;
  apply_url: string;
  claimed_at: string;
  attempts: number;
  open_check: string | null;
  steps: string;
  submit_clicked_at: string | null;
  submission: string | null;
  flag: string | null;
  tracker: string | null;
  held_since: string | null;
  handoff: string | null;
}

/** A submitted application, from any run: what an employer's reply is matched against (issue #28). */
export interface SentApplication {
  runId: string;
  jobId: string;
  system: string;
  applyUrl: string;
  company: string;
  role: string;
  /** The tracker folder the application was written under, for example applications/Acme_AIIntern; null without a draft. */
  folder: string | null;
  /** When the submission was recorded. */
  submittedAt: string;
  /** The saved confirmation screenshot, or null when it was deleted. */
  screenshot: string | null;
}

export const REPLY_CLASSES = ["confirmation", "rejection", "interview-invite", "other"] as const;
export type ReplyClass = (typeof REPLY_CLASSES)[number];

/** What was done to the tracker for a reply: set to a status, nothing to do, or failed (retried by the next classify_replies). */
export interface ReplyTracker {
  status: "set" | "none" | "failed";
  to: "Rejected" | "Interviewing" | null;
  error: string | null;
}

/** An employer reply that classify_replies has read. The mail's text is never kept. */
export interface Reply {
  /** The mail's id in Mailflare. */
  id: string;
  receivedAt: string;
  from: string;
  class: ReplyClass;
  /** The application it answers, or null when no single application matched. */
  runId: string | null;
  jobId: string | null;
  company: string | null;
  role: string | null;
  /** The mail needs Harsh's eyes: it matched several applications, or reads as a rejection and an invite at once. */
  needsReview: boolean;
  tracker: ReplyTracker;
  screenshotDeleted: boolean;
  /** When it was classified. */
  at: string;
}

interface ReplyRow {
  id: string;
  received_at: string;
  sender: string;
  class: string;
  run_id: string | null;
  job_id: string | null;
  company: string | null;
  role: string | null;
  needs_review: number;
  tracker: string;
  screenshot_deleted: number;
  at: string;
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
    // Several server processes (one per agent harness) may share the database: a writer
    // waits for another's transaction instead of failing with "database is locked".
    this.#db.exec("PRAGMA busy_timeout = 10000; PRAGMA journal_mode = WAL; PRAGMA synchronous = FULL; PRAGMA foreign_keys = ON;");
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
    this.#notePhase(id, "warm-up", ts);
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
    this.#notePhase(run.id, next ?? "finished", ts);
    return this.#mustGetRun(run.id);
  }

  /**
   * The open run, if it is running and in one of `phases`. Tools that do the work of one
   * phase call this first, so they cannot run out of order or while stopped.
   */
  runningRunIn(...phases: Phase[]): Run {
    const run = this.#openRun();
    if (run.status !== "running") throw new StateError(`Run ${run.id} is ${run.status}; resume it first.`);
    const allowed = phasesAllowing(phases);
    if (!allowed.includes(run.phase)) {
      const early = allowed.length > phases.length ? ", or earlier from phase discovery on while those phases are still open" : "";
      throw new StateError(`Run ${run.id} is in phase ${run.phase}; this tool works in phase ${phases.join(" or ")}${early}.`);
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
    const ts = this.#timestamp();
    this.#db
      .prepare("UPDATE jobs SET state = ?, reason = ?, updated_at = ? WHERE run_id = ? AND job_id = ?")
      .run(to, reason, ts, run.id, jobId);
    this.#db.prepare("INSERT INTO job_moves (run_id, job_id, state, at) VALUES (?, ?, ?, ?)").run(run.id, jobId, to, ts);
    return this.#mustGetJob(run.id, jobId);
  }

  /**
   * Jobs of the open run that were ever selected, wherever they are now: they count
   * against the nightly limit, so running selection and select_jobs never pick more.
   */
  selectedCount(): number {
    const run = this.#openRun();
    const row = this.#db
      .prepare(
        `SELECT COUNT(*) AS n FROM jobs WHERE run_id = ? AND (state NOT IN ('discovered', 'filtered', 'skipped')
           OR job_id IN (SELECT job_id FROM job_moves WHERE run_id = ? AND state = 'selected'))`,
      )
      .get(run.id, run.id) as { n: number };
    return row.n;
  }

  /** Every job state change of a run, in order, with its time. */
  jobMoves(runId: string): { jobId: string; state: JobState; at: string }[] {
    const rows = this.#db
      .prepare("SELECT job_id, state, at FROM job_moves WHERE run_id = ? ORDER BY seq")
      .all(runId) as unknown as { job_id: string; state: string; at: string }[];
    return rows.map((r) => ({ jobId: r.job_id, state: toJobState(r.state), at: r.at }));
  }

  /** When a run entered each phase, and "finished" when reporting was completed. */
  runPhases(runId: string): { phase: Phase | "finished"; at: string }[] {
    return (this.#db.prepare("SELECT phase, at FROM run_phases WHERE run_id = ? ORDER BY seq").all(runId) as unknown as {
      phase: Phase | "finished";
      at: string;
    }[]).map((r) => ({ phase: r.phase, at: r.at }));
  }

  #notePhase(runId: string, phase: Phase | "finished", at: string): void {
    this.#db.prepare("INSERT INTO run_phases (run_id, phase, at) VALUES (?, ?, ?)").run(runId, phase, at);
  }

  /** Notes that discovery read a source in the run, and takes it off the carry-over list. */
  markSourceRead(runId: string, key: string): void {
    this.#db.prepare("INSERT OR IGNORE INTO discovery_reads (run_id, key, at) VALUES (?, ?, ?)").run(runId, key, this.#timestamp());
    this.#db.prepare("DELETE FROM discovery_carryover WHERE key = ?").run(key);
  }

  /** The sources discovery read in the run, by key. */
  sourcesRead(runId: string): Set<string> {
    const rows = this.#db.prepare("SELECT key FROM discovery_reads WHERE run_id = ?").all(runId) as unknown as { key: string }[];
    return new Set(rows.map((r) => r.key));
  }

  /**
   * Sources discovery did not read before its time budget ran out: the next run reads
   * them first. A source already on the list keeps its place.
   */
  carryOver(runId: string, sources: { key: string; system: string; board: string }[]): void {
    const ts = this.#timestamp();
    const top = (this.#db.prepare("SELECT COALESCE(MAX(seq), 0) AS n FROM discovery_carryover").get() as { n: number }).n;
    const insert = this.#db.prepare(
      "INSERT OR IGNORE INTO discovery_carryover (key, system, board, run_id, at, seq) VALUES (?, ?, ?, ?, ?, ?)",
    );
    for (const [i, s] of sources.entries()) insert.run(s.key, s.system, s.board, runId, ts, top + i + 1);
  }

  /** The carried-over sources, oldest first. */
  carriedOver(): { key: string; system: string; board: string; at: string }[] {
    return this.#db
      .prepare("SELECT key, system, board, at FROM discovery_carryover ORDER BY seq")
      .all() as unknown as { key: string; system: string; board: string; at: string }[];
  }

  /** Opens a record of one discovery read (run_discovery or start_discovery) and returns its id. */
  startDiscoverySession(runId: string, sources: number): number {
    const res = this.#db
      .prepare("INSERT INTO discovery_sessions (run_id, started_at, sources) VALUES (?, ?, ?)")
      .run(runId, this.#timestamp(), sources);
    return Number(res.lastInsertRowid);
  }

  endDiscoverySession(id: number, end: { read: number; unread: number; outcome: string }): void {
    this.#db
      .prepare("UPDATE discovery_sessions SET ended_at = ?, read = ?, unread = ?, outcome = ? WHERE seq = ?")
      .run(this.#timestamp(), end.read, end.unread, end.outcome, id);
  }

  discoverySessions(runId: string): DiscoverySession[] {
    const rows = this.#db
      .prepare("SELECT started_at, ended_at, sources, read, unread, outcome FROM discovery_sessions WHERE run_id = ? ORDER BY seq")
      .all(runId) as unknown as { started_at: string; ended_at: string | null; sources: number; read: number; unread: number; outcome: string | null }[];
    return rows.map((r) => ({
      startedAt: r.started_at,
      endedAt: r.ended_at,
      sources: r.sources,
      read: r.read,
      unread: r.unread,
      outcome: r.outcome,
    }));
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

  /**
   * Hands `agent` a job to draft in the running run's tailoring phase: the job it
   * already holds (resumed), or else the best-ranked selected job, which moves to
   * drafting and is held by `agent` from then on. `folderFor` names the job's
   * application folder; it runs inside the claim, so two claims never pick the same
   * job or folder, even from two server processes. Undefined when no job is left.
   */
  claimJob(agent: string, folderFor: (job: Job, taken: Set<string>) => string): { job: Job; draft: Draft; resumed: boolean } | undefined {
    return this.transaction(() => {
      const run = this.runningRunIn("tailoring");
      const held = this.#db
        .prepare(
          `SELECT d.job_id FROM drafts d JOIN jobs j ON j.run_id = d.run_id AND j.job_id = d.job_id
           WHERE d.run_id = ? AND d.agent = ? AND j.state = 'drafting' ORDER BY d.claimed_at, d.job_id LIMIT 1`,
        )
        .get(run.id, agent) as { job_id: string } | undefined;
      if (held) {
        return { job: this.#mustGetJob(run.id, held.job_id), draft: this.#mustGetDraft(run.id, held.job_id), resumed: true };
      }
      const next = this.#db
        .prepare(
          `${JOB_SELECT} WHERE j.run_id = ? AND j.state = 'selected'
           ORDER BY j.score IS NULL, j.score DESC, p.posted_at IS NULL, p.posted_at DESC, j.job_id LIMIT 1`,
        )
        .get(run.id) as JobRow | undefined;
      if (!next) return undefined;
      const taken = new Set(
        (this.#db.prepare("SELECT app FROM drafts").all() as unknown as { app: string }[]).map((r) => r.app),
      );
      const app = folderFor(this.#toJob(next), taken);
      const job = this.moveJob(next.job_id, "drafting");
      this.#db
        .prepare("INSERT INTO drafts (run_id, job_id, agent, app, claimed_at) VALUES (?, ?, ?, ?, ?)")
        .run(run.id, next.job_id, agent, app, this.#timestamp());
      return { job, draft: this.#mustGetDraft(run.id, next.job_id), resumed: false };
    });
  }

  /**
   * The draft of a job the running run is tailoring, when `agent` holds it. Tools that
   * work on one draft call this first, so only the agent the job was handed to can.
   */
  heldDraft(jobId: string, agent: string): { job: Job; draft: Draft } {
    const run = this.runningRunIn("tailoring");
    const draft = this.#getDraft(run.id, jobId);
    if (!draft) throw new StateError(`Job ${jobId} was not handed to an agent in run ${run.id}; ask next_job for one.`);
    if (draft.agent !== agent) throw new StateError(`Job ${jobId} is held by agent ${draft.agent}, not ${agent}.`);
    const job = this.#mustGetJob(run.id, jobId);
    if (job.state !== "drafting") throw new StateError(`Job ${jobId} is ${job.state}, no longer drafting.`);
    return { job, draft };
  }

  /** The draft of a job in the latest run, or undefined when the job was never handed out. */
  draft(jobId: string): Draft | undefined {
    const run = this.latestRun();
    return run && this.#getDraft(run.id, jobId);
  }

  /** Records the front matter written to the job's job_posting.md and the intake answers in it. */
  setDraftPosting(jobId: string, frontMatter: object, intake: object): Draft {
    const run = this.#openRun();
    this.#db
      .prepare("UPDATE drafts SET front_matter = ?, intake = ? WHERE run_id = ? AND job_id = ?")
      .run(JSON.stringify(frontMatter), JSON.stringify(intake), run.id, jobId);
    return this.#mustGetDraft(run.id, jobId);
  }

  /** Records the fit rows and verdict the agent wrote into fit.md. */
  setDraftFit(jobId: string, fit: object): Draft {
    const run = this.#openRun();
    this.#db.prepare("UPDATE drafts SET fit = ? WHERE run_id = ? AND job_id = ?").run(JSON.stringify(fit), run.id, jobId);
    return this.#mustGetDraft(run.id, jobId);
  }

  /** Records one run of a Resumes/cv command for a job of the open run. */
  addCvRun(jobId: string, command: string, exitCode: number, result: object): CvRun {
    const run = this.#openRun();
    const res = this.#db
      .prepare("INSERT INTO cv_runs (run_id, job_id, command, exit_code, result, at) VALUES (?, ?, ?, ?, ?, ?)")
      .run(run.id, jobId, command, exitCode, JSON.stringify(result), this.#timestamp());
    return this.#cvRun(Number(res.lastInsertRowid));
  }

  /** Records a provisional item proposed for a job of the open run, with its class. */
  addProposal(jobId: string, p: { id: string; kind: string; critical: boolean; reasons: string[] }): Proposal {
    const run = this.#openRun();
    const at = this.#timestamp();
    this.#db
      .prepare("INSERT INTO proposals (run_id, job_id, item_id, kind, critical, reasons, at) VALUES (?, ?, ?, ?, ?, ?, ?)")
      .run(run.id, jobId, p.id, p.kind, p.critical ? 1 : 0, JSON.stringify(p.reasons), at);
    return { ...p, at };
  }

  /** Records a value written into the form of a job of the open run, with its provenance. */
  addFormValue(v: Omit<FormValue, "at">): FormValue {
    const run = this.#openRun();
    const at = this.#timestamp();
    this.#db
      .prepare(
        `INSERT INTO form_values (run_id, job_id, field, value, required, source, ref, match, confidence, resolved, matches_resolved, at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        run.id,
        v.jobId,
        v.field,
        v.value,
        v.required ? 1 : 0,
        v.source,
        v.ref,
        v.match,
        v.confidence,
        v.resolved,
        v.matchesResolved === null ? null : v.matchesResolved ? 1 : 0,
        at,
      );
    return { ...v, at };
  }

  /** The values written into a job's form in the latest run, in the order they were recorded. */
  formValues(jobId: string): FormValue[] {
    const run = this.latestRun();
    if (!run) return [];
    const rows = this.#db
      .prepare("SELECT * FROM form_values WHERE run_id = ? AND job_id = ? ORDER BY seq")
      .all(run.id, jobId) as unknown as FormValueRow[];
    return rows.map((r) => ({
      jobId: r.job_id,
      field: r.field,
      value: r.value,
      required: r.required === 1,
      source: r.source,
      ref: r.ref,
      match: r.match,
      confidence: r.confidence,
      resolved: r.resolved,
      matchesResolved: r.matches_resolved === null ? null : r.matches_resolved === 1,
      at: r.at,
    }));
  }

  /** The applying job `agent` holds in the running run, if any. */
  heldApplication(agent: string): Application | undefined {
    const run = this.runningRunIn("applying");
    const row = this.#db
      .prepare(
        `SELECT a.* FROM applications a JOIN jobs j ON j.run_id = a.run_id AND j.job_id = a.job_id
         WHERE a.run_id = ? AND a.agent = ? AND j.state = 'applying' ORDER BY a.claimed_at, a.job_id LIMIT 1`,
      )
      .get(run.id, agent) as ApplicationRow | undefined;
    return row && toApplication(row);
  }

  /** The applying job another agent than `agent` holds, if any: one application runs at a time. */
  otherApplication(agent: string): Application | undefined {
    const run = this.runningRunIn("applying");
    const row = this.#db
      .prepare(
        `SELECT a.* FROM applications a JOIN jobs j ON j.run_id = a.run_id AND j.job_id = a.job_id
         WHERE a.run_id = ? AND a.agent <> ? AND j.state = 'applying' LIMIT 1`,
      )
      .get(run.id, agent) as ApplicationRow | undefined;
    return row && toApplication(row);
  }

  /**
   * Moves the best released job to applying and hands it to `agent`, in one transaction
   * so two server processes never hand out one job. `target` names the job's system and
   * apply URL, or null to pass the job over for now (it stays released). A job handed out
   * before (released again after a flag) keeps the time Submit was clicked. Undefined
   * when no job is released or passed over, or another agent applies now.
   */
  claimApplication(agent: string, target: (job: Job) => { system: string; applyUrl: string } | null): Application | undefined {
    return this.transaction(() => {
      const run = this.runningRunIn("applying");
      if (this.otherApplication(agent) || this.heldApplication(agent)) return undefined;
      const released = this.#db
        .prepare(
          `${JOB_SELECT} LEFT JOIN applications a ON a.run_id = j.run_id AND a.job_id = j.job_id
           WHERE j.run_id = ? AND j.state = 'released'
           ORDER BY a.handoff IS NULL, j.score IS NULL, j.score DESC, p.posted_at IS NULL, p.posted_at DESC, j.job_id`,
        )
        .all(run.id) as unknown as JobRow[];
      let next: JobRow | undefined;
      let picked: { system: string; applyUrl: string } | null = null;
      for (const row of released) {
        picked = target(this.#toJob(row));
        if (picked) {
          next = row;
          break;
        }
      }
      if (!next || !picked) return undefined;
      const { system, applyUrl } = picked;
      this.moveJob(next.job_id, "applying");
      this.#db
        .prepare(
          `INSERT INTO applications (run_id, job_id, agent, system, apply_url, claimed_at) VALUES (?, ?, ?, ?, ?, ?)
           ON CONFLICT (run_id, job_id) DO UPDATE SET agent = excluded.agent, system = excluded.system,
             apply_url = excluded.apply_url, claimed_at = excluded.claimed_at, attempts = attempts + 1,
             open_check = NULL, steps = '[]', flag = NULL`,
        )
        .run(run.id, next.job_id, agent, system, applyUrl, this.#timestamp());
      return this.#mustGetApplication(run.id, next.job_id);
    });
  }

  /** A job's application in the latest run, or undefined when it was never handed out. */
  application(jobId: string): Application | undefined {
    const run = this.latestRun();
    if (!run) return undefined;
    const row = this.#db.prepare("SELECT * FROM applications WHERE run_id = ? AND job_id = ?").get(run.id, jobId) as
      | ApplicationRow
      | undefined;
    return row && toApplication(row);
  }

  setOpenCheck(jobId: string, check: object): Application {
    return this.#updateApplication(jobId, "open_check = ?", JSON.stringify(check));
  }

  addStep(jobId: string, url: string, note: string | null): Application {
    const app = this.#mustGetApplication(this.#openRun().id, jobId);
    const steps = [...app.steps, { url, note, at: this.#timestamp() }];
    return this.#updateApplication(jobId, "steps = ?", JSON.stringify(steps));
  }

  /**
   * Records that the agent is cleared to click Submit, once. Returns false when it was
   * recorded before (by an earlier attempt or before a crash), and changes nothing then.
   */
  markSubmitClicked(jobId: string): boolean {
    const run = this.#openRun();
    const res = this.#db
      .prepare("UPDATE applications SET submit_clicked_at = ? WHERE run_id = ? AND job_id = ? AND submit_clicked_at IS NULL")
      .run(this.#timestamp(), run.id, jobId);
    return Number(res.changes) === 1;
  }

  setSubmission(jobId: string, submission: object): Application {
    return this.#updateApplication(jobId, "submission = ?", JSON.stringify(submission));
  }

  setFlag(jobId: string, flag: object): Application {
    return this.#updateApplication(jobId, "flag = ?", JSON.stringify(flag));
  }

  setApplicationTracker(jobId: string, tracker: object): Application {
    return this.#updateApplication(jobId, "tracker = ?", JSON.stringify(tracker));
  }

  /** Sets or clears what Harsh left for the agent when it takes the job back. */
  setHandoff(jobId: string, handoff: Omit<Handoff, "at"> | null): Application {
    const value = handoff === null ? null : JSON.stringify({ ...handoff, at: this.#timestamp() });
    const run = this.#openRun();
    this.#db.prepare("UPDATE applications SET handoff = ? WHERE run_id = ? AND job_id = ?").run(value, run.id, jobId);
    return this.#mustGetApplication(run.id, jobId);
  }

  /** Marks the job's browser tab as held by Harsh, from now; agents leave the browser alone until releaseTab. */
  holdTab(jobId: string): Application {
    const run = this.#openRun();
    this.#db
      .prepare("UPDATE applications SET held_since = coalesce(held_since, ?) WHERE run_id = ? AND job_id = ?")
      .run(this.#timestamp(), run.id, jobId);
    return this.#mustGetApplication(run.id, jobId);
  }

  releaseTab(jobId: string): Application {
    const run = this.#openRun();
    this.#db.prepare("UPDATE applications SET held_since = NULL WHERE run_id = ? AND job_id = ?").run(run.id, jobId);
    return this.#mustGetApplication(run.id, jobId);
  }

  /** The application whose tab Harsh holds in the latest run, if any. */
  heldTab(): Application | undefined {
    const run = this.latestRun();
    if (!run) return undefined;
    const row = this.#db
      .prepare("SELECT * FROM applications WHERE run_id = ? AND held_since IS NOT NULL ORDER BY held_since LIMIT 1")
      .get(run.id) as ApplicationRow | undefined;
    return row && toApplication(row);
  }

  /** Every submitted application of every run, oldest submission first. */
  sentApplications(): SentApplication[] {
    const rows = this.#db
      .prepare(
        `SELECT a.run_id, a.job_id, a.system, a.apply_url, a.submission, d.app, d.front_matter, p.company AS posting_company, p.title AS posting_title
         FROM applications a
         JOIN jobs j ON j.run_id = a.run_id AND j.job_id = a.job_id AND j.state = 'submitted'
         LEFT JOIN drafts d ON d.run_id = a.run_id AND d.job_id = a.job_id
         LEFT JOIN postings p ON p.id = a.job_id`,
      )
      .all() as unknown as {
      run_id: string;
      job_id: string;
      system: string;
      apply_url: string;
      submission: string | null;
      app: string | null;
      front_matter: string | null;
      posting_company: string | null;
      posting_title: string | null;
    }[];
    const sent: SentApplication[] = [];
    for (const r of rows) {
      const submission = r.submission ? (JSON.parse(r.submission) as Record<string, unknown>) : {};
      const fm = r.front_matter ? (JSON.parse(r.front_matter) as Record<string, unknown>) : {};
      const company = typeof fm["company"] === "string" && fm["company"] ? fm["company"] : r.posting_company;
      const role = typeof fm["role"] === "string" && fm["role"] ? fm["role"] : r.posting_title;
      if (!company || typeof submission["at"] !== "string") continue;
      sent.push({
        runId: r.run_id,
        jobId: r.job_id,
        system: r.system,
        applyUrl: r.apply_url,
        company,
        role: role ?? "",
        folder: r.app ? `applications/${r.app}` : null,
        submittedAt: submission["at"],
        screenshot: typeof submission["screenshot"] === "string" ? submission["screenshot"] : null,
      });
    }
    return sent.sort((a, b) => a.submittedAt.localeCompare(b.submittedAt));
  }

  /** Forgets the screenshot path of a submission whose file was deleted. */
  clearScreenshot(runId: string, jobId: string): void {
    const row = this.#db.prepare("SELECT submission FROM applications WHERE run_id = ? AND job_id = ?").get(runId, jobId) as
      | { submission: string | null }
      | undefined;
    if (!row?.submission) return;
    const submission = { ...(JSON.parse(row.submission) as Record<string, unknown>), screenshot: null, screenshotDeletedAt: this.#timestamp() };
    this.#db.prepare("UPDATE applications SET submission = ? WHERE run_id = ? AND job_id = ?").run(JSON.stringify(submission), runId, jobId);
  }

  // ---- retention (issue #29) ----

  /** Jobs whose application is over: the latest run holding the job has it submitted or skipped. */
  finishedJobIds(): Set<string> {
    const rows = this.#db
      .prepare(
        `SELECT j.job_id FROM jobs j
         WHERE j.state IN ('submitted', 'skipped') AND j.rowid = (SELECT max(rowid) FROM jobs WHERE job_id = j.job_id)`,
      )
      .all() as unknown as { job_id: string }[];
    return new Set(rows.map((r) => r.job_id));
  }

  /** The flag screenshots the applications still point at. */
  flagScreenshots(): { runId: string; jobId: string; screenshot: string }[] {
    const rows = this.#db.prepare("SELECT run_id, job_id, flag FROM applications WHERE flag IS NOT NULL").all() as unknown as {
      run_id: string;
      job_id: string;
      flag: string;
    }[];
    const found: { runId: string; jobId: string; screenshot: string }[] = [];
    for (const r of rows) {
      const screenshot = (JSON.parse(r.flag) as Record<string, unknown>)["screenshot"];
      if (typeof screenshot === "string") found.push({ runId: r.run_id, jobId: r.job_id, screenshot });
    }
    return found;
  }

  /** Forgets the screenshot path of a flag whose file was deleted. */
  clearFlagScreenshot(runId: string, jobId: string): void {
    const row = this.#db.prepare("SELECT flag FROM applications WHERE run_id = ? AND job_id = ?").get(runId, jobId) as
      | { flag: string | null }
      | undefined;
    if (!row?.flag) return;
    const flag = { ...(JSON.parse(row.flag) as Record<string, unknown>), screenshot: null };
    this.#db.prepare("UPDATE applications SET flag = ? WHERE run_id = ? AND job_id = ?").run(JSON.stringify(flag), runId, jobId);
  }

  /** Drafts of jobs that failed while drafting (no application was ever started) since before `cutoff`. */
  failedDrafts(cutoff: string): { runId: string; jobId: string; app: string }[] {
    const rows = this.#db
      .prepare(
        `SELECT d.run_id, d.job_id, d.app FROM drafts d
         JOIN jobs j ON j.run_id = d.run_id AND j.job_id = d.job_id
         WHERE j.state = 'failed' AND j.updated_at < ?
           AND NOT EXISTS (SELECT 1 FROM applications a WHERE a.run_id = d.run_id AND a.job_id = d.job_id)
           AND NOT EXISTS (
             SELECT 1 FROM drafts o JOIN jobs oj ON oj.run_id = o.run_id AND oj.job_id = o.job_id
             WHERE o.app = d.app AND oj.state != 'failed')`,
      )
      .all(cutoff) as unknown as { run_id: string; job_id: string; app: string }[];
    return rows.map((r) => ({ runId: r.run_id, jobId: r.job_id, app: r.app }));
  }

  /**
   * Deletes the scraped postings of jobs that were never selected (no draft, no
   * application; discovered, filtered or skipped by discovery or selection) and that no
   * run touched and no board listed since before `cutoff`. Postings merged into one job
   * go together. Returns the job ids.
   */
  deleteUnselectedPostings(cutoff: string): string[] {
    const postings = this.#db.prepare("SELECT id, canonical_id, last_seen FROM postings").all() as unknown as {
      id: string;
      canonical_id: string | null;
      last_seen: string;
    }[];
    const jobs = new Map(
      (
        this.#db
          .prepare(
            `SELECT job_id, max(updated_at) AS updated,
               sum(CASE WHEN state IN ('discovered', 'filtered', 'skipped') THEN 0 ELSE 1 END) AS progressed
             FROM jobs GROUP BY job_id`,
          )
          .all() as unknown as { job_id: string; updated: string; progressed: number }[]
      ).map((r) => [r.job_id, r]),
    );
    const worked = new Set(
      (
        this.#db.prepare("SELECT job_id FROM drafts UNION SELECT job_id FROM applications").all() as unknown as { job_id: string }[]
      ).map((r) => r.job_id),
    );
    const groups = new Map<string, { ids: string[]; lastSeen: string }>();
    for (const p of postings) {
      const key = p.canonical_id ?? p.id;
      const group = groups.get(key) ?? { ids: [], lastSeen: "" };
      group.ids.push(p.id);
      if (p.last_seen > group.lastSeen) group.lastSeen = p.last_seen;
      groups.set(key, group);
    }
    const gone: string[] = [];
    const drop = this.#db.prepare("DELETE FROM postings WHERE id = ?");
    for (const [key, group] of groups) {
      const job = jobs.get(key);
      if (group.lastSeen >= cutoff || worked.has(key)) continue;
      if (job && (job.progressed > 0 || job.updated >= cutoff)) continue;
      for (const id of group.ids) drop.run(id);
      gone.push(key);
    }
    return gone;
  }

  hasReply(id: string): boolean {
    return this.#db.prepare("SELECT 1 FROM replies WHERE id = ?").get(id) !== undefined;
  }

  /** Records a classified reply once; a reply with the same id is left as it was. */
  addReply(reply: Omit<Reply, "at">): Reply {
    const at = this.#timestamp();
    this.#db
      .prepare(
        `INSERT OR IGNORE INTO replies (id, received_at, sender, class, run_id, job_id, company, role, needs_review, tracker, screenshot_deleted, at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        reply.id,
        reply.receivedAt,
        reply.from,
        reply.class,
        reply.runId,
        reply.jobId,
        reply.company,
        reply.role,
        reply.needsReview ? 1 : 0,
        JSON.stringify(reply.tracker),
        reply.screenshotDeleted ? 1 : 0,
        at,
      );
    return this.#mustGetReply(reply.id);
  }

  setReplyTracker(id: string, tracker: ReplyTracker): Reply {
    this.#db.prepare("UPDATE replies SET tracker = ? WHERE id = ?").run(JSON.stringify(tracker), id);
    return this.#mustGetReply(id);
  }

  /** Every reply read so far, newest first. */
  replies(): Reply[] {
    return (this.#db.prepare("SELECT * FROM replies ORDER BY received_at DESC, id").all() as unknown as ReplyRow[]).map(toReply);
  }

  #mustGetReply(id: string): Reply {
    const row = this.#db.prepare("SELECT * FROM replies WHERE id = ?").get(id) as ReplyRow | undefined;
    if (!row) throw new Error(`Reply ${id} vanished from the store.`);
    return toReply(row);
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
    add("applications", "held_since", "TEXT");
    add("applications", "handoff", "TEXT");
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

  #getDraft(runId: string, jobId: string): Draft | undefined {
    const row = this.#db.prepare("SELECT * FROM drafts WHERE run_id = ? AND job_id = ?").get(runId, jobId) as
      | DraftRow
      | undefined;
    if (!row) return undefined;
    const seqs = this.#db
      .prepare("SELECT max(seq) AS seq FROM cv_runs WHERE run_id = ? AND job_id = ? GROUP BY command ORDER BY seq")
      .all(runId, jobId) as unknown as { seq: number }[];
    const proposals = this.#db
      .prepare("SELECT * FROM proposals WHERE run_id = ? AND job_id = ? ORDER BY at, rowid")
      .all(runId, jobId) as unknown as ProposalRow[];
    const json = (v: string | null): Record<string, unknown> | null => (v === null ? null : (JSON.parse(v) as Record<string, unknown>));
    return {
      jobId: row.job_id,
      agent: row.agent,
      app: row.app,
      claimedAt: row.claimed_at,
      frontMatter: json(row.front_matter),
      intake: json(row.intake),
      fit: json(row.fit),
      commands: seqs.map((s) => this.#cvRun(Number(s.seq))),
      proposals: proposals.map((p) => ({
        id: p.item_id,
        kind: p.kind,
        critical: p.critical === 1,
        reasons: JSON.parse(p.reasons) as string[],
        at: p.at,
      })),
    };
  }

  #mustGetDraft(runId: string, jobId: string): Draft {
    const draft = this.#getDraft(runId, jobId);
    if (!draft) throw new Error(`Draft of job ${jobId} vanished from the store.`);
    return draft;
  }

  #cvRun(seq: number): CvRun {
    const row = this.#db.prepare("SELECT * FROM cv_runs WHERE seq = ?").get(seq) as CvRunRow | undefined;
    if (!row) throw new Error(`cv run ${seq} vanished from the store.`);
    return {
      seq: Number(row.seq),
      command: row.command,
      exitCode: Number(row.exit_code),
      at: row.at,
      result: JSON.parse(row.result) as Record<string, unknown>,
    };
  }

  #mustGetJob(runId: string, jobId: string): Job {
    const row = this.#db
      .prepare(`${JOB_SELECT} WHERE j.run_id = ? AND j.job_id = ?`)
      .get(runId, jobId) as JobRow | undefined;
    if (!row) throw new Error(`Job ${jobId} vanished from the store.`);
    return this.#toJob(row);
  }

  #mustGetApplication(runId: string, jobId: string): Application {
    const row = this.#db.prepare("SELECT * FROM applications WHERE run_id = ? AND job_id = ?").get(runId, jobId) as
      | ApplicationRow
      | undefined;
    if (!row) throw new StateError(`Job ${jobId} was not handed out for applying in run ${runId}.`);
    return toApplication(row);
  }

  #updateApplication(jobId: string, set: string, value: string): Application {
    const run = this.#openRun();
    this.#db.prepare(`UPDATE applications SET ${set} WHERE run_id = ? AND job_id = ?`).run(value, run.id, jobId);
    return this.#mustGetApplication(run.id, jobId);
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

function toReply(r: ReplyRow): Reply {
  return {
    id: r.id,
    receivedAt: r.received_at,
    from: r.sender,
    class: r.class as ReplyClass,
    runId: r.run_id,
    jobId: r.job_id,
    company: r.company,
    role: r.role,
    needsReview: r.needs_review === 1,
    tracker: JSON.parse(r.tracker) as ReplyTracker,
    screenshotDeleted: r.screenshot_deleted === 1,
    at: r.at,
  };
}

function toApplication(r: ApplicationRow): Application {
  const json = (s: string | null): Record<string, unknown> | null => (s === null ? null : (JSON.parse(s) as Record<string, unknown>));
  return {
    jobId: r.job_id,
    agent: r.agent,
    system: r.system,
    applyUrl: r.apply_url,
    claimedAt: r.claimed_at,
    attempts: r.attempts,
    openCheck: json(r.open_check),
    steps: JSON.parse(r.steps) as Application["steps"],
    submitClickedAt: r.submit_clicked_at,
    submission: json(r.submission),
    flag: json(r.flag),
    tracker: json(r.tracker),
    heldSince: r.held_since ?? null,
    handoff: (json(r.handoff ?? null) as Handoff | null) ?? null,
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
