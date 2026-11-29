// The scheduled collection: reads the public sources (ATS boards and Bundesagentur
// searches) headless, with no profile, tracker, login or job board, and builds the
// collected set the nightly run merges. It reads only; it never writes the tracker.

import { boardHost, fetchBoard } from "../discovery/adapters.ts";
import { fetchInParallel, withCompany } from "../discovery/board-read.ts";
import { titlePasses } from "../discovery/filters.ts";
import { HostLimiter } from "../discovery/limiter.ts";
import type { AdapterContext, BoardResult, Posting, Source, SourceApis } from "../discovery/posting.ts";
import { boardFromUrl, boardKey, isBoardNotFound, isBoardSystem, loadManual, type BoardRef } from "../discovery/registry.ts";
import { loadSearch, type SearchConfig } from "../discovery/search.ts";
import { COLLECTED_VERSION, type CollectedBoard, type CollectedPosting, type CollectedSet } from "./set.ts";

export interface CollectConfig {
  /** search.yml: the boards, Bundesagentur searches, titles and rate limits. */
  searchPath: string;
  /** companies.yml: the companies the user adds to the registry by hand. */
  companiesPath: string;
  apis: SourceApis;
  now: () => Date;
  /**
   * Systems not read: their sources are listed with a `skipped:` error, so the nightly
   * run (or `complete` on the Mac) reads them instead. The Collect workflow skips
   * Workday, whose hosts answer GitHub's runners with a Cloudflare bot wall.
   */
  skip?: readonly Source[];
}

interface CollectSource {
  system: Source;
  board: string;
  company: string | null;
}

/** The error a skipped source is listed with; the set does not hold it as read completely. */
export function skippedError(system: Source): string {
  return `skipped: ${system} is not read by this collection; the nightly run reads it`;
}

/**
 * Reads, in this order: the boards in search.yml, the boards in companies.yml, the
 * boards earlier collections discovered, then the Bundesagentur searches. `previous`
 * is the last collected set: postings keep their first-seen time from it, and
 * SmartRecruiters and Workday details younger than details_max_age_days are reused.
 */
export async function collect(config: CollectConfig, previous: CollectedSet | null): Promise<CollectedSet> {
  const search = loadSearch(config.searchPath);
  const collectedAt = config.now().toISOString();

  const seen = new Set<string>();
  const sources: CollectSource[] = [];
  const add = (s: CollectSource): void => {
    const key = sourceKey(s);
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

  const skip = new Set(config.skip ?? []);
  const read = await readSources(
    search,
    config,
    sources.filter((s) => !skip.has(s.system)),
    postingsOf(previous),
  );
  const byKey = new Map(read.boards.map((b) => [sourceKey(b), b]));
  const boards = sources.map(
    (s): CollectedBoard =>
      byKey.get(sourceKey(s)) ?? { ...s, error: skippedError(s.system), rejected: [], postings: [] },
  );

  const discovered = new Map<string, BoardRef>();
  for (const [key, ref] of read.found) if (!configured.has(key)) discovered.set(key, ref);
  // Boards found earlier stay listed until a read finds them gone.
  for (const e of previous?.discovered ?? []) {
    const key = boardKey(e.system, e.board);
    if (!configured.has(key) && !discovered.has(key)) discovered.set(key, e);
  }
  for (const key of read.gone) discovered.delete(key);

  return { version: COLLECTED_VERSION, collectedAt, boards, discovered: [...discovered.values()] };
}

/**
 * Reads now every source `set` did not read completely (failed, partly read or
 * skipped) and returns the set with those entries replaced; the launcher runs it on
 * the Mac before the night run. `collectedAt` stays the set's own, so the set ages as
 * before. `previous` is the set the Mac completed last time: first-seen times and
 * details are taken from it when `set` lacks the posting, as for skipped Workday boards.
 */
export async function complete(config: CollectConfig, set: CollectedSet, previous: CollectedSet | null): Promise<CollectedSet> {
  const search = loadSearch(config.searchPath);
  const incomplete = set.boards.filter((b) => b.error !== null).map(({ system, board, company }) => ({ system, board, company }));
  const before = postingsOf(previous);
  for (const [id, p] of postingsOf(set)) before.set(id, p);
  const read = await readSources(search, config, incomplete, before);

  const byKey = new Map(read.boards.map((b) => [sourceKey(b), b]));
  const boards = set.boards.map((b) => byKey.get(sourceKey(b)) ?? b);

  const configured = new Set(set.boards.map(sourceKey));
  for (const e of set.discovered) configured.delete(boardKey(e.system, e.board));
  const discovered = new Map(set.discovered.map((e) => [boardKey(e.system, e.board), e]));
  for (const [key, ref] of read.found) if (!configured.has(key) && !discovered.has(key)) discovered.set(key, ref);
  for (const key of read.gone) discovered.delete(key);

  return { ...set, boards, discovered: [...discovered.values()] };
}

function sourceKey(s: { system: Source; board: string }): string {
  return isBoardSystem(s.system) ? boardKey(s.system, s.board) : `${s.system}:${s.board}`;
}

function postingsOf(set: CollectedSet | null): Map<string, CollectedPosting> {
  const map = new Map<string, CollectedPosting>();
  for (const b of set?.boards ?? []) for (const p of b.postings) map.set(p.id, p);
  return map;
}

interface Read {
  boards: CollectedBoard[];
  /** Boards the apply URLs of the postings named, other than the board read. */
  found: Map<string, BoardRef>;
  /** Board keys a read found gone. */
  gone: Set<string>;
}

async function readSources(
  search: SearchConfig,
  config: CollectConfig,
  sources: CollectSource[],
  before: Map<string, CollectedPosting>,
): Promise<Read> {
  const now = config.now();
  const readAt = now.toISOString();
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
  const found = new Map<string, BoardRef>();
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
      postings: read.postings.map((p) => ({ ...p, firstSeen: before.get(p.id)?.firstSeen ?? readAt, lastSeen: readAt })),
    });
    for (const p of read.postings) {
      const ref = boardFromUrl(p.applyUrl);
      if (ref === null) continue;
      const key = boardKey(ref.system, ref.board);
      if (key === own || found.has(key)) continue;
      found.set(key, { ...ref, company: p.company.trim() || null });
    }
  }
  return { boards, found, gone };
}
