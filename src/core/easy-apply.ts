// The Easy Apply an agent has in hand, for the browser guard: LinkedIn pages may be acted on only
// then, on that posting, with that job's uploads. Owns nothing and reads the core's records; it
// must not import the stages, which would load them before their list.

import type { DatabaseSync } from "node:sqlite";

import { EASY_APPLY } from "../applying/classify-page.ts";
import type { EasyApplyHold } from "../boards/guard.ts";
import { readStaging } from "../documents/stage-files.ts";
import { routeOf } from "./routes.ts";
import { latestRun } from "./runs.ts";

/** The held apply task's Easy Apply; null with no running run, no such task or another system. */
export function easyApplyHold(db: DatabaseSync, stagingDir: string): EasyApplyHold | null {
  if (latestRun(db)?.status !== "running") return null;
  const held = db.prepare("SELECT job FROM core_tasks WHERE state = 'held' AND kind = 'apply'").get() as { job: number } | undefined;
  if (!held) return null;
  const jobId = `job-${held.job}`;
  const route = routeOf(db, jobId);
  if (route?.system !== EASY_APPLY) return null;
  const row = db.prepare("SELECT attempt FROM core_applications WHERE job = ?").get(held.job) as { attempt: string | null } | undefined;
  const clicked = row?.attempt ? (JSON.parse(row.attempt) as { submitClickedAt: string | null }).submitClickedAt : null;
  const staging = readStaging({ stagingDir }, jobId);
  const uploads = staging ? [...staging.documents.map((d) => d.path), staging.anlagen.path] : [];
  return { postingUrl: route.url, uploads, submitCleared: clicked !== null };
}
