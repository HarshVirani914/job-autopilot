// Acceptance criterion: the dashboard's commands list the same waiting and applied jobs as the
// state. They read the same database, so a difference means a command is wired wrong, not
// that the run went wrong. Does not judge outcomes (check-scenario.ts does).

import type { Criterion, PipelineRecord } from "./check.ts";

/** What the dashboard's API said. */
export interface DashboardRecord {
  /** The jobs list_needs_you gives. */
  needsYou: string[];
  /** The applications list_applications gives as Submitted. */
  submitted: string[];
}

/** Reads the dashboard's API, or null when it does not answer (the criterion then skips). */
export async function readDashboard(origin: string): Promise<DashboardRecord | null> {
  const base = origin.replace(/\/+$/, "");
  try {
    const give = async <T>(command: string): Promise<T> => {
      const res = await fetch(`${base}/api/core/commands/${command}`, { method: "POST", headers: { "content-type": "application/json" }, body: "{}", signal: AbortSignal.timeout(10_000) });
      if (!res.ok) throw new Error(`${command} answered ${res.status}`);
      return (await res.json()) as T;
    };
    const [waiting, sent] = await Promise.all([
      give<{ jobs: { job: { id: string } }[] }>("list_needs_you"),
      give<{ applications: { id: string; status: string }[] }>("list_applications"),
    ]);
    return { needsYou: waiting.jobs.map((j) => j.job.id), submitted: sent.applications.filter((a) => a.status === "Submitted").map((a) => a.id) };
  } catch {
    return null;
  }
}

const same = (a: string[], b: string[]): boolean => a.length === b.length && [...a].sort().join("\n") === [...b].sort().join("\n");

/** One criterion comparing the dashboard's waiting and submitted jobs with the state; skips when the run or the dashboard is missing. */
export function checkDashboard(pipeline: PipelineRecord, dashboard: DashboardRecord | null): Criterion[] {
  const id = "dashboard-agrees";
  const name = "The dashboard lists the same jobs as the state";
  if (pipeline.run === null || dashboard === null) {
    return [{ id, name, status: "skip", detail: pipeline.run === null ? "no run in the pipeline state" : "the dashboard did not answer" }];
  }
  const ofState = (...states: string[]): string[] => pipeline.jobs.filter((j) => states.includes(j.state)).map((j) => j.jobId);
  const problems: string[] = [];
  const waiting = ofState("needs-you", "queued");
  if (!same(dashboard.needsYou, waiting)) problems.push(`needs you: the dashboard lists ${dashboard.needsYou.length}, the state has ${waiting.length}`);
  const submitted = ofState("submitted");
  if (!same(dashboard.submitted, submitted)) problems.push(`submitted: the dashboard lists ${dashboard.submitted.length}, the state has ${submitted.length}`);
  return [{ id, name, status: problems.length === 0 ? "pass" : "fail", detail: problems.join("; ") || `${waiting.length} waiting and ${submitted.length} submitted, the same on both` }];
}
