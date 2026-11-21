// Closing the tabs nobody needs once a run ends, so a night of applications does not leave
// a Chrome full of finished forms behind. A tab stays open while it shows a job that still
// needs Harsh (he may take it over from the review UI) or one being applied to (a stopped
// run resumes there).

import type { RunStore } from "../pipeline/store.ts";
import { findJobTab } from "../review/handoff.ts";
import type { TabControl } from "../review/tabs.ts";

const KEEP = new Set(["needs-you", "applying"]);

/** Closes every tab of the browser that shows no job in KEEP; returns how many it closed. */
export async function closeIdleTabs(store: RunStore, tabs: TabControl): Promise<number> {
  const run = store.latestRun();
  if (!run) return 0;
  const list = await tabs.list();
  const kept = new Set<number>();
  for (const job of store.jobs(run.id)) {
    if (!KEEP.has(job.state)) continue;
    const app = store.application(job.id);
    const tab = app && findJobTab(list, app);
    if (tab) kept.add(tab.index);
  }
  // From the highest index down, so the indexes still to close stay valid.
  const drop = list.map((t) => t.index).filter((i) => !kept.has(i)).sort((a, b) => b - a);
  for (const index of drop) await tabs.closeTab(index);
  return drop.length;
}
