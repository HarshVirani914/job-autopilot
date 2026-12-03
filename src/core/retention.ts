// Retention of the core's own artefacts. What a finished job left on the way (step
// screenshots, staged uploads) goes at once; agent logs, unsent drafts and unselected
// postings after 15 days. Never deleted: a sent CV and letter, the confirmation screenshot
// and page, and the uploads of a job still open. Owns which of these are due.

import type { DatabaseSync } from "node:sqlite";
import { basename, join } from "node:path";
import { z } from "zod";

import { listDir, remove, removeIfEmpty, RETENTION_DAYS, sweepTree, defaultLogsDir } from "../retention/files.ts";
import { Settings } from "../settings/store.ts";
import type { Places } from "./command.ts";
import { transaction } from "./db.ts";
import { appendEvent } from "./events.ts";
import { environmentOf } from "./preflight/preflight.ts";
import type { Change } from "./runs.ts";

const KINDS = ["step-artefact", "staging", "agent-log", "failed-draft", "unselected-job"] as const;
type Kind = (typeof KINDS)[number];

export const retentionShape = z.strictObject({
  days: z.number(),
  cutoff: z.string(),
  deleted: z.array(z.strictObject({ kind: z.enum(KINDS), path: z.string() })),
  counts: z.record(z.enum(KINDS), z.number()),
});
export type Retention = z.infer<typeof retentionShape>;

/** Files of a proof folder that are the record of a submission. */
const PROOF: ReadonlySet<string> = new Set(["final.png", "confirmation.html"]);

export interface Folders {
  proof: string;
  staging: string;
  logs: string;
  applications: string;
}

/** Where the core's artefacts are. */
export function artefactFolders(places: Places): Folders {
  const settings = Settings.open(places.dataDir);
  try {
    const env = environmentOf(places, settings);
    return {
      proof: join(env["AUTOPILOT_PROOF"] || "runs/proof", "core"),
      staging: env["AUTOPILOT_STAGING"] || "runs/staging",
      logs: env["AUTOPILOT_LOGS"] || defaultLogsDir,
      applications: join(places.dataDir, "applications"),
    };
  } finally {
    settings.close();
  }
}

const ENDED = "('applied', 'skipped', 'closed')";

/** Deletes everything that is due now, and logs it when there was something. */
export function sweep(c: Change, folders: Folders): Retention {
  const cutoffMs = Date.parse(c.at) - RETENTION_DAYS * 86_400_000;
  const cutoff = new Date(cutoffMs).toISOString();
  const deleted: Retention["deleted"] = [];
  const gone = (kind: Kind, path: string): void => void deleted.push({ kind, path });
  const states = new Map((c.db.prepare("SELECT number, state FROM core_jobs").all() as { number: number; state: string }[]).map((j) => [`job-${j.number}`, j.state]));
  const ended = (id: string): boolean => ["applied", "skipped", "closed"].includes(states.get(id) ?? "");

  for (const run of listDir(folders.proof)) {
    for (const job of listDir(run.path)) {
      for (const file of listDir(job.path)) {
        if (!PROOF.has(file.name) && (ended(job.name) || file.mtimeMs < cutoffMs) && remove(folders.proof, file.path)) gone("step-artefact", file.path);
      }
      removeIfEmpty(folders.proof, job.path);
    }
    removeIfEmpty(folders.proof, run.path);
  }

  // The folder is shared with the current pipeline, whose jobs are named otherwise.
  for (const entry of listDir(folders.staging)) {
    if (!/^job-\d+$/.test(entry.name)) continue;
    const due = ended(entry.name) || (!states.has(entry.name) && entry.mtimeMs < cutoffMs);
    if (due && remove(folders.staging, entry.path)) gone("staging", entry.path);
  }

  for (const path of sweepTree(folders.logs, cutoffMs)) gone("agent-log", path);

  // A job the user says they applied to may have gone out with this very draft.
  const drafts = c.db
    .prepare(
      `SELECT a.folder FROM core_applications a JOIN core_jobs j ON j.number = a.job
       WHERE j.state IN ('skipped', 'closed') AND COALESCE(j.cause, '') <> 'already_applied'
       AND (SELECT MAX(at) FROM core_events e WHERE e.subject_kind = 'job' AND e.subject_id = 'job-' || j.number) < ?`,
    )
    .all(cutoff) as { folder: string }[];
  for (const { folder } of drafts) {
    if (folder !== basename(folder) || folder === "." || folder === "..") continue;
    const path = join(folders.applications, folder);
    if (remove(folders.applications, path)) gone("failed-draft", path);
  }

  const unselected = c.db
    .prepare(
      `DELETE FROM core_postings WHERE outcome <> 'selected' AND run IN
       (SELECT r.number FROM core_runs r JOIN core_sourcing s ON s.run = r.number WHERE r.started_at < ? AND s.state <> 'sourcing')
       RETURNING id`,
    )
    .all(cutoff) as { id: string }[];
  for (const { id } of unselected) gone("unselected-job", id);

  const counts = Object.fromEntries(KINDS.map((k) => [k, deleted.filter((d) => d.kind === k).length])) as Record<Kind, number>;
  if (deleted.length > 0) {
    const what = KINDS.filter((k) => counts[k] > 0).map((k) => `${counts[k]} ${k}`).join(", ");
    appendEvent(c.db, { subject: { kind: "artefacts", id: "retention" }, kind: "retention_ran", who: c.who, reason: c.reason, change: { from: null, to: `deleted ${what}` }, at: c.at });
  }
  return { days: RETENTION_DAYS, cutoff, deleted, counts };
}

/** The pipeline's own retention: when it starts, when a run starts and when a job ends. */
export function sweepWhenDue(db: DatabaseSync, places: Places, now: () => Date): () => Promise<void> {
  let swept: number | null = null;
  return async () => {
    const { n } = db
      .prepare(`SELECT COALESCE(MAX(id), 0) AS n FROM core_events WHERE kind = 'run_started' OR (subject_kind = 'job' AND json_extract(change, '$.to') IN ${ENDED})`)
      .get() as { n: number };
    if (n === swept) return;
    const folders = artefactFolders(places);
    transaction(db, () => sweep({ db, who: "pipeline", reason: "retention is due", at: now().toISOString() }, folders));
    swept = n;
  };
}
