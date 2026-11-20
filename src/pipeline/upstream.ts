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

/**
 * How long next_job and next_application hold an empty answer before returning it
 * (AUTOPILOT_LONG_POLL_SECONDS, default 45; 0 answers at once). An idle agent then costs one
 * call per ~45 s instead of a wait call and a retry every 60 s, and gets its job the second
 * it exists.
 */
export function longPollMs(): number {
  const seconds = Number(process.env["AUTOPILOT_LONG_POLL_SECONDS"] ?? 45);
  return Number.isFinite(seconds) && seconds > 0 ? Math.min(seconds, 55) * 1000 : 0;
}

/**
 * Calls `next` again, once a second, while it answers "no job, ask again later because an
 * earlier stage is still open" (wait.reason upstream), for up to longPollMs(). Any other answer
 * (a job, the end of the loop, a LISA hold) returns at once.
 */
export async function holdWhileUpstream<T extends { job: unknown; wait: { reason: string } | null }>(
  next: () => T | Promise<T>,
): Promise<T> {
  const deadline = Date.now() + longPollMs();
  for (;;) {
    const answer = await next();
    if (answer.job !== null || answer.wait?.reason !== "upstream") return answer;
    const left = deadline - Date.now();
    if (left <= 0) return answer;
    await new Promise((resolve) => setTimeout(resolve, Math.min(1000, left)));
  }
}
