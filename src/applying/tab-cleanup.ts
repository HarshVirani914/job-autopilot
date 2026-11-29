// Closing the tabs nobody needs once a run ends, so a night of applications does not leave
// a Chrome full of finished forms behind. A tab stays open while it shows a job that still
// needs the user (they may take it over from the review UI), one being applied to (a stopped
// run resumes there), or one the user handed back that no agent has finished yet (the next
// run, or Apply now, carries on in that tab).

import type { Application, RunStore } from "../pipeline/store.ts";
import { findJobTab } from "../review/handoff.ts";
import type { TabControl } from "../review/tabs.ts";

const KEEP = new Set(["needs-you", "applying"]);

/** Closes every tab of the browser that shows no job in KEEP; returns how many it closed. */
export async function closeIdleTabs(store: RunStore, tabs: TabControl): Promise<number> {
  const run = store.latestRun();
  if (!run) return 0;
  const list = await tabs.list();
  const kept = new Set<number>();
  const keep = (app: Application | undefined): void => {
    const tab = app && findJobTab(list, app);
    if (tab) kept.add(tab.index);
  };
  for (const job of store.jobs.jobs(run.id)) {
    const app = store.applications.application(job.id);
    if (KEEP.has(job.state) || (job.state === "released" && app?.handoff)) keep(app);
  }
  // Hand-backs waiting for a later run, from this run or an earlier one.
  for (const h of store.applications.pendingHandbacks()) keep(store.applications.applications(h.runId).find((a) => a.jobId === h.jobId));
  // From the highest index down, so the indexes still to close stay valid.
  const drop = list.map((t) => t.index).filter((i) => !kept.has(i)).sort((a, b) => b - a);
  for (const index of drop) await tabs.closeTab(index);
  return drop.length;
}
