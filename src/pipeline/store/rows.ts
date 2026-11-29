// Database row shapes (snake_case, as SQLite returns them) and the functions that turn them
// into the types of types.ts. No queries.

import { JOB_STATES, type JobState, type Phase, type RunStatus } from "../states.ts";
import { type Posting } from "../../discovery/posting.ts";
import { type Run, type Application, type Landing, type Handoff, type SentApplication, type ReplyClass, type ReplyTracker, type Reply } from "./types.ts";

export interface FormValueRow {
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

export interface DraftRow {
  job_id: string;
  agent: string;
  app: string;
  claimed_at: string;
  front_matter: string | null;
  intake: string | null;
  fit: string | null;
}

export interface CvRunRow {
  seq: number;
  command: string;
  exit_code: number;
  result: string;
  at: string;
}

export interface ProposalRow {
  item_id: string;
  kind: string;
  critical: number;
  reasons: string;
  at: string;
}

export interface ApplicationRow {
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
  landing: string | null;
  document_warnings: string | null;
}

export interface ReplyRow {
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

export interface RunRow {
  id: string;
  dry_run: number;
  apply_only: number;
  phase: string;
  status: string;
  started_at: string;
  updated_at: string;
  stop_reason: string | null;
}

export interface JobRow {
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

export interface PostingRow {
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

export interface RegistryRow {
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

/** The row shape sentApplications and unprovenApplications select: an application with its draft and posting. */
export interface SentRow {
  run_id: string;
  job_id: string;
  system: string;
  apply_url: string;
  app: string | null;
  front_matter: string | null;
  posting_company: string | null;
  posting_title: string | null;
}

/** The sent-application view of a row: the draft's company and role win over the posting's. Null without a company. */
export function toSent(r: SentRow, submittedAt: string, screenshot: string | null): SentApplication | null {
  const fm = r.front_matter ? (JSON.parse(r.front_matter) as Record<string, unknown>) : {};
  const company = typeof fm["company"] === "string" && fm["company"] ? fm["company"] : r.posting_company;
  const role = typeof fm["role"] === "string" && fm["role"] ? fm["role"] : r.posting_title;
  if (!company) return null;
  return {
    runId: r.run_id,
    jobId: r.job_id,
    system: r.system,
    applyUrl: r.apply_url,
    company,
    role: role ?? "",
    folder: r.app ? `applications/${r.app}` : null,
    submittedAt,
    screenshot,
  };
}

/** A run from its row. */
export function toRun(row: RunRow): Run {
  return {
    id: row.id,
    dryRun: row.dry_run === 1,
    applyOnly: row.apply_only === 1,
    phase: row.phase as Phase,
    status: row.status as RunStatus,
    startedAt: row.started_at,
    updatedAt: row.updated_at,
    stopReason: row.stop_reason,
  };
}

/** A reply from its row. */
export function toReply(r: ReplyRow): Reply {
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

/** An application from its row, with the JSON columns parsed. */
export function toApplication(r: ApplicationRow): Application {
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
    landing: (json(r.landing ?? null) as Landing | null) ?? null,
    documentWarnings: r.document_warnings ? (JSON.parse(r.document_warnings) as string[]) : [],
  };
}

/** A posting from its row. */
export function toPosting(r: PostingRow): Posting {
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

/** Checks that a stored state is a known job state; throws on anything else. */
export function toJobState(value: string): JobState {
  if ((JOB_STATES as readonly string[]).includes(value)) return value as JobState;
  throw new Error(`Unknown job state in store: ${value}`);
}