// Reads the user's application tracker (applications/tracker.yml in the user data directory) to skip postings
// they already applied to (spec user story 13). The tracker is read-only here; it is
// changed only through the tracker module (src/cv/tracker.ts).
//
// Every row counts, whatever its status or archive flag: a role that is drafted,
// applied to, rejected or interviewing is never applied to again.

import { readFileSync } from "node:fs";

import { parse } from "yaml";

import { normaliseCompany, sameRole } from "./dedupe.ts";
import type { NormalisedPosting } from "./posting.ts";
import { errorMessage } from "../util/error.ts";

export interface TrackerRow {
  company: string;
  role: string;
  status: string;
  sourceUrl: string;
}

export class TrackerError extends Error {}

export function loadTracker(path: string): TrackerRow[] {
  let doc: unknown;
  try {
    doc = parse(readFileSync(path, "utf8"));
  } catch (error) {
    throw new TrackerError(`Cannot read the tracker ${path}: ${errorMessage(error)}`);
  }
  if (doc === null || doc === undefined) return [];
  if (!Array.isArray(doc)) throw new TrackerError(`The tracker ${path} is not a list of applications.`);
  return doc.map((row: unknown, i) => {
    const r = typeof row === "object" && row !== null ? (row as Record<string, unknown>) : {};
    const company = r["company"];
    const role = r["role"];
    if (typeof company !== "string" || typeof role !== "string") {
      throw new TrackerError(`Tracker row ${i + 1} in ${path} has no company or role.`);
    }
    return {
      company,
      role,
      status: typeof r["status"] === "string" ? r["status"] : "",
      sourceUrl: typeof r["source_url"] === "string" ? r["source_url"] : "",
    };
  });
}

/**
 * The tracker row this posting repeats, if any: the same apply URL, or the same
 * company and the same or a near-duplicate role (see sameRole). A different team at
 * the same company is not matched.
 */
export function trackedApplication(p: NormalisedPosting, rows: TrackerRow[], similarity: number): TrackerRow | undefined {
  const company = normaliseCompany(p.company);
  return rows.find(
    (r) =>
      (r.sourceUrl !== "" && r.sourceUrl === p.applyUrl) ||
      (normaliseCompany(r.company) === company && company !== "" && sameRole(r.role, p.title, similarity)),
  );
}
