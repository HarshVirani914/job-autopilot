// One run's jobs joined with their application record, as plain rows. The review summary and the
// acceptance checker both read this view (#135), so a change to the store's job or application tables
// breaks one place, and acceptance asserts what the user sees.

import type { JobState } from "./states.ts";
import type { RunStore } from "./store.ts";

export interface JobView {
  id: string;
  state: JobState;
  reason: string | null;
  company: string | null;
  title: string | null;
  /** Where each source of the job sends an applicant. */
  sourceUrls: string[];
  /** The application's URL, once one exists. */
  applyUrl: string | null;
  flag: Record<string, unknown> | null;
  openCheck: Record<string, unknown> | null;
  submission: Record<string, unknown> | null;
  tracker: Record<string, unknown> | null;
}

export function jobViews(store: RunStore, runId: string): JobView[] {
  const apps = new Map(store.applications.applications(runId).map((a) => [a.jobId, a]));
  return store.jobs.jobs(runId).map((j) => {
    const app = apps.get(j.id);
    return {
      id: j.id,
      state: j.state,
      reason: j.reason,
      company: j.company,
      title: j.title,
      sourceUrls: j.sources.map((s) => s.applyUrl),
      applyUrl: app?.applyUrl ?? null,
      flag: app?.flag ?? null,
      openCheck: app?.openCheck ?? null,
      submission: app?.submission ?? null,
      tracker: app?.tracker ?? null,
    };
  });
}
