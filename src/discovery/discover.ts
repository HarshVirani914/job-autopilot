// The discovery phase: fetch boards, store postings, merge cross-source duplicates, skip
// what the tracker already has, and filter and score the rest as jobs of the open run.
// Selection (the top N by score) is in selection.ts, registry upkeep in registry-ops.ts.

import { earlierAttempt, earlierAttemptReason } from "./history.ts";
import { dataPaths } from "../config/data-dir.ts";
import { boardKeyOf, type CollectedBoard, type CollectedSet } from "../collect/set.ts";
import type { JobState } from "../pipeline/states.ts";
import { StateError, type RunStore } from "../pipeline/store.ts";
import { mergeKey } from "./dedupe.ts";
import { hardFilterReason } from "./filters.ts";
import { boardHost, DEFAULT_APIS, fetchBoard } from "./adapters.ts";
import { type RunLimiters } from "./limiter.ts";
import { loadLogistics, type Logistics } from "./logistics.ts";
import { type BoardResult, type Posting, type PostingSource, type Source, type SourceApis } from "./posting.ts";
import { boardKey, isBoardSystem, loadManual, type BoardSystem } from "./registry.ts";
import { loadSkills, scorePosting } from "./scoring.ts";
import { loadSearch, type SearchConfig } from "./search.ts";
import { Tracker, type TrackerEntry } from "../tracker/tracker.ts";
import { adapterContext } from "./board-read.ts";
import { fetchInParallel, withCompany } from "./parallel.ts";
import { noteInRegistry } from "./registry-ops.ts";
import type { ConfigSource } from "../settings/source.ts";

export interface DiscoveryConfig {
  /** the user's profile (profile/personal_profile.yml in the user data directory), read for its logistics and skills. */
  profilePath: string;
  /** search.yml: titles, locations, sources, weights and batch size. */
  searchPath: ConfigSource;
  /** the user data directory, whose tracker (otium.db) is read to skip applications the user already has. */
  dataDir: string;
  /** The vendored registry seed lists (registry/seeds). */
  seedsDir: string;
  /** companies.yml: the companies the user adds to the registry by hand. */
  companiesPath: ConfigSource;
  /** The collected set the scheduled collection made, downloaded before the run. */
  collectedPath: string;
  /** API base URLs per source. */
  apis: SourceApis;
  now: () => Date;
}

export const defaultDiscoveryConfig: DiscoveryConfig = {
  profilePath: dataPaths({}).profilePath,
  searchPath: "search.yml",
  dataDir: dataPaths({}).dataDir,
  seedsDir: "registry/seeds",
  companiesPath: "companies.yml",
  collectedPath: "runs/collected/collected.json.gz",
  apis: DEFAULT_APIS,
  now: () => new Date(),
};

export interface SourceRef {
  system: Source;
  board: string;
  /**
   * The company's name, used in place of what the source gives (Lever, Ashby and
   * Workday give only the board slug), so the tracker and cross-source merging match.
   */
  company?: string;
}

export interface BoardReport {
  system: PostingSource;
  board: string;
  /** Where the postings came from: the collected set, or a read of the board now. */
  origin: "collected" | "local";
  /** Postings normalised from the board. */
  found: number;
  /** Jobs added to the run (postings the run did not have yet). */
  added: number;
  /** Jobs of the run evaluated again because their posting changed. */
  changed: number;
  /** Postings merged into a job from another source instead of becoming a job of their own. */
  merged: number;
  /** Jobs skipped because the tracker already has the application. */
  tracked: number;
  filtered: number;
  /** Postings gone from the board since the last read; their jobs in this run are skipped. */
  removed: string[];
  /** Boards named by the apply URLs of the board's postings that the registry gained as discovered. */
  discovered: { system: BoardSystem; board: string }[];
  rejected: { entry: string; reason: string }[];
  error: string | null;
}

/** What evaluating a posting reads: the profile's logistics and skills, search.yml, the tracker and the clock. */
export interface DiscoveryContext {
  logistics: Logistics;
  search: SearchConfig;
  skills: string[];
  /** The tracker row a posting repeats, if any. */
  tracked: (posting: { company: string; title: string; applyUrl: string }) => TrackerEntry | undefined;
  now: Date;
}

type Context = DiscoveryContext;

