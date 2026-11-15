// The run state machine and the per-job states, as named in the spec
// (docs/spec/job-autopilot-v1.md, "Pipeline MCP server").

export const PHASES = [
  "warm-up",
  "discovery",
  "selection",
  "tailoring",
  "applying",
  "reporting",
] as const;
export type Phase = (typeof PHASES)[number];

/** running: work may happen. stopped: halted by a stop, resumable. finished: reporting done. */
export const RUN_STATUSES = ["running", "stopped", "finished"] as const;
export type RunStatus = (typeof RUN_STATUSES)[number];

export const JOB_STATES = [
  "discovered",
  "filtered",
  "selected",
  "drafting",
  "drafted",
  "gated",
  "queued",
  "applying",
  "needs-you",
  "submitted",
  "failed",
  "skipped",
] as const;
export type JobState = (typeof JOB_STATES)[number];

/**
 * Allowed job state changes. `filtered`, `submitted` and `skipped` are final.
 * A job in `applying` goes back to `queued` only when an attempt is abandoned
 * before anything was submitted (for example after a crash).
 */
export const JOB_TRANSITIONS: Readonly<Record<JobState, readonly JobState[]>> = {
  discovered: ["filtered", "selected", "skipped"],
  filtered: [],
  selected: ["drafting", "skipped"],
  drafting: ["drafted", "failed", "skipped"],
  drafted: ["gated", "queued", "skipped"],
  gated: ["queued", "skipped"],
  queued: ["applying", "skipped"],
  applying: ["submitted", "needs-you", "failed", "queued"],
  "needs-you": ["queued", "submitted", "skipped"],
  submitted: [],
  failed: ["queued", "skipped"],
  skipped: [],
};

export function nextPhase(phase: Phase): Phase | undefined {
  return PHASES[PHASES.indexOf(phase) + 1];
}
