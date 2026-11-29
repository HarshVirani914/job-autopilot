// Postings the browser agent read on a job board: stored like any other source's (normalised,
// merged, checked against the tracker and hard filters, scored). A posting that links to a
// company's own application page is applied to there; one without is applied to where its
// apply button leads, on LinkedIn through Easy Apply.

import { discoveryContext, storeBoard, type DiscoveryConfig } from "../discovery/discover.ts";
import { noteInRegistry } from "../discovery/registry-ops.ts";
import { normalised, type BoardResult, type NormalisedPosting } from "../discovery/posting.ts";
import type { BoardSystem } from "../discovery/registry.ts";
import type { RunStore } from "../pipeline/store.ts";
import { siteOfUrl, type Site, type SiteOrigins } from "./sites.ts";

/** One posting as the agent read it on a board page. */
export interface BoardPostingInput {
  /** The board's own id for the posting. */
  id: string;
  /** The posting's page on the board. */
  url: string;
  title: string;
  company: string;
  location: string;
  description: string;
  postedAt: string | null;
  /** The company's own application page the posting links to, if any. */
  companyApplyUrl: string | null;
}

/** Where a board posting is applied to: the company's page, or the board itself (under its cap). */
export type ApplyOn = "company" | "board";

/** What was stored for one recorded posting, and where it will be applied to. */
export interface RecordedPosting {
  /** The board's own id, as given. */
  sourceId: string;
  /** The stored posting's id. */
  id: string;
  /** The job the posting belongs to (another source's job when it merged into one). */
  jobId: string;
  state: string | null;
  reason: string | null;
  applyOn: ApplyOn;
  applyUrl: string;
  /** Why a given company_apply_url was not used. */
  note: string | null;
}

/** Counts for one record call, the postings stored, and the inputs refused with a reason. */
export interface BoardRecordReport {
  site: Site;
  found: number;
  added: number;
  changed: number;
  merged: number;
  tracked: number;
  filtered: number;
  /** Company boards named by the postings' application pages, added to the registry as discovered. */
  discovered: { system: BoardSystem; board: string }[];
  rejected: { entry: string; reason: string }[];
  postings: RecordedPosting[];
}

/** Stores the postings read on one board's page. Needs phase discovery; an input on another site's URL or with an unparseable date is rejected, not stored. */
export function recordBoardPostings(
  store: RunStore,
  config: DiscoveryConfig,
  origins: SiteOrigins,
  site: Site,
  inputs: BoardPostingInput[],
): BoardRecordReport {
  const run = store.lookup.runningIn("discovery");
  const rejected: BoardRecordReport["rejected"] = [];
  const postings: NormalisedPosting[] = [];
  const applyOn = new Map<string, { applyOn: ApplyOn; note: string | null }>();
  for (const input of inputs) {
    const entry = `${site} ${input.id}`;
    if (siteOfUrl(input.url, origins) !== site) {
      rejected.push({ entry, reason: `url ${input.url} is not a ${site} page` });
      continue;
    }
    let postedAt: string | null = null;
    if (input.postedAt !== null) {
      const t = Date.parse(input.postedAt);
      if (Number.isNaN(t)) {
        rejected.push({ entry, reason: `posted_at ${input.postedAt} is not a date` });
        continue;
      }
      postedAt = new Date(t).toISOString();
    }
    const company = companyPage(input.companyApplyUrl, origins);
    const on: ApplyOn = company.url !== null ? "company" : "board";
    const posting = normalised(
      site,
      input.id,
      site,
      { company: input.company, title: input.title, location: input.location, description: input.description },
      postedAt,
      company.url ?? input.url,
    );
    applyOn.set(posting.id, { applyOn: on, note: company.note });
    postings.push(posting);
  }

  const read: BoardResult = { board: site, postings, rejected, error: null };
  const ctx = discoveryContext(config);
  // A search page shows only some of a board's postings, so it never marks any removed.
  const report = storeBoard(store, { system: site, board: site }, read, ctx, null, false);
  const discovered = noteInRegistry(store, { system: site, board: site }, read, ctx.search.pruneAfter);

  const jobs = new Map(store.jobs.inRun(run.id).map((j) => [j.id, j]));
  return {
    site,
    found: report.found,
    added: report.added,
    changed: report.changed,
    merged: report.merged,
    tracked: report.tracked,
    filtered: report.filtered,
    discovered,
    rejected,
    postings: postings.map((p) => {
      const stored = store.postings.posting(p.id);
      const jobId = stored?.canonicalId ?? p.id;
      const job = jobs.get(jobId);
      const how = applyOn.get(p.id) ?? { applyOn: "board" as const, note: null };
      return {
        sourceId: p.sourceId,
        id: p.id,
        jobId,
        state: job?.state ?? null,
        reason: job?.reason ?? null,
        applyOn: how.applyOn,
        applyUrl: p.applyUrl,
        note: how.note,
      };
    }),
  };
}

/** The company application page a posting links to, or why the given one is not one. */
function companyPage(url: string | null, origins: SiteOrigins): { url: string | null; note: string | null } {
  if (url === null) return { url: null, note: null };
  const trimmed = url.trim();
  if (!URL.canParse(trimmed) || !/^https?:$/.test(new URL(trimmed).protocol)) {
    return { url: null, note: `company_apply_url ${url} is not a web address` };
  }
  const board = siteOfUrl(trimmed, origins);
  if (board !== null) {
    return { url: null, note: `company_apply_url ${url} is a ${board} page, not the company's own; give the page the link leads to` };
  }
  return { url: trimmed, note: null };
}
