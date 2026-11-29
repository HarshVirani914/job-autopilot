// The shapes the store modules return and accept: runs, jobs, applications, replies and the registry.
// Types only (plus a few constants); no database access.

import { type JobState, type Phase, type RunStatus } from "../states.ts";
import { type BoardStatus, type BoardSystem, type RegistrySource } from "../../discovery/registry.ts";
import { type Change } from "../../discovery/posting.ts";

/** A run as stored. */
export interface Run {
  id: string;
  dryRun: boolean;
  /** An apply-only run: it starts in phase applying and applies the approved and handed-back jobs only. */
  applyOnly: boolean;
  phase: Phase;
  status: RunStatus;
  startedAt: string;
  updatedAt: string;
  stopReason: string | null;
}

/** A job of a run joined with its posting, as listing tools show it. */
export interface Job {
  id: string;
  state: JobState;
  updatedAt: string;
  /** Why the job was filtered, skipped, failed or queued for the user; null otherwise. */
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

/** One board posting merged into a job. */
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

/** Narrows a registry listing; unset fields match everything. */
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
  /** The application folder's name under applications/ ({Company}_{Role}). */
  app: string;
  claimedAt: string;
  /** The front matter written to job_posting.md, intake answers included. */
  frontMatter: Record<string, unknown> | null;
  intake: Record<string, unknown> | null;
  /** The fit rows and verdict written to fit.md. */
  fit: Record<string, unknown> | null;
  /** The latest run of each CV command, oldest first. */
  commands: CvRun[];
  proposals: Proposal[];
}

/** One run of a CV command for a job. */
export interface CvRun {
  /** Increases with every command run, so the order of runs is known even with a fixed clock. */
  seq: number;
  command: string;
  exitCode: number;
  at: string;
  result: Record<string, unknown>;
}

/** A provisional library item proposed while tailoring a job. */
export interface Proposal {
  id: string;
  kind: string;
  critical: boolean;
  reasons: string[];
  at: string;
}

/** A value written into a job's application form, with where it came from. */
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

/**
 * One job's application in the browser: which agent holds it, the open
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
  /** How often the job was handed out; a job the user releases again after a flag gets another attempt. */
  attempts: number;
  openCheck: Record<string, unknown> | null;
  /** Every page recorded with record_step in the current attempt, oldest first. */
  steps: { url: string; note: string | null; at: string }[];
  /** Set once, when the agent was cleared to click Submit; never reset, so a resumed job is not submitted twice. */
  submitClickedAt: string | null;
  /** The proof of a submission: final URL, how success was detected, the saved files. */
  submission: Record<string, unknown> | null;
  /** Why the job needs the user, with the saved form progress. */
  flag: Record<string, unknown> | null;
  /** The last tracker write for the job: written, dry-run or failed with the error. */
  tracker: Record<string, unknown> | null;
  /** Since when the user holds the job's browser tab; agents leave the browser alone meanwhile. */
  heldSince: string | null;
  /** How the agent takes the job back from the user: continue from their page, or refill up to the blocking step. */
  handoff: Handoff | null;
  /**
   * A job-board posting's landing: pending until classify_landing has read
   * where the apply button led, then what it found there.
   */
  landing: Landing | null;
  /** Curated documents missing when the job's uploads were staged: left out, with a warning each. */
  documentWarnings: string[];
}

/** Where a job-board posting's apply button led, as classify_landing read it from the page. */
export interface Landing {
  status: "pending" | "classified";
  /** The page the agent was sent to: the posting, before its apply button was followed. */
  from: string;
  /** What the page was; null while pending. */
  kind: string | null;
  /** The page classify_landing read; null while pending. */
  url: string | null;
  detail: string | null;
  /**
   * How many pages were recorded before the page classify_landing read; the runbook's
   * step cap counts from that page on. Null while pending.
   */
  steps: number | null;
  at: string;
}

/**
 * Where a job found on a job board is applied to, found in selection before it is
 * tailored: the browser agent follows the posting to the employer's application
 * form. pending: being looked for. found: url is the application page (kind says what it
 * is). none: there is no way to apply the autopilot can use (detail says why); the job is
 * skipped and the next candidate takes its place.
 */
export interface Route {
  jobId: string;
  status: "pending" | "found" | "none";
  url: string | null;
  kind: string | null;
  /** The employer's own job description, read from its page on the way; null when none was read. */
  description: string | null;
  detail: string | null;
  at: string;
}

/** What the user's Resolve or Done left for the agent. */
/**
 * How long the user's hold on a tab blocks the browser: after an hour without Done the
 * hold lapses, so a tab they left at night cannot stop every other application.
 */
export const HOLD_LAPSE_MS = 60 * 60_000;

/** What the user left for the agent when handing a needs-you job back. */
export interface Handoff {
  /** continue: carry on from the page the user left the tab on. refill: fill the form up to the blocking page, then hand_over. */
  mode: "continue" | "refill";
  /** continue: the page the user left the tab on. refill: the blocking page. */
  url: string | null;
  /** The flag the job had when the user took it, restored by hand_over after a refill. */
  flag: Record<string, unknown> | null;
  /** What the user asks the agent to do for this job when they hand it back, or null. */
  note?: string | null;
  at: string;
}

/** A submitted application, from any run: what an employer's reply is matched against. */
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

/** What classify_replies can decide a reply is. */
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
  /** The mail's id at its provider. */
  id: string;
  receivedAt: string;
  from: string;
  class: ReplyClass;
  /** The application it answers, or null when no single application matched. */
  runId: string | null;
  jobId: string | null;
  company: string | null;
  role: string | null;
  /** The mail needs the user's eyes: it matched several applications, or reads as a rejection and an invite at once. */
  needsReview: boolean;
  tracker: ReplyTracker;
  screenshotDeleted: boolean;
  /** When it was classified. */
  at: string;
}

/** Model calls and tokens a run used, as the model proxy counted them. */
export interface RunUsage {
  calls: number;
  promptTokens: number;
  completionTokens: number;
  totalTokens: number;
}

/** An agent that called the pipeline's tools in a run: its MCP client name and when it was heard from. */
export interface RunAgent {
  name: string;
  firstSeen: string;
  lastSeen: string;
  calls: number;
}

/** The user's morning-review decision on a queued job. */
export type QueueDecision = "approved" | "skipped";

/** A job being applied to, with where its last step is (the review UI's live view). */
export interface ApplyingJob {
  id: string;
  company: string | null;
  title: string | null;
  page: string | null;
  step: string | null;
  at: string | null;
  handedBack: boolean;
}

/** A job the overnight gate queued for the user, with their morning-review decision. */
export interface QueuedJob {
  runId: string;
  job: Job;
  draft: Draft | null;
  decision: QueueDecision | null;
  decidedAt: string | null;
  /** The run an approved job was released into, once a later night took it. */
  releasedInRun: string | null;
  releasedAt: string | null;
}

/** What the user decided for a provisional library item, and what the promote command said. */
export interface ProvisionalDecision {
  itemId: string;
  decision: "approve" | "reject";
  edited: boolean;
  ok: boolean;
  output: string;
  at: string;
}

/** A request the current state does not allow; reported to the agent as a tool error. */
export class StateError extends Error {}