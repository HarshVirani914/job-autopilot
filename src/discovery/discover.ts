// The discovery and selection phases: fetch boards, store postings, merge cross-source
// duplicates, skip what the tracker already has, filter and score the rest as jobs of
// the open run, then keep the top N by score.

import type { RunStore } from "../pipeline/store.ts";
import { mergeKey } from "./dedupe.ts";
import { hardFilterReason, titlePasses } from "./filters.ts";
import { boardHost, DEFAULT_APIS, fetchBoard } from "./adapters.ts";
import type { RunLimiters } from "./limiter.ts";
import { loadLogistics, type Logistics } from "./logistics.ts";
import { contentHash, type BoardResult, type Posting, type Source, type SourceApis } from "./posting.ts";
import { loadSkills, scorePosting } from "./scoring.ts";
import { loadSearch, type SearchConfig } from "./search.ts";
import { loadTracker, trackedApplication, type TrackerRow } from "./tracker.ts";

export interface DiscoveryConfig {
  /** Harsh's profile (Resumes/profile/personal_profile.yml), read for its logistics and skills. */
  profilePath: string;
  /** search.yml: titles, locations, sources, weights and batch size. */
  searchPath: string;
  /** Harsh's application tracker (Resumes/applications/tracker.yml), read-only. */
  trackerPath: string;
  /** API base URLs per source. */
  apis: SourceApis;
  now: () => Date;
}

export const defaultDiscoveryConfig: DiscoveryConfig = {
  profilePath: "../Resumes/profile/personal_profile.yml",
  searchPath: "search.yml",
  trackerPath: "../Resumes/applications/tracker.yml",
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
  system: Source;
  board: string;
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
  rejected: { entry: string; reason: string }[];
  error: string | null;
}

interface Context {
  logistics: Logistics;
  search: SearchConfig;
  skills: string[];
  tracker: TrackerRow[];
  now: Date;
}

/**
 * Reads search.yml for the sources run_discovery uses when it is given none: the
 * boards, then the Bundesagentur searches.
 */
export function configuredSources(config: DiscoveryConfig): SourceRef[] {
  const search = loadSearch(config.searchPath);
  return [...search.sources, ...search.bundesagenturSearches.map((board) => ({ system: "bundesagentur" as const, board }))];
}

/** The batch size select_jobs uses when it is given no limit. */
export function configuredBatchSize(config: DiscoveryConfig): number {
  return loadSearch(config.searchPath).batchSize;
}

/**
 * Reads each board through the run's limiter (from `limiters`), so a host stopped
 * after a bot wall stays stopped for later calls in the same run. Boards on different
 * hosts are fetched at once (parallel_boards at most); boards on one host are fetched
 * in the given order, so a bot wall still stops the ones after it. Results are stored
 * in the given order whatever order the fetches finish in, so which posting a job
 * keeps as its own does not depend on timing.
 */
export async function runDiscovery(
  store: RunStore,
  sources: SourceRef[],
  config: DiscoveryConfig,
  limiters: RunLimiters,
): Promise<BoardReport[]> {
  const run = store.runningRunIn("discovery");
  const ctx: Context = {
    logistics: loadLogistics(config.profilePath),
    search: loadSearch(config.searchPath),
    skills: loadSkills(config.profilePath),
    tracker: loadTracker(config.trackerPath),
    now: config.now(),
  };

  const adapter = {
    limiter: limiters.for(run.id, ctx.search.limits),
    apis: config.apis,
    now: ctx.now,
    stored: (id: string) => store.posting(id),
    detailMaxAgeDays: ctx.search.detailMaxAgeDays,
    search: {
      relevant: (title: string) => titlePasses(title, ctx.search),
      // The Bundesagentur takes 0 to 100 days.
      publishedWithinDays: Math.min(100, ctx.search.freshnessDays),
      maxPages: ctx.search.bundesagenturMaxPages,
    },
  };
  const fetched = fetchInParallel(sources, ctx.search.parallelBoards, (s) => boardHost(s.system, s.board, config.apis), (s) =>
    fetchBoard(s.system, s.board, adapter),
  );

  const reports: BoardReport[] = [];
  try {
    for (const [i, source] of sources.entries()) {
      const read = await (fetched.results[i] as Promise<BoardResult>);
      // Checked again after the fetch: a stop that arrived meanwhile wins.
      store.runningRunIn("discovery");
      reports.push(storeBoard(store, source, withCompany(read, source.company), ctx));
    }
  } finally {
    fetched.halt();
  }
  return reports;
}

