// What applying to a job recorded: the pages counted, the click on Submit, every value written
// into the form and the proof. It outlives a task, so a clicked Submit is never forgotten.
// Owns the record's shape; moves no job.

import type { DatabaseSync } from "node:sqlite";
import { z } from "zod";

import { VALUE_SOURCES } from "../answers/resolve.ts";

export const answerShape = z.strictObject({
  field: z.string(),
  value: z.string(),
  required: z.boolean(),
  source: z.enum(VALUE_SOURCES),
  /** The entry, profile field or text the value rests on. */
  ref: z.string(),
  confidence: z.number(),
  /** What the source says, where the pipeline can look it up, and whether the written value equals it. */
  resolved: z.string().nullable(),
  matchesResolved: z.boolean().nullable(),
});
export type Answered = z.infer<typeof answerShape>;

export const proofShape = z.strictObject({
  /** The runbook's rule that showed success, or mail. */
  by: z.string(),
  /** The page after Submit; empty for a confirmation mail that came later. */
  url: z.string(),
  screenshot: z.string().nullable(),
  page: z.string().nullable(),
  mail: z.strictObject({ id: z.string(), from: z.string(), receivedAt: z.string() }).nullable(),
});
export type Proof = z.infer<typeof proofShape>;

export interface Attempt {
  /** The task the counted pages belong to; another task counts afresh. */
  task: string;
  steps: string[];
  submitClickedAt: string | null;
  /** The run whose dry run stopped before Submit. */
  dryRun: string | null;
  proof: Proof | null;
  answers: Answered[];
  /** The required questions the answer bank lacked when asked. */
  unanswered: string[];
}

const NONE: Attempt = { task: "", steps: [], submitClickedAt: null, dryRun: null, proof: null, answers: [], unanswered: [] };

/** What is recorded for a job, empty before anything is. */
export function attemptOf(db: DatabaseSync, jobId: string): Attempt {
  const row = db.prepare("SELECT attempt FROM core_applications WHERE job = ? ORDER BY run DESC LIMIT 1").get(Number(jobId.slice(4))) as { attempt: string | null } | undefined;
  return row?.attempt ? { ...NONE, ...(JSON.parse(row.attempt) as Partial<Attempt>) } : NONE;
}

export function keepAttempt(db: DatabaseSync, jobId: string, attempt: Attempt): void {
  db.prepare("UPDATE core_applications SET attempt = ? WHERE job = ?").run(JSON.stringify(attempt), Number(jobId.slice(4)));
}