/** Reads the profile and search.yml and opens the tracker for one evaluation pass; throws when a file is unusable. */
export function discoveryContext(config: DiscoveryConfig): DiscoveryContext {
  const search = loadSearch(config.searchPath);
  return {
    logistics: loadLogistics(config.profilePath),
    search,
    skills: loadSkills(config.profilePath),
    tracked: Tracker.use(config.dataDir, (tracker) => tracker.matcher(search.titleSimilarity)),
    now: config.now(),
  };
}

/**
 * The sources run_discovery uses when it is given none: the boards in search.yml, the
 * registry's boards listed by hand (companies.yml, read again first) or discovered
 * from postings that are not pruned, then the Bundesagentur searches. Boards only the
 * seed lists name are candidates and are not read. Sources an earlier run did not read
 * before its time budget ran out come first, oldest first.
 */
export function configuredSources(config: DiscoveryConfig, store: RunStore): SourceRef[] {
  const search = loadSearch(config.searchPath);
  store.registry.syncRegistrySource("manual", loadManual(config.companiesPath).entries);
  const seen = new Set(search.sources.flatMap((s) => (isBoardSystem(s.system) ? [boardKey(s.system, s.board)] : [])));
  const registry: SourceRef[] = [];
  for (const source of ["manual", "discovered"] as const) {
    for (const e of store.registry.registryEntries({ source })) {
      const key = boardKey(e.system, e.board);
      if (e.status === "pruned" || seen.has(key)) continue;
      seen.add(key);
      registry.push({ system: e.system, board: e.board, ...(e.company === null ? {} : { company: e.company }) });
    }
  }
  const sources = [
    ...search.sources,
    ...registry,
    ...search.bundesagenturSearches.map((board) => ({ system: "bundesagentur" as const, board })),
  ];
  const carried = new Map(store.discovery.carriedOver().map((c, i) => [c.key, i]));
  const rank = (s: SourceRef): number => carried.get(boardKeyOf(s.system, s.board)) ?? carried.size;
  // A stable sort: the rest keep their order.
  return sources
    .map((s, i) => ({ s, i }))
    .sort((a, b) => rank(a.s) - rank(b.s) || a.i - b.i)
    .map(({ s }) => s);
}

/** The batch size select_jobs uses when it is given no limit. */
export function configuredBatchSize(config: DiscoveryConfig): number {
  return loadSearch(config.searchPath).batchSize;
}

/** Whether selection routes job-board jobs to their application form first (route_board_jobs in search.yml). */
export function routesBoardJobs(config: DiscoveryConfig): boolean {
  return loadSearch(config.searchPath).routeBoardJobs;
}

export interface DiscoveryResult {
  /** One report per source read, in the order the sources were given. */
  boards: BoardReport[];
  /** Sources not read before the time budget ran out; the next run reads them first. */
  unread: SourceRef[];
  /**
   * done: every source was read; out-of-time: the budget ran out first; batch-full:
   * early selection reached batch_size with sources left, so the read stopped there.
   */
  outcome: "done" | "out-of-time" | "batch-full";
  budgetMinutes: number;
}

export interface DiscoveryOptions {
  /** The collected set the scheduled collection made, when it is fresh. */
  collected?: CollectedSet | null;
  /** Called with each board's report as soon as the board is stored. */
  onBoard?: (report: BoardReport) => void;
  /** Aborting halts the read as a stop does: nothing more is stored. */
  signal?: AbortSignal;
}

/**
 * Reads each board through the run's limiter (from `limiters`), so a host stopped
 * after a bot wall stays stopped for later calls in the same run. Boards on different
 * hosts are fetched at once (parallel_boards at most); boards on one host are fetched
 * in the given order, so a bot wall still stops the ones after it. Each board is
 * stored as soon as its read finishes, so its jobs are scored (and, with
 * early_select_score, selected) while slower boards are still being read; the reports
 * keep the given order.
 *
 * With a collected set, a source the set read completely is stored from the set, with
 * the first-seen and last-seen times the collection gave; the others (not in the set,
 * or failed there) are read now.
 *
 * The read stops after discovery_budget_minutes of wall-clock time, and as soon as early
 * selection has selected batch_size jobs: reads still running are dropped, and
 * every source not read by then is carried over, so the next round or run reads it first.
 */
