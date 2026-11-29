// Selection: keep the top N discovered jobs of the run by score.

import { type Job, type RunStore } from "../pipeline/store.ts";

export interface SelectionReport {
  limit: number;
  selected: string[];
  skipped: string[];
  /** Jobs whose application page the browser agent finds before they are selected (#108): next_route hands them out. */
  routing: string[];
}

/** Discovered jobs by rank: score, then newest posted date, then id. */
export function rankJobs<J extends { score: number | null; postedAt: string | null; id: string }>(jobs: J[]): J[] {
  return [...jobs].sort(
    (a, b) => (b.score ?? -1) - (a.score ?? -1) || (b.postedAt ?? "").localeCompare(a.postedAt ?? "") || a.id.localeCompare(b.id),
  );
}

/**
 * Keeps the top `limit` discovered jobs of the run and skips the rest. Jobs rank by
 * score, then newest posted date, then id. Jobs already selected (early, during
 * discovery, or by an earlier call), wherever they are now, count toward the limit, so a
 * repeated call changes nothing and the run never selects more than the limit.
 *
 * With `needsRoute` (#108), a top job found on a job board is not selected yet: its route
 * is set pending, and it is selected once the browser agent has found its application
 * page (record_route). Pending routes hold their place in the top `limit`; while any is
 * pending the jobs below stay discovered as spares, so a job without an application page
 * is replaced by the next best. Only when none is pending is the rest skipped.
 */
export function selectJobs(store: RunStore, limit: number, needsRoute?: (job: Job) => boolean): SelectionReport {
  const run = store.lookup.runningIn("selection");
  return store.transaction(() => {
    const jobs = store.jobs.inRun(run.id);
    const already = store.jobs.selectedCount();
    const discovered = jobs.filter((j) => j.state === "discovered");
    const pending = needsRoute ? discovered.filter((j) => store.applications.route(j.id)?.status === "pending") : [];
    const ranked = rankJobs(discovered.filter((j) => !pending.includes(j) && store.applications.route(j.id) === undefined));
    let room = Math.max(0, limit - already - pending.length);
    const report: SelectionReport = { limit, selected: [], skipped: [], routing: pending.map((j) => j.id) };
    const spares: Job[] = [];
    for (const job of ranked) {
      if (room > 0) {
        room--;
        if (needsRoute?.(job)) {
          store.applications.setRoute(job.id, { status: "pending" });
          report.routing.push(job.id);
        } else {
          store.jobs.moveJob(job.id, "selected");
          report.selected.push(job.id);
        }
      } else spares.push(job);
    }
    if (report.routing.length > 0) return report;
    for (const [i, job] of spares.entries()) {
      const score = job.score === null ? "no score" : `score ${job.score}`;
      store.jobs.moveJob(job.id, "skipped", `selection: ranked ${already + report.selected.length + i + 1} (${score}), below the top ${limit}`);
      report.skipped.push(job.id);
    }
    return report;
  });
}
