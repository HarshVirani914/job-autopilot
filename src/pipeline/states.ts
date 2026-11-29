// The run state machine and the per-job states, as named in the spec
// (docs/spec/otium-v1.md, "Pipeline MCP server").

/** The run's phases, in order. */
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

/** Every state a job can be in; the allowed moves between them are listed below. */
export const JOB_STATES = [
  "discovered",
  "filtered",
  "selected",
  "drafting",
  "drafted",
  "released",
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
 * The overnight gate moves a drafted job to `released` (it may be applied to
 * unattended) or `queued` (held for the user, with the reasons). A queued job the user
 * approves is released. A job in `applying` goes back to `released` only when an
 * attempt is abandoned before anything was submitted (for example after a crash), and
 * to `skipped` when the open check finds the posting closed or a dry run reaches Submit.
 */
export const JOB_TRANSITIONS: Readonly<Record<JobState, readonly JobState[]>> = {
  discovered: ["filtered", "selected", "skipped"],
  filtered: [],
  selected: ["drafting", "skipped"],
  drafting: ["drafted", "failed", "skipped"],
  drafted: ["released", "queued", "skipped"],
  released: ["applying", "skipped"],
  queued: ["released", "skipped"],
  applying: ["submitted", "needs-you", "failed", "released", "skipped"],
  "needs-you": ["released", "submitted", "skipped"],
  submitted: [],
  failed: ["released", "queued", "skipped"],
  skipped: [],
};

/**
 * The pipelined run: tailoring and applying may start on jobs that are
 * ready while earlier stages are still open, so their tools also work in the phases
 * from discovery up to their own. The run's phase is then the earliest stage still
 * open; a stage's tools never work after its phase is completed.
 */
export const PIPELINED_PHASES: readonly Phase[] = ["tailoring", "applying"];

/** The phases a tool of `phases` works in: those, and for a pipelined phase every phase from discovery up to it. */
export function phasesAllowing(phases: readonly Phase[]): Phase[] {
  const from = PHASES.indexOf("discovery");
  const allowed = new Set<Phase>(phases);
  for (const phase of phases) {
    if (!PIPELINED_PHASES.includes(phase)) continue;
    for (const earlier of PHASES.slice(from, PHASES.indexOf(phase))) allowed.add(earlier);
  }
  return PHASES.filter((p) => allowed.has(p));
}

/** The phase after `phase`, or undefined when there is none. */
export function nextPhase(phase: Phase): Phase | undefined {
  return PHASES[PHASES.indexOf(phase) + 1];
}