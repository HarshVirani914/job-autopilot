// The pipelined run (issue #39): a stage that runs ahead of the run's phase waits while
// an earlier stage may still hand it work, instead of ending its loop.

import type { RunStore } from "./store.ts";

export interface UpstreamWait {
  reason: "upstream";
  detail: string;
  retryAfterSeconds: number;
}

const RETRY_SECONDS = 60;

/**
 * Why a tailoring agent with no selected job to take must ask again later: discovery
 * (or selection) is still open, so jobs may still be selected. null in phase tailoring,
 * when no job will be selected any more.
 */
export function tailoringUpstreamWait(store: RunStore): UpstreamWait | null {
  const run = store.latestRun();
  if (!run || (run.phase !== "discovery" && run.phase !== "selection")) return null;
  return {
    reason: "upstream",
    detail: `No selected job is waiting; the run is still in phase ${run.phase}, so more jobs may be selected. Ask again later.`,
    retryAfterSeconds: RETRY_SECONDS,
  };
}

/**
 * Why the applying agent with no released job to take must ask again later: before
 * phase applying, while discovery or selection is open or jobs are selected or
 * drafting. null in phase applying, or when nothing upstream is left.
 */
export function applyingUpstreamWait(store: RunStore): UpstreamWait | null {
  const run = store.latestRun();
  if (!run || run.phase === "applying") return null;
  const jobs = store.jobs(run.id);
  const count = (state: string): number => jobs.filter((j) => j.state === state).length;
  const drafted = count("drafted");
  const pending = count("selected") + count("drafting");
  const open = run.phase === "discovery" || run.phase === "selection";
  // Drafted jobs alone are no reason to wait: the caller gates them first, and one the
  // gate keeps drafted (its tracker write failed) must not hold the loop forever.
  if (!open && pending === 0) return null;
  const parts = [
    ...(open ? [`the run is still in phase ${run.phase}`] : []),
    ...(pending > 0 ? [`${pending} jobs are selected or drafting`] : []),
    ...(drafted > 0 ? [`${drafted} drafted jobs are not gated yet (gate_jobs releases them)`] : []),
  ];
  return {
    reason: "upstream",
    detail: `No released job is waiting, but more may come: ${parts.join("; ")}. Ask again later.`,
    retryAfterSeconds: RETRY_SECONDS,
  };
}
