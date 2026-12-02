// Registry operations of discovery: noting what a read tells the registry, importing the seed lists and validating boards.

import { type RegistryEntry, type RegistryFilter, type RunStore } from "../pipeline/store.ts";
import { boardHost, fetchBoard } from "./adapters.ts";
import { HostLimiter, type RunLimiters } from "./limiter.ts";
import { type BoardResult, type PostingSource } from "./posting.ts";
import { boardFromUrl, boardKey, isBoardNotFound, isBoardSystem, loadManual, loadSeeds, type BoardSystem, type RegistrySource } from "./registry.ts";
import { loadSearch } from "./search.ts";
import type { BoardReport, DiscoveryConfig } from "./discover.ts";
import { adapterContext } from "./board-read.ts";
import { fetchInParallel } from "./parallel.ts";

/**
 * What a board read tells the registry: whether the board answers (when the registry
 * has it), and which other boards its postings' apply URLs name, which the registry
 * gains as discovered.
 */
export function noteInRegistry(store: RunStore, source: { system: PostingSource; board: string }, read: BoardResult, pruneAfter: number): BoardReport["discovered"] {
  if (isBoardSystem(source.system)) store.registry.recordBoardCheck(source.system, source.board, checkOf(read), pruneAfter);
  const own = isBoardSystem(source.system) ? boardKey(source.system, source.board) : null;
  const discovered: BoardReport["discovered"] = [];
  for (const posting of read.postings) {
    const found = boardFromUrl(posting.applyUrl);
    if (found === null || boardKey(found.system, found.board) === own) continue;
    if (store.registry.addDiscoveredBoard({ ...found, company: posting.company.trim() || null }, posting.id)) discovered.push(found);
  }
  return discovered;
}

function checkOf(read: BoardResult): Parameters<RunStore["registry"]["recordBoardCheck"]>[2] {
  if (read.error === null) return { kind: "live" };
  return isBoardNotFound(read.error) ? { kind: "not-found", error: read.error } : { kind: "failed", error: read.error };
}

export interface ImportReport {
  source: RegistrySource;
  /** Boards the list names (each once). */
  entries: number;
  /** Boards that gained this source. */
  added: number;
  /** Boards that lost this source because the list no longer names them. */
  dropped: number;
  /** Entries naming no board an adapter can read: how many, and the first few. */
  rejected: number;
  rejectedSample: { entry: string; reason: string }[];
}

/** Reads the vendored seed lists and companies.yml into the registry, each with its source. */
export function importRegistry(store: RunStore, config: DiscoveryConfig): ImportReport[] {
  return [...loadSeeds(config.seedsDir), loadManual(config.companiesPath)].map((list) => ({
    source: list.source,
    ...store.registry.syncRegistrySource(list.source, list.entries),
    rejected: list.rejected.length,
    rejectedSample: list.rejected.slice(0, 10),
  }));
}

export interface ValidationOptions {
  /** Boards to read; at most validate_limit in search.yml when not given. */
  limit?: number;
  filter: RegistryFilter;
  includePruned: boolean;
  /** Read exactly these registry boards instead of the ones due. */
  boards?: { system: BoardSystem; board: string }[];
}

export interface ValidationReport {
  checked: (RegistryEntry & { error: string | null })[];
  /** Boards asked for that the registry does not have. */
  unknown: { system: BoardSystem; board: string }[];
}

/**
 * Reads registry boards to see whether they answer: never read ones first, then the
 * longest unread. A board that answers is live; one not found is dead, and pruned
 * after prune_after separate days in a row. Requests go through the open run's
 * limiter while a run is running, else through a limiter of this call's own.
 * SmartRecruiters and Workday boards are read one listing page deep, without details.
 */
export async function validateRegistry(
  store: RunStore,
  config: DiscoveryConfig,
  limiters: RunLimiters,
  options: ValidationOptions,
): Promise<ValidationReport> {
  const search = loadSearch(config.searchPath);
  const report: ValidationReport = { checked: [], unknown: [] };
  let entries: RegistryEntry[];
  if (options.boards !== undefined) {
    entries = [];
    for (const b of options.boards) {
      const entry = store.registry.registryEntry(b.system, b.board);
      if (entry) entries.push(entry);
      else report.unknown.push(b);
    }
  } else {
    entries = store.registry.registryDue(options.limit ?? search.validateLimit, options.filter, options.includePruned);
  }
  const run = store.latestRun();
  const limiter = run?.status === "running" ? limiters.for(run.id, search.limits) : new HostLimiter(search.limits);
  const now = config.now();
  const adapter = { ...adapterContext(store, search, config, limiter, now), probe: true };
  const fetched = fetchInParallel(entries, search.parallelBoards, (e) => boardHost(e.system, e.board, config.apis), (e) =>
    fetchBoard(e.system, e.board, adapter),
  );
  try {
    for (const [i, entry] of entries.entries()) {
      const read = await (fetched.results[i] as Promise<BoardResult>);
      const updated = store.registry.recordBoardCheck(entry.system, entry.board, checkOf(read), search.pruneAfter) ?? entry;
      report.checked.push({ ...updated, error: read.error });
    }
  } finally {
    fetched.halt();
  }
  return report;
}
