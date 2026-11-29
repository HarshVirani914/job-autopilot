// Finding rows: by a user's query (the `tracker` command, the review UI) and by a discovered
// posting (so the autopilot never applies twice).

import { basename } from "node:path";

import { normaliseCompany, sameRole } from "../discovery/dedupe.ts";
import type { TrackerEntry } from "./entry.ts";

/** Rows matching a folder name, a folder path, or a case-insensitive part of "company role". */
export function matchEntries(entries: TrackerEntry[], query: string): TrackerEntry[] {
  const q = query.toLowerCase().trim();
  const byFolder = entries.filter((e) => e.folder && (basename(e.folder).toLowerCase() === q || e.folder.toLowerCase() === q));
  if (byFolder.length) return byFolder;
  return entries.filter((e) => `${e.company} ${e.role}`.toLowerCase().includes(q));
}

export interface Posting {
  company: string;
  title: string;
  applyUrl: string;
}

/**
 * A matcher for discovery over `rows` (every row, whatever its status or archive flag: a role
 * that is drafted, applied to, rejected or interviewing is never applied to again). It
 * matches by the same apply URL, or by the same company and the same or a near-duplicate
 * role (see sameRole). A different team at the same company is not matched.
 */
export function postingMatcher(rows: TrackerEntry[], similarity: number): (posting: Posting) => TrackerEntry | undefined {
  return (p) => {
    const company = normaliseCompany(p.company);
    return rows.find(
      (r) =>
        (r.source_url !== "" && r.source_url === p.applyUrl) ||
        (company !== "" && normaliseCompany(r.company) === company && sameRole(r.role, p.title, similarity)),
    );
  };
}
