// The scheduled collection: reads the public sources (ATS boards and Bundesagentur
// searches) headless, with no profile, tracker, login or job board, and builds the
// collected set the nightly run merges (spec, "Scheduled collection").

import { boardHost, fetchBoard } from "../discovery/adapters.ts";
import { fetchInParallel, withCompany } from "../discovery/discover.ts";
import { titlePasses } from "../discovery/filters.ts";
import { HostLimiter } from "../discovery/limiter.ts";
import type { AdapterContext, BoardResult, Posting, Source, SourceApis } from "../discovery/posting.ts";
import { boardFromUrl, boardKey, isBoardNotFound, isBoardSystem, loadManual, type BoardRef } from "../discovery/registry.ts";
import { loadSearch } from "../discovery/search.ts";
import { COLLECTED_VERSION, type CollectedBoard, type CollectedPosting, type CollectedSet } from "./set.ts";

export interface CollectConfig {
  /** search.yml: the boards, Bundesagentur searches, titles and rate limits. */
  searchPath: string;
  /** companies.yml: the companies Harsh adds to the registry by hand. */
  companiesPath: string;
  apis: SourceApis;
  now: () => Date;
}

interface CollectSource {
  system: Source;
  board: string;
  company: string | null;
}

/**
 * Reads, in this order: the boards in search.yml, the boards in companies.yml, the
 * boards earlier collections discovered, then the Bundesagentur searches. `previous`
 * is the last collected set: postings keep their first-seen time from it, and
 * SmartRecruiters and Workday details younger than details_max_age_days are reused.
 */
export async function collect(config: CollectConfig, previous: CollectedSet | null): Promise<CollectedSet> {
  const search = loadSearch(config.searchPath);
  const now = config.now();
  const collectedAt = now.toISOString();

  const seen = new Set<string>();
  const sources: CollectSource[] = [];
  const add = (s: CollectSource): void => {
    const key = isBoardSystem(s.system) ? boardKey(s.system, s.board) : `${s.system}:${s.board}`;
    if (seen.has(key)) return;
    seen.add(key);
    sources.push(s);
  };
  for (const s of search.sources) add({ system: s.system, board: s.board, company: s.company ?? null });
  for (const e of loadManual(config.companiesPath).entries) add(e);
  // Boards listed by hand are never recorded as discovered.
  const configured = new Set(seen);
  for (const e of previous?.discovered ?? []) add(e);
  for (const board of search.bundesagenturSearches) add({ system: "bundesagentur", board, company: null });

  const before = new Map<string, CollectedPosting>();
  for (const b of previous?.boards ?? []) for (const p of b.postings) before.set(p.id, p);

  const ctx: AdapterContext = {
    limiter: new HostLimiter(search.limits),
    apis: config.apis,
    now,
    stored: (id) => {
      const p = before.get(id);
      return p && ({ ...p, mergeKey: "", canonicalId: null, removedAt: null } satisfies Posting);
    },
    detailMaxAgeDays: search.detailMaxAgeDays,
    search: {
      relevant: (title) => titlePasses(title, search),
      publishedWithinDays: Math.min(100, search.freshnessDays),
      maxPages: search.bundesagenturMaxPages,
    },
  };

  const fetched = fetchInParallel(
    sources,
    search.parallelBoards,
    (s) => boardHost(s.system, s.board, config.apis),
    (s) => fetchBoard(s.system, s.board, ctx),
  );
  const boards: CollectedBoard[] = [];
  const discovered = new Map<string, BoardRef>();
  const gone = new Set<string>();
  for (const [i, source] of sources.entries()) {
    const read = withCompany(await (fetched.results[i] as Promise<BoardResult>), source.company ?? undefined);
    const own = isBoardSystem(source.system) ? boardKey(source.system, source.board) : null;
    if (own !== null && isBoardNotFound(read.error)) gone.add(own);
    boards.push({
      system: source.system,
      board: source.board,
      company: source.company,
      error: read.error,
      rejected: read.rejected,
      postings: read.postings.map((p) => ({ ...p, firstSeen: before.get(p.id)?.firstSeen ?? collectedAt, lastSeen: collectedAt })),
    });
    for (const p of read.postings) {
      const found = boardFromUrl(p.applyUrl);
      if (found === null) continue;
      const key = boardKey(found.system, found.board);
      if (key === own || configured.has(key) || discovered.has(key)) continue;
      discovered.set(key, { ...found, company: p.company.trim() || null });
    }
  }

  // Boards found earlier stay listed until a read finds them gone.
  for (const e of previous?.discovered ?? []) {
    const key = boardKey(e.system, e.board);
    if (!configured.has(key) && !discovered.has(key)) discovered.set(key, e);
  }
  for (const key of gone) discovered.delete(key);

  return { version: COLLECTED_VERSION, collectedAt, boards, discovered: [...discovered.values()] };
}
