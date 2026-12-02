// Which application system a job is applied on, and whether Otium has applied through it
// before. Owns that reading of an apply URL and of the ledger; the runbooks say which hosts
// belong to which system.

import type { DatabaseSync } from "node:sqlite";

import { findRunbook } from "../applying/runbook.ts";
import { siteOfUrl } from "../boards/sites.ts";
import { SITES } from "../pacing/config.ts";

/** Sources whose postings are only listed there; where they are applied to is the page the URL names. */
const LISTINGS: readonly string[] = [...SITES, "bundesagentur"];

/**
 * The system a posting is applied on: the one a runbook covers, else the job board whose
 * page it is, else the host of the page, so that unknown company sites are told apart.
 */
export function systemOf(runbooksDir: string, source: string, applyUrl: string): string {
  const runbook = findRunbook(runbooksDir, LISTINGS.includes(source) ? "" : source, applyUrl);
  if (runbook) return runbook.system;
  const site = siteOfUrl(applyUrl);
  if (site) return site;
  return URL.canParse(applyUrl) ? new URL(applyUrl).host : source;
}

/** Whether an application Otium submitted, in this pipeline or the earlier one, went through the system. */
export function systemUsed(db: DatabaseSync, runbooksDir: string, system: string): boolean {
  const here = db
    .prepare(
      `SELECT 1 FROM core_jobs j JOIN core_job_passes p ON p.number = j.number
       WHERE j.state = 'applied' AND p.stage IN ('staged', 'applied') AND json_extract(p.produced, '$.system') = ?`,
    )
    .get(system);
  if (here) return true;
  const submitted = db.prepare("SELECT url FROM core_ledger WHERE status = 'Submitted' AND url <> ''").all() as { url: string }[];
  return submitted.some(({ url }) => systemOf(runbooksDir, "", url) === system);
}
