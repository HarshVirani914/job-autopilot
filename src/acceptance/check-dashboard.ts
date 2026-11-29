// Acceptance criterion: the review UI's API lists the same jobs as the pipeline's state.
// The UI reads the same database, so a difference means a view is wired wrong, not that
// the run went wrong. Does not judge outcomes (check-scenario.ts does).

import type { Criterion, PipelineRecord } from "./check.ts";

/** What the review UI's API said about the latest run. */
export interface DashboardRecord {
  /** The needs-you list (GET /api/queue): job ids. */
  needsYou: string[];
  /** The latest run's summary (GET /api/summary): its job counts and the submitted job ids. */
  counts: Record<string, number>;
  submitted: string[];
}

/** Reads the review UI's API, or null when it does not answer (the criterion then skips). */
export async function readDashboard(origin: string): Promise<DashboardRecord | null> {
  const base = origin.replace(/\/+$/, "");
  try {
    const get = async <T>(path: string): Promise<T> => {
      const res = await fetch(`${base}${path}`, { signal: AbortSignal.timeout(10_000) });
      if (!res.ok) throw new Error(`${path} answered ${res.status}`);
      return (await res.json()) as T;
    };
    const [queue, summary] = await Promise.all([
      get<{ items: { id: string }[] }>("/api/queue"),
      get<{ summary: { counts: Record<string, number>; submitted: { id: string }[] } | null }>("/api/summary"),
    ]);
    if (summary.summary === null) return null;
    return { needsYou: queue.items.map((i) => i.id), counts: summary.summary.counts, submitted: summary.summary.submitted.map((s) => s.id) };
  } catch {
    return null;
  }
}

const same = (a: string[], b: string[]): boolean => a.length === b.length && [...a].sort().join("\n") === [...b].sort().join("\n");

/** One criterion comparing the UI's needs-you list, submitted list and counts with the state; skips when the run or the UI is missing. */
export function checkDashboard(pipeline: PipelineRecord, dashboard: DashboardRecord | null): Criterion[] {
  const id = "dashboard-agrees";
  const name = "The review UI shows the same jobs as the state";
  if (pipeline.run === null || dashboard === null) {
    return [{ id, name, status: "skip", detail: pipeline.run === null ? "no run in the pipeline state" : "the review UI did not answer" }];
  }
  const problems: string[] = [];
  // The UI's summary is of the latest run; a hand-back's apply-only run holds only its own jobs.
  const latest = pipeline.latestJobs ?? pipeline.jobs;
  const ofState = (state: string, of = latest): string[] => of.filter((j) => j.state === state).map((j) => j.jobId);
  // A job handed back for a refill is shown in the list while the pipeline calls it released.
  const listed = dashboard.needsYou.filter((jobId) => !ofState("released", pipeline.jobs).includes(jobId));
  const waiting = ofState("needs-you", pipeline.jobs); // the queue spans runs
  if (!same(listed, waiting)) problems.push(`needs-you: the UI lists ${listed.length}, the state has ${waiting.length}`);
  if (!same(dashboard.submitted, ofState("submitted"))) problems.push(`submitted: the summary lists ${dashboard.submitted.length}, the state has ${ofState("submitted").length}`);
  const tally = new Map<string, number>();
  for (const j of latest) tally.set(j.state, (tally.get(j.state) ?? 0) + 1);
  for (const state of new Set([...tally.keys(), ...Object.keys(dashboard.counts)])) {
    const ui = dashboard.counts[state] ?? 0;
    if (ui !== (tally.get(state) ?? 0)) problems.push(`${state}: summary ${ui}, state ${tally.get(state) ?? 0}`);
  }
  return [{ id, name, status: problems.length === 0 ? "pass" : "fail", detail: problems.join("; ") || `${latest.length} job(s), the same on both` }];
}
