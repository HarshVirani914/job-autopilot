// The user's edits to the cover letter of a job that waits for their approval: showing its
// paragraphs, rewriting them, and rebuilding and checking the documents, which go back as
// they were when a check fails. Owns the edit and its lock; the facts rule is the truth
// check's, and staging the new files is the pipeline's.

import { cpSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { z } from "zod";

import { errorMessage } from "../util/error.ts";
import type { Places } from "./command.ts";
import { openCoreDatabase } from "./db.ts";
import { appendEvent } from "./events.ts";
import { Refusal } from "./refusal.ts";
import type { Change } from "./runs.ts";
import { approveJob, editStarted, jobRecord } from "./stages.ts";
import { applicationFor, applyingPlaces, checkFolderWith, letterIn, recordCvRuns, rewriteLetter, type Applying, type CvCommand, type CvResult } from "./work/tailor.ts";

export const paragraphShape = z.strictObject({ index: z.number().int(), heading: z.string(), text: z.string() });

const waits = (db: DatabaseSync, jobId: string): boolean => {
  const progress = jobRecord(db, jobId).progress;
  return progress?.state === "needs_you" && progress.approval === "asked";
};

/** A job's cover letter, and whether it may be edited now; refused when it has none. */
export function letterOf(db: DatabaseSync, places: Places, jobId: string): { jobId: string; paragraphs: z.infer<typeof paragraphShape>[]; editable: boolean } {
  const application = applicationFor(db, jobId);
  const applying = applyingPlaces(places);
  let paragraphs: z.infer<typeof paragraphShape>[] | null = null;
  try {
    if (application) paragraphs = letterIn(applying, application.folder);
  } catch (error) {
    throw new Refusal(`The letter of ${jobId} cannot be read: ${errorMessage(error)}`);
  }
  if (!paragraphs) throw new Refusal(`Job ${jobId} has no cover letter.`);
  return { jobId, paragraphs, editable: waits(db, jobId) };
}

export interface Editing {
  applying: Applying;
  folder: string;
}

/** Takes the edit of a waiting job's letter; refused for any other job, or while one is being made. */
export function startEdit(c: Change, places: Places, jobId: string): Editing {
  if (!waits(c.db, jobId)) throw new Refusal(`Job ${jobId} does not wait for your approval, so its letter is not edited.`);
  const { folder } = applicationFor(c.db, jobId) ?? {};
  const applying = applyingPlaces(places);
  if (!folder) throw new Refusal(`Job ${jobId} has no cover letter.`);
  editStarted(c, jobId);
  return { applying, folder };
}

const CHECKS: CvCommand[] = ["check-truth", "build", "ats-check"];

export type Edited = { problem: null; runs: CvResult[] } | { problem: string };

const release = (dataDir: string, jobId: string): void => {
  const db = openCoreDatabase(dataDir);
  try {
    db.prepare("DELETE FROM core_edits WHERE job = ?").run(Number(jobId.slice(4)));
  } finally {
    db.close();
  }
};

/** Writes the new wording and checks it; a failure puts the application folder back and releases the job. */
export async function makeEdit({ applying, folder }: Editing, places: Places, jobId: string, changes: { index: number; text: string }[]): Promise<Edited> {
  const appDir = join(applying.paths.dataDir, "applications", folder);
  const backup = mkdtempSync(join(tmpdir(), "otium-letter-"));
  cpSync(appDir, backup, { recursive: true });
  let problem: string;
  try {
    rewriteLetter(applying, folder, changes);
    const runs: CvResult[] = [];
    for (const command of CHECKS) {
      const result = await checkFolderWith(applying, folder, command);
      runs.push(result);
      if (!result.ok) break;
    }
    const failed = runs.find((r) => !r.ok);
    if (!failed) {
      // The staged uploads hold the old letter; the pipeline makes them again.
      rmSync(join(applying.stagingDir, jobId), { recursive: true, force: true });
      rmSync(backup, { recursive: true, force: true });
      return { problem: null, runs };
    }
    problem = `${failed.command} failed: ${(failed.truth?.errors.join("; ") || failed.stderr || failed.stdout).trim()}`;
  } catch (error) {
    problem = errorMessage(error);
  }
  rmSync(appDir, { recursive: true, force: true });
  cpSync(backup, appDir, { recursive: true });
  rmSync(backup, { recursive: true, force: true });
  release(places.dataDir, jobId);
  return { problem };
}

/** Records a checked edit and, when asked, approves the job; refused with what the check said otherwise. */
export function finishEdit(c: Change, jobId: string, edited: Edited, approve: boolean): void {
  if (edited.problem !== null) throw new Refusal(`The letter of ${jobId} is unchanged: ${edited.problem}`);
  recordCvRuns(c.db, jobId, edited.runs, edited.runs.find((r) => r.command === "check-truth")?.truth ?? null);
  c.db.prepare("DELETE FROM core_edits WHERE job = ?").run(Number(jobId.slice(4)));
  appendEvent(c.db, { subject: { kind: "job", id: jobId }, kind: "job_letter_edited", who: c.who, reason: c.reason, change: { from: null, to: "edited" }, at: c.at });
  if (approve && waits(c.db, jobId)) approveJob(c, jobId);
}
