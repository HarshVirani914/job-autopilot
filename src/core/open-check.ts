// The open check before tailoring: a posting read more than 6 hours earlier is asked for once
// more, and a closed one is dropped before anything is spent on it. At apply time the
// application page is the check, so nothing here runs then. Owns what is fresh; the request and
// the closed-posting rules are the applying modules'.

import type { DatabaseSync } from "node:sqlite";

import { checkOpen } from "../applying/open-check.ts";
import { applyOrigins, findRunbook, GENERIC, loadRunbook, rewrite } from "../applying/runbook.ts";
import { siteOfUrl } from "../boards/sites.ts";
import type { Posting } from "../discovery/posting.ts";
import { errorMessage } from "../util/error.ts";
import { transaction } from "./db.ts";
import { failJob } from "./failure.ts";
import type { CheckContext } from "./preflight/check.ts";
import type { Change } from "./runs.ts";
import { postingOfJob } from "./sourcing-store.ts";
import { advance, dropJob, jobRecord, markOpen } from "./stages.ts";

/** How old a read of a posting may be and still count as fresh enough not to check it is open. */
export const FRESH_MS = 6 * 3_600_000;

export const freshSince = (at: Date): string => new Date(at.getTime() - FRESH_MS).toISOString();

/** Takes a job whose posting was read recently enough past the open check without asking again; false when it has to be asked. */
export function passAsFresh(c: Change, jobId: string, posting: Pick<Posting, "lastSeen">): boolean {
  if (posting.lastSeen < freshSince(new Date(c.at))) return false;
  advance(c, jobId, "checked_open", { tookIn: { lastSeen: posting.lastSeen }, produced: { checked: false, why: "the posting was read less than 6 hours earlier" } });
  markOpen(c, jobId, posting.lastSeen);
  return true;
}

/** The jobs of a run's batch that wait for tailoring on a read that is too old. A held task is left alone. */
function stale(db: DatabaseSync, runId: string, at: Date): string[] {
  const rows = db
    .prepare(
      `SELECT j.number FROM core_jobs j JOIN core_postings p ON p.job = j.number AND p.outcome = 'selected'
       WHERE p.run = ? AND j.state IN ('selected', 'checked_open') AND (j.open_at IS NULL OR j.open_at < ?)
       AND NOT EXISTS (SELECT 1 FROM core_tasks t WHERE t.job = j.number AND t.state = 'held')
       ORDER BY p.score DESC, j.number`,
    )
    .all(Number(runId.slice(4)), freshSince(at)) as { number: number }[];
  return rows.map((r) => `job-${r.number}`);
}

export type OpenCheckPlaces = CheckContext & { runbooksDir: string };

/** Asks whether one job's posting is open: a closed one is dropped, any other answer lets the job go on. */
async function checkOne(db: DatabaseSync, places: OpenCheckPlaces, runId: string, jobId: string, change: (reason: string) => Change): Promise<void> {
  const { posting } = postingOfJob(db, runId, jobId);
  if (jobRecord(db, jobId).progress?.state === "selected" && transaction(db, () => passAsFresh(change("read recently"), jobId, posting))) return;
  // A portal's page is only opened in the browser, under its pacing; the application page is the check.
  if (siteOfUrl(posting.applyUrl, applyOrigins(places.env))) {
    return transaction(db, () => {
      if (!waits(db, jobId)) return;
      const c = change("a portal page is not asked again");
      if (jobRecord(db, jobId).progress?.state === "selected") advance(c, jobId, "checked_open", { tookIn: { lastSeen: posting.lastSeen }, produced: { checked: false, why: c.reason } });
      markOpen(c, jobId, c.at);
    });
  }
  const runbook = findRunbook(places.runbooksDir, posting.source, posting.applyUrl) ?? loadRunbook(places.runbooksDir, GENERIC);
  if (!runbook) throw new Error(`there is no runbook for ${posting.source}, and no generic one`);
  const check = await checkOpen(rewrite(applyOrigins(places.env), runbook, posting.applyUrl), runbook);
  transaction(db, () => {
    if (!waits(db, jobId)) return;
    if (check.status === "closed") return dropJob(change(`posting closed: ${check.detail}`), jobId, "posting_closed");
    const c = change(check.detail);
    if (jobRecord(db, jobId).progress?.state === "selected") advance(c, jobId, "checked_open", { tookIn: { lastSeen: posting.lastSeen }, produced: { checked: true, status: check.status, detail: check.detail } });
    markOpen(c, jobId, c.at);
  });
}

const waits = (db: DatabaseSync, jobId: string): boolean => ["selected", "checked_open"].includes(jobRecord(db, jobId).progress?.state ?? "");

/** Checks every stale job of the run's batch; one whose check fails is parked and the others go on. */
export async function checkStale(db: DatabaseSync, places: OpenCheckPlaces, runId: string, now: () => Date, signal: AbortSignal): Promise<void> {
  for (const jobId of stale(db, runId, now())) {
    if (signal.aborted) return;
    const change = (reason: string): Change => ({ db, who: "pipeline", reason, at: now().toISOString() });
    await checkOne(db, places, runId, jobId, change).catch((error: unknown) => {
      const failure = errorMessage(error);
      transaction(db, () => {
        if (waits(db, jobId)) failJob(change(failure), jobId, `the open check failed: ${failure}`, places);
      });
    });
  }
}