export async function runDiscovery(
  store: RunStore,
  sources: SourceRef[],
  config: DiscoveryConfig,
  limiters: RunLimiters,
  options: DiscoveryOptions = {},
): Promise<DiscoveryResult> {
  const run = store.lookup.runningIn("discovery");
  const ctx = discoveryContext(config);
  const budgetMinutes = ctx.search.discoveryBudgetMinutes;
  const session = store.discovery.startDiscoverySession(run.id, sources.length);
  const reports: (BoardReport | null)[] = sources.map(() => null);
  const finish = (outcome: string): void => {
    const read = reports.filter((r) => r !== null).length;
    store.discovery.endDiscoverySession(session, { read, unread: sources.length - read, outcome });
  };
  const halted = (): StateError => new StateError(`Discovery of run ${run.id} was halted: the run was stopped.`);

  const complete = new Map<string, CollectedBoard>();
  for (const b of options.collected?.boards ?? []) if (b.error === null) complete.set(boardKeyOf(b.system, b.board), b);
  const fromSet = sources.map((s) => complete.get(boardKeyOf(s.system, s.board)) ?? null);

  const storeOne = (i: number, read: BoardResult, set: CollectedBoard | null): void => {
    // Checked again after each fetch: a stop that arrived meanwhile wins.
    store.lookup.runningIn("discovery");
    if (options.signal?.aborted) throw halted();
    const source = sources[i] as SourceRef;
    const seen = set === null ? null : new Map(set.postings.map((p) => [p.id, { firstSeen: p.firstSeen, lastSeen: p.lastSeen }]));
    const report = storeBoard(store, source, withCompany(read, source.company), ctx, seen);
    report.discovered = noteInRegistry(store, source, read, ctx.search.pruneAfter);
    store.discovery.markSourceRead(run.id, boardKeyOf(source.system, source.board));
    reports[i] = report;
    options.onBoard?.(report);
  };

  const batchFull = (): boolean => ctx.search.earlySelectScore !== null && store.jobs.selectedCount() >= ctx.search.batchSize;
  let outcome: DiscoveryResult["outcome"] = "done";
  try {
    // The collected set's boards first: there is nothing to wait for.
    for (const [i, set] of fromSet.entries()) if (set !== null) storeOne(i, collectedRead(set), set);

    const local = sources.flatMap((_, i) => (fromSet[i] === null ? [i] : []));
    const adapter = adapterContext(store, ctx.search, config, limiters.for(run.id, ctx.search.limits), ctx.now);
    const fetched = fetchInParallel(
      local,
      ctx.search.parallelBoards,
      (i) => boardHost((sources[i] as SourceRef).system, (sources[i] as SourceRef).board, config.apis),
      (i) => fetchBoard((sources[i] as SourceRef).system, (sources[i] as SourceRef).board, adapter),
    );
    try {
      outcome = await new Promise<DiscoveryResult["outcome"]>((resolve, reject) => {
        let left = local.length;
        let settled = false;
        const settle = (done: () => void): void => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          options.signal?.removeEventListener("abort", onAbort);
          done();
        };
        const timer = setTimeout(() => settle(() => resolve("out-of-time")), budgetMinutes * 60_000);
        const onAbort = (): void => settle(() => reject(halted()));
        if (options.signal?.aborted) return onAbort();
        options.signal?.addEventListener("abort", onAbort);
        if (left === 0) return settle(() => resolve("done"));
        if (batchFull()) return settle(() => resolve("batch-full"));
        for (const [k, result] of fetched.results.entries()) {
          result.then(
            (read) => {
              if (settled) return;
              try {
                storeOne(local[k] as number, read, null);
              } catch (error) {
                settle(() => reject(error));
                return;
              }
              if (--left === 0) settle(() => resolve("done"));
              else if (batchFull()) settle(() => resolve("batch-full"));
            },
            (error: unknown) => settle(() => reject(error)),
          );
        }
      });
    } finally {
      fetched.halt();
    }
  } catch (error) {
    finish(error instanceof StateError ? "stopped" : "failed");
    throw error;
  }

  const unread = sources.filter((_, i) => reports[i] === null);
  if (outcome !== "done") {
    store.discovery.carryOver(run.id, unread.map((s) => ({ key: boardKeyOf(s.system, s.board), system: s.system, board: s.board })));
  }
  finish(outcome);
  return { boards: reports.filter((r) => r !== null), unread, outcome, budgetMinutes };
}

/** A board the collected set read completely, as an adapter would have returned it. */
function collectedRead(b: CollectedBoard): BoardResult {
  return {
    board: b.board,
    postings: b.postings.map(({ firstSeen: _f, lastSeen: _l, ...p }) => p),
    rejected: b.rejected,
    error: null,
  };
}

