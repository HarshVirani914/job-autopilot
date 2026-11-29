// The discovery and selection phases: fetch boards, store postings, merge cross-source
// duplicates, skip what the tracker already has, filter and score the rest as jobs of
// the open run, then keep the top N by score.

import { dataPaths } from "../config/data-dir.ts";
import { boardKeyOf, type CollectedBoard, type CollectedSet } from "../collect/set.ts";
import type { JobState } from "../pipeline/states.ts";
import { StateError, type Job, type RegistryEntry, type RegistryFilter, type RunStore } from "../pipeline/store.ts";
import { mergeKey } from "./dedupe.ts";
import { hardFilterReason, titlePasses } from "./filters.ts";
import { boardHost, DEFAULT_APIS, fetchBoard } from "./adapters.ts";
import { HostLimiter, type RunLimiters } from "./limiter.ts";
import { loadLogistics, type Logistics } from "./logistics.ts";
import {
  contentHash,
  type AdapterContext,
  type BoardResult,
  type Posting,
  type PostingSource,
  type Source,
  type SourceApis,
} from "./posting.ts";
import {
  boardFromUrl,
  boardKey,
  isBoardNotFound,
  isBoardSystem,
  loadManual,
  loadSeeds,
  type BoardSystem,
  type RegistrySource,
} from "./registry.ts";
import { loadSkills, scorePosting } from "./scoring.ts";
import { loadSearch, type SearchConfig } from "./search.ts";
import { Tracker, type TrackerEntry } from "../tracker/tracker.ts";

export interface DiscoveryConfig {
  /** the user's profile (profile/personal_profile.yml in the user data directory), read for its logistics and skills. */
  profilePath: string;
  /** search.yml: titles, locations, sources, weights and batch size. */
  searchPath: string;
  /** the user data directory, whose tracker (otium.db) is read to skip applications the user already has. */
  dataDir: string;
  /** The vendored registry seed lists (registry/seeds). */
  seedsDir: string;
  /** companies.yml: the companies the user adds to the registry by hand. */
  companiesPath: string;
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

/** Whether selection routes job-board jobs to their application form first (#108; route_board_jobs in search.yml). */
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
   * early selection reached batch_size with sources left, so the read stopped there (#87).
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
 * selection has selected batch_size jobs (#87): reads still running are dropped, and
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

function adapterContext(store: RunStore, search: SearchConfig, config: DiscoveryConfig, limiter: HostLimiter, now: Date): AdapterContext {
  return {
    limiter,
    apis: config.apis,
    now,
    stored: (id: string) => store.postings.posting(id),
    detailMaxAgeDays: search.detailMaxAgeDays,
    search: {
      relevant: (title: string) => titlePasses(title, search),
      // The Bundesagentur takes 0 to 100 days.
      publishedWithinDays: Math.min(100, search.freshnessDays),
      maxPages: search.bundesagenturMaxPages,
    },
  };
}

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

/** Overrides the company the source gave with the one search.yml names for the board. */
export function withCompany(read: BoardResult, company: string | undefined): BoardResult {
  if (company === undefined) return read;
  return {
    ...read,
    postings: read.postings.map((p) => {
      const fields = { company, title: p.title, location: p.location, description: p.description };
      return { ...p, company, contentHash: contentHash(fields) };
    }),
  };
}

/**
 * Starts `fetch` for every item, grouped by key: up to `parallel` groups at a time,
 * the items of a group one after another in their given order. halt() starts no
 * further fetches; those running finish and are dropped.
 */
export function fetchInParallel<T, R>(
  items: T[],
  parallel: number,
  keyOf: (item: T) => string,
  fetch: (item: T) => Promise<R>,
): { results: Promise<R>[]; halt: () => void } {
  const pending = items.map(() => Promise.withResolvers<R>());
  // Results nobody awaits after a halt must not surface as unhandled rejections.
  for (const p of pending) p.promise.catch(() => undefined);
  const groups = new Map<string, number[]>();
  for (const [i, item] of items.entries()) {
    const key = keyOf(item);
    groups.set(key, [...(groups.get(key) ?? []), i]);
  }
  const queue = [...groups.values()];
  let halted = false;
  const worker = async (): Promise<void> => {
    for (let group = queue.shift(); group !== undefined && !halted; group = queue.shift()) {
      for (const i of group) {
        if (halted) return;
        const item = items[i] as T;
        await fetch(item).then(pending[i]?.resolve, pending[i]?.reject);
      }
    }
  };
  void Promise.all(Array.from({ length: Math.min(parallel, queue.length) }, worker));
  return {
    results: pending.map((p) => p.promise),
    halt: () => {
      halted = true;
    },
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
  // In a later round (#87) a job an earlier round skipped stays handled, changed or not.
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

export interface SelectionReport {
  limit: number;
  selected: string[];
  skipped: string[];
  /** Jobs whose application page the browser agent finds before they are selected (#108): next_route hands them out. */
  routing: string[];
}

/** Discovered jobs by rank: score, then newest posted date, then id. */
export function rankJobs<J extends { score: number | null; postedAt: string | null; id: string }>(jobs: J[]): J[] {
  return [...jobs].sort(
    (a, b) => (b.score ?? -1) - (a.score ?? -1) || (b.postedAt ?? "").localeCompare(a.postedAt ?? "") || a.id.localeCompare(b.id),
  );
}

/**
 * Keeps the top `limit` discovered jobs of the run and skips the rest. Jobs rank by
 * score, then newest posted date, then id. Jobs already selected (early, during
 * discovery, or by an earlier call), wherever they are now, count toward the limit, so a
 * repeated call changes nothing and the run never selects more than the limit.
 *
 * With `needsRoute` (#108), a top job found on a job board is not selected yet: its route
 * is set pending, and it is selected once the browser agent has found its application
 * page (record_route). Pending routes hold their place in the top `limit`; while any is
 * pending the jobs below stay discovered as spares, so a job without an application page
 * is replaced by the next best. Only when none is pending is the rest skipped.
 */
export function selectJobs(store: RunStore, limit: number, needsRoute?: (job: Job) => boolean): SelectionReport {
  const run = store.lookup.runningIn("selection");
  return store.transaction(() => {
    const jobs = store.jobs.inRun(run.id);
    const already = store.jobs.selectedCount();
    const discovered = jobs.filter((j) => j.state === "discovered");
    const pending = needsRoute ? discovered.filter((j) => store.applications.route(j.id)?.status === "pending") : [];
    const ranked = rankJobs(discovered.filter((j) => !pending.includes(j) && store.applications.route(j.id) === undefined));
    let room = Math.max(0, limit - already - pending.length);
    const report: SelectionReport = { limit, selected: [], skipped: [], routing: pending.map((j) => j.id) };
    const spares: Job[] = [];
    for (const job of ranked) {
      if (room > 0) {
        room--;
        if (needsRoute?.(job)) {
          store.applications.setRoute(job.id, { status: "pending" });
          report.routing.push(job.id);
        } else {
          store.jobs.moveJob(job.id, "selected");
          report.selected.push(job.id);
        }
      } else spares.push(job);
    }
    if (report.routing.length > 0) return report;
    for (const [i, job] of spares.entries()) {
      const score = job.score === null ? "no score" : `score ${job.score}`;
      store.jobs.moveJob(job.id, "skipped", `selection: ranked ${already + report.selected.length + i + 1} (${score}), below the top ${limit}`);
      report.skipped.push(job.id);
    }
    return report;
  });
}
