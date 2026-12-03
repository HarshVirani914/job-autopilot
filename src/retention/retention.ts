// Retention. Step screenshots, agent logs, failed
// drafts and unselected scraped jobs are deleted when an application finishes and after
// 15 days at the latest, so personal data does not pile up. Never deleted: the sent CV and
// cover letter (they live in the application folder, which this module touches
// only for a failed draft), the confirmation screenshot of a submission (the reply module deletes
// it once its confirmation mail is matched) and the confirmation page.
//
// Deletion happens only under four known artefact folders (proof, staging, agent logs, the
// applications folder), by the rule of files.ts.

import { lstatSync } from "node:fs";
import { basename, join } from "node:path";

import type { RunStore } from "../pipeline/store.ts";
import { listDir, remove, removeIfEmpty, RETENTION_DAYS, sweepTree } from "./files.ts";

export { defaultLogsDir, RETENTION_DAYS } from "./files.ts";

const DAY_MS = 86_400_000;

/** Files of a proof folder that retention never deletes: see the header. */
const KEPT_PROOF_FILES: ReadonlySet<string> = new Set(["final.png", "confirmation.html"]);

export interface RetentionConfig {
  /** Submission proof and flag screenshots: {run}/{job}/... (applying/apply.ts). */
  proofDir: string;
  /** Each job's staged uploads: {job}/... (documents/staging.ts). */
  stagingDir: string;
  /** Where the agent harness writes its logs and step screenshots. */
  logsDir: string;
  /** The user data directory's applications folder, where drafts live. */
  applicationsDir: string;
}

export const RETENTION_KINDS = ["step-artefact", "staging", "agent-log", "failed-draft", "unselected-job"] as const;
export type RetentionKind = (typeof RETENTION_KINDS)[number];

export interface Deletion {
  kind: RetentionKind;
  /** The file or folder deleted, or the job id of a posting removed from the state database. */
  path: string;
}

export interface Retention {
  cutoff: string;
  days: number;
  deleted: Deletion[];
  counts: Record<RetentionKind, number>;
}

/** The sweep: everything of a finished application, and everything older than 15 days. */
export function runRetention(store: RunStore, config: RetentionConfig, now: Date): Retention {
  const cutoffMs = now.getTime() - RETENTION_DAYS * DAY_MS;
  const cutoff = new Date(cutoffMs).toISOString();
  const deleted: Deletion[] = [];
  const finished = store.retention.finishedJobIds();

  sweepProof(config, cutoffMs, finished, deleted);
  for (const entry of listDir(config.stagingDir)) {
    if ((finished.has(entry.name) || entry.mtimeMs < cutoffMs) && remove(config.stagingDir, entry.path)) {
      deleted.push({ kind: "staging", path: entry.path });
    }
  }
  for (const path of sweepTree(config.logsDir, cutoffMs)) deleted.push({ kind: "agent-log", path });

  const sent = new Set(store.proof.sentApplications().map((a) => a.folder));
  for (const draft of store.retention.failedDrafts(cutoff)) {
    // One folder name, never a sent application's, never anything outside the applications folder.
    if (draft.app !== basename(draft.app) || draft.app === "." || draft.app === "..") continue;
    if (sent.has(`applications/${draft.app}`)) continue;
    const folder = join(config.applicationsDir, draft.app);
    if (remove(config.applicationsDir, folder)) deleted.push({ kind: "failed-draft", path: folder });
  }
  for (const id of store.retention.deleteUnselectedPostings(cutoff)) deleted.push({ kind: "unselected-job", path: id });

  forgetDeletedFlagScreenshots(store);
  const counts = Object.fromEntries(RETENTION_KINDS.map((k) => [k, deleted.filter((d) => d.kind === k).length])) as Record<RetentionKind, number>;
  return { cutoff, days: RETENTION_DAYS, deleted, counts };
}

/**
 * An application finished (its submission was recorded): its step screenshots and
 * staged uploads go now. The confirmation screenshot and page stay, and so do the sent
 * CV and letter in the application folder.
 */
export function finishApplication(store: RunStore, config: RetentionConfig, runId: string, jobId: string): Deletion[] {
  const deleted: Deletion[] = [];
  for (const entry of listDir(join(config.proofDir, runId, jobId))) {
    if (KEPT_PROOF_FILES.has(entry.name)) continue;
    if (remove(config.proofDir, entry.path)) deleted.push({ kind: "step-artefact", path: entry.path });
  }
  const staged = join(config.stagingDir, jobId);
  if (remove(config.stagingDir, staged)) deleted.push({ kind: "staging", path: staged });
  forgetDeletedFlagScreenshots(store);
  return deleted;
}

/** A flag whose screenshot file is gone no longer points at it. */
function forgetDeletedFlagScreenshots(store: RunStore): void {
  for (const f of store.retention.flagScreenshots()) {
    try {
      lstatSync(f.screenshot);
    } catch {
      store.retention.clearFlagScreenshot(f.runId, f.jobId);
    }
  }
}

/** proof/{run}/{job}/: every file but the kept ones, once the job is finished or the file is old. */
function sweepProof(config: RetentionConfig, cutoffMs: number, finished: Set<string>, deleted: Deletion[]): void {
  for (const run of listDir(config.proofDir)) {
    if (!run.directory) continue;
    for (const job of listDir(run.path)) {
      const done = job.directory && finished.has(job.name);
      for (const entry of job.directory ? listDir(job.path) : [job]) {
        if (KEPT_PROOF_FILES.has(entry.name)) continue;
        if ((done || entry.mtimeMs < cutoffMs) && remove(config.proofDir, entry.path)) {
          deleted.push({ kind: "step-artefact", path: entry.path });
        }
      }
      removeIfEmpty(config.proofDir, job.path);
    }
    removeIfEmpty(config.proofDir, run.path);
  }
}