/**
 * Stores one board's postings as jobs of the run and evaluates the new and changed ones.
 * Only a complete read (`complete`, by default when the board gave no error) marks the
 * board's postings it no longer lists as removed; a job board's search pages never do.
 */
export function storeBoard(
  store: RunStore,
  source: { system: PostingSource; board: string },
  board: BoardResult,
  ctx: Context,
  seen: Map<string, { firstSeen: string; lastSeen: string }> | null,
  complete: boolean = board.error === null,
): BoardReport {
  const report: BoardReport = {
    system: source.system,
    board: source.board,
    origin: seen === null ? "local" : "collected",
    found: board.postings.length,
    added: 0,
    changed: 0,
    merged: 0,
    tracked: 0,
    filtered: 0,
    removed: [],
    discovered: [],
    rejected: board.rejected,
    error: board.error,
  };
  // In a later round a job an earlier round skipped stays handled, changed or not.
  const reopenable = store.jobs.round().round > 1 ? LATER_ROUND_REOPENABLE : REOPENABLE;
  store.transaction(() => {
    for (const normalised of board.postings) {
      const { posting, change } = store.postings.upsertPosting(normalised, mergeKey(normalised), seen?.get(normalised.id));
      const jobId = posting.canonicalId ?? posting.id;
      if (posting.canonicalId !== null) report.merged++;
      const state = store.jobs.jobState(jobId);
      if (state === undefined) {
        store.jobs.addJob(jobId, change);
        report.added++;
      } else if (change === "changed" && posting.canonicalId === null && reopenable.has(state)) {
        store.jobs.reopenJob(jobId, change);
        report.changed++;
      } else {
        continue;
      }
      evaluate(store, jobId, ctx, report);
    }
    // Only a complete read shows what is gone; a failed or partial one removes nothing.
    if (complete) {
      report.removed = store.postings.markRemoved(source.system, source.board, new Set(board.postings.map((p) => p.id)));
      for (const id of report.removed) {
        const posting = store.postings.posting(id);
        const jobId = posting?.canonicalId ?? id;
        // A job selected early but not handed out yet goes too; one drafting or later is
        // left to the open check before applying.
        const state = store.jobs.jobState(jobId);
        if ((state === "discovered" || state === "selected") && store.postings.jobRemoved(jobId)) {
          store.jobs.moveJob(jobId, "skipped", `removed: the posting is gone from ${source.system} board ${source.board}`);
        }
      }
    }
  });
  return report;
}

/**
 * The states a changed posting puts a job back to discovered from. A job already
 * selected (early, during discovery) keeps its state: its draft goes on.
 */
const REOPENABLE: ReadonlySet<JobState> = new Set(["discovered", "filtered", "skipped"]);
const LATER_ROUND_REOPENABLE: ReadonlySet<JobState> = new Set(["discovered", "filtered"]);

/**
 * Tracker first, then the hard filters, then the weighted score. With early_select_score
 * a job scoring at least that is selected at once (running selection), while fewer than
 * batch_size jobs of the run were ever selected.
 */
function evaluate(store: RunStore, jobId: string, ctx: Context, report: BoardReport): void {
  const posting = store.postings.posting(jobId) as Posting;
  const tracked = ctx.tracked(posting);
  if (tracked) {
    store.jobs.moveJob(jobId, "skipped", `tracker: already applied as "${tracked.role}" at ${tracked.company} (${tracked.status || "no status"})`);
    report.tracked++;
    return;
  }
  const earlier = earlierAttempt(store, store.lookup.open().id, posting, ctx.search.titleSimilarity);
  if (earlier) {
    store.jobs.moveJob(jobId, "skipped", earlierAttemptReason(earlier));
    report.tracked++;
    return;
  }
  const reason = hardFilterReason(posting, ctx.logistics, ctx.search, ctx.now);
  if (reason) {
    store.jobs.moveJob(jobId, "filtered", reason);
    report.filtered++;
    return;
  }
  const breakdown = scorePosting(posting, ctx.logistics, ctx.search, ctx.skills, ctx.now);
  store.jobs.setScore(jobId, breakdown.total, breakdown);
  const threshold = ctx.search.earlySelectScore;
  if (threshold !== null && breakdown.total >= threshold && store.jobs.selectedCount() < ctx.search.batchSize) {
    store.jobs.moveJob(jobId, "selected", `selected early: score ${breakdown.total} is at least early_select_score ${threshold}`);
  }
}