/** Overrides the company the source gave with the one search.yml names for the board. */
function withCompany(read: BoardResult, company: string | undefined): BoardResult {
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
function fetchInParallel<T, R>(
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

/** Stores one board's postings as jobs of the run and evaluates the new and changed ones. */
function storeBoard(store: RunStore, source: SourceRef, board: BoardResult, ctx: Context): BoardReport {
  const report: BoardReport = {
    system: source.system,
    board: source.board,
    found: board.postings.length,
    added: 0,
    changed: 0,
    merged: 0,
    tracked: 0,
    filtered: 0,
    removed: [],
    rejected: board.rejected,
    error: board.error,
  };
  store.transaction(() => {
    for (const normalised of board.postings) {
      const { posting, change } = store.upsertPosting(normalised, mergeKey(normalised));
      const jobId = posting.canonicalId ?? posting.id;
      if (posting.canonicalId !== null) report.merged++;
      const state = store.jobState(jobId);
      if (state === undefined) {
        store.addJob(jobId, change);
        report.added++;
      } else if (change === "changed" && posting.canonicalId === null) {
        store.reopenJob(jobId, change);
        report.changed++;
      } else {
        continue;
      }
      evaluate(store, jobId, ctx, report);
    }
    // Only a complete read shows what is gone; a failed or partial one removes nothing.
    if (board.error === null) {
      report.removed = store.markRemoved(source.system, source.board, new Set(board.postings.map((p) => p.id)));
      for (const id of report.removed) {
        const posting = store.posting(id);
        const jobId = posting?.canonicalId ?? id;
        if (store.jobState(jobId) === "discovered" && store.jobRemoved(jobId)) {
          store.moveJob(jobId, "skipped", `removed: the posting is gone from ${source.system} board ${source.board}`);
        }
      }
    }
  });
  return report;
}

/** Tracker first, then the hard filters, then the weighted score. */
function evaluate(store: RunStore, jobId: string, ctx: Context, report: BoardReport): void {
  const posting = store.posting(jobId) as Posting;
  const tracked = trackedApplication(posting, ctx.tracker, ctx.search.titleSimilarity);
  if (tracked) {
    store.moveJob(jobId, "skipped", `tracker: already applied as "${tracked.role}" at ${tracked.company} (${tracked.status || "no status"})`);
    report.tracked++;
    return;
  }
  const reason = hardFilterReason(posting, ctx.logistics, ctx.search, ctx.now);
  if (reason) {
    store.moveJob(jobId, "filtered", reason);
    report.filtered++;
    return;
  }
  const breakdown = scorePosting(posting, ctx.logistics, ctx.search, ctx.skills, ctx.now);
  store.setScore(jobId, breakdown.total, breakdown);
}

export interface SelectionReport {
  limit: number;
  selected: string[];
  skipped: string[];
}

/**
 * Keeps the top `limit` discovered jobs of the run and skips the rest. Jobs rank by
 * score, then newest posted date, then id. Jobs already selected count toward the
 * limit, so a repeated call changes nothing.
 */
export function selectJobs(store: RunStore, limit: number): SelectionReport {
  const run = store.runningRunIn("selection");
  return store.transaction(() => {
    const jobs = store.jobs(run.id);
    const already = jobs.filter((j) => j.state === "selected").length;
    const ranked = jobs
      .filter((j) => j.state === "discovered")
      .sort(
        (a, b) =>
          (b.score ?? -1) - (a.score ?? -1) ||
          (b.postedAt ?? "").localeCompare(a.postedAt ?? "") ||
          a.id.localeCompare(b.id),
      );
    const room = Math.max(0, limit - already);
    const report: SelectionReport = { limit, selected: [], skipped: [] };
    for (const [i, job] of ranked.entries()) {
      if (i < room) {
        store.moveJob(job.id, "selected");
        report.selected.push(job.id);
      } else {
        const score = job.score === null ? "no score" : `score ${job.score}`;
        store.moveJob(job.id, "skipped", `selection: ranked ${already + i + 1} (${score}), below the top ${limit}`);
        report.skipped.push(job.id);
      }
    }
    return report;
  });
}
