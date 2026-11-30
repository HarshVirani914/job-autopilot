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
 * Whether two normalised company names are the same company: equal, or one is the start of
 * the other ("check24" and "check24 vergleichsportal"), or they share their first two words
 * ("huk coburg vvag" and "huk coburg versicherungsgruppe"). Boards and the tracker name one
 * company differently; one shared first word alone ("deutsche bank", "deutsche telekom") is not enough.
 */
export function sameCompany(a: string, b: string): boolean {
  if (a === "" || b === "") return false;
  if (a === b) return true;
  const x = a.split(" ");
  const y = b.split(" ");
  const shared = Math.min(x.length, y.length);
  let lead = 0;
  while (lead < shared && x[lead] === y[lead]) lead++;
  return lead === shared || lead >= 2;
}

/**
 * A matcher for discovery over `rows` (every row, whatever its status or archive flag: a role
 * that is drafted, applied to, rejected or interviewing is never applied to again). It
 * matches by the same apply URL, or by the same company (see sameCompany) and the same or a near-duplicate
 * role (see sameRole). A different team at the same company is not matched.
 */
export function postingMatcher(rows: TrackerEntry[], similarity: number): (posting: Posting) => TrackerEntry | undefined {
  return (p) => {
    const company = normaliseCompany(p.company);
    return rows.find(
      (r) =>
        (r.source_url !== "" && r.source_url === p.applyUrl) ||
        (sameCompany(normaliseCompany(r.company), company) && sameRole(r.role, p.title, similarity)),
    );
  };
}
