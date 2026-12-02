// A run's sourcing and selection, done by the pipeline itself: read every source, check each
// posting against the ledger, filter and score it, and keep the batch. A job scoring at least
// the early-select bar is selected as soon as it is scored. Owns the order of that work; the
// reading, filtering and scoring are the discovery modules'. A stopped run halts it, and a
// resumed one goes on with the sources not read yet.

import type { DatabaseSync } from "node:sqlite";

import { loadCollection } from "../collect/set.ts";
import { dataPaths } from "../config/data-dir.ts";
import { apisFromEnv, boardHost } from "../discovery/adapters.ts";
import { mergeKey } from "../discovery/dedupe.ts";
import { hardFilterReason, titlePasses } from "../discovery/filters.ts";
import { HostLimiter } from "../discovery/limiter.ts";
import { loadPipelineConfig, type Site } from "../pacing/config.ts";
import { SiteLimits } from "../pacing/limits.ts";
import { loadLogistics, type Logistics } from "../discovery/logistics.ts";
import { fetchInParallel } from "../discovery/parallel.ts";
import type { AdapterContext, Posting } from "../discovery/posting.ts";
import { rankJobs } from "../discovery/rank.ts";
import { loadManual } from "../discovery/registry.ts";
import { loadSkills, scorePosting, type ScoreBreakdown } from "../discovery/scoring.ts";
import { loadSearch, type SearchConfig, type ShareKind } from "../discovery/search.ts";
import { Settings } from "../settings/store.ts";
import { errorMessage } from "../util/error.ts";
import { transaction } from "./db.ts";
import { appendEvent } from "./events.ts";
import { importOldStores, ledgerMatcher, type LedgerJob, type Name } from "./ledger.ts";
import { passAsFresh } from "./open-check.ts";
import { readRunHistory, readTracker } from "./old-stores.ts";
import { environmentOf } from "./preflight/preflight.ts";
import { latestRun, type Change } from "./runs.ts";
import { cancelReads, queueReads, readsPending } from "./portal-reads.ts";
import { portalSites } from "./portal-searches.ts";
import { kindOf, quotas } from "./shares.ts";
import { isRead, recordRead } from "./source-state.ts";
import { runSources, sourceKey } from "./sources/list.ts";
import type { Source, SourcedPosting } from "./sources/source.ts";
import * as store from "./sourcing-store.ts";
import { addSourced, advance } from "./stages.ts";
import { syncTask } from "./tasks.ts";

export interface SourcingPlaces {
  dataDir: string;
  env: Record<string, string | undefined>;
  sessionsPath: string;
  stateDb: string;
  /** Where the collected set of the scheduled collection is downloaded to. */
  collectedPath: string;
}

/** How often a read in progress notices that its run was stopped. */
const HALT_CHECK_MS = 100;

interface Pass {
  db: DatabaseSync;
  runId: string;
  now: () => Date;
  search: SearchConfig;
  logistics: Logistics;
  skills: string[];
  /** The slots each kind of source has in the batch. */
  quota: Map<ShareKind, number>;
}

/** How many of a run's postings with these outcomes are of one kind of source. */
const ofKind = (db: DatabaseSync, runId: string, kind: ShareKind, outcomes: store.Outcome[]): number =>
  store.countBySource(db, runId, outcomes).reduce((n, c) => n + (kindOf(c.source) === kind ? c.n : 0), 0);

const hasRoom = (p: Pass, kind: ShareKind): boolean => ofKind(p.db, p.runId, kind, ["selected"]) < (p.quota.get(kind) ?? 0);

/** Whether a run has taken all the fresh postings a kind's budget allows. */
function spent(p: Pass, kind: ShareKind): boolean {
  const budget = p.search.budgets[kind];
  return budget !== null && ofKind(p.db, p.runId, kind, ["scored", "selected", "left_out"]) >= budget;
}

const change = (p: Pass, reason: string): Change => ({ db: p.db, who: "pipeline", reason, at: p.now().toISOString() });

const running = (db: DatabaseSync, runId: string): boolean => {
  const run = latestRun(db);
  return run?.id === runId && run.status === "running";
};

function finish(db: DatabaseSync, runId: string, state: store.SourcingState, error: string | null, now: () => Date): void {
  const at = now().toISOString();
  store.endSourcing(db, runId, state, error, at);
  const reason = error ?? `${store.selectedCount(db, runId)} jobs selected`;
  appendEvent(db, { subject: { kind: "run", id: runId }, kind: "sourcing_finished", who: "pipeline", reason, change: { from: "sourcing", to: state }, at });
}

const sourcesOf = (places: SourcingPlaces, settings: Settings, search: SearchConfig, now: Date) => {
  const { set, status } = loadCollection(places.collectedPath, now);
  return { status, sources: runSources(search, loadManual(settings).entries, set) };
};

/** Why each stopped portal is stopped: a block an agent reported holds it for a day. */
function portalStops(places: SourcingPlaces, settings: Settings, now: Date): Map<Site, string> {
  const limits = new SiteLimits(places.stateDb, () => now);
  try {
    const config = loadPipelineConfig(settings);
    return new Map(
      portalSites(settings).flatMap((site) => {
        const stop = limits.view(config, site).stopped;
        return stop ? [[site, `stopped for 24 hours: ${stop.kind}, ${stop.detail}`] as const] : [];
      }),
    );
  } finally {
    limits.close();
  }
}

export interface Configured {
  search: SearchConfig;
  /** The sources the pipeline reads itself. */
  sources: Source[];
  /** The portals with a saved search, which an agent reads. */
  portals: Site[];
  stops: Map<Site, string>;
}

/** The search settings and every source there is to read, switched off and paused ones included. Throws when a setting cannot be read. */
export function configuredSources(places: SourcingPlaces, now: Date): Configured {
  const settings = Settings.open(places.dataDir);
  try {
    const search = loadSearch(settings);
    return { search, sources: sourcesOf(places, settings, search, now).sources, portals: portalSites(settings), stops: portalStops(places, settings, now) };
  } finally {
    settings.close();
  }
}

/** Everything a pass needs, read before anything is fetched. Throws when a setting, the profile or an old store cannot be read. */
function prepare(db: DatabaseSync, places: SourcingPlaces, runId: string, now: () => Date) {
  // The current pipeline still writes the tracker and its history, so the ledger takes in what is new.
  const readings = [readTracker(places.dataDir), readRunHistory(places.stateDb)];
  transaction(db, () => importOldStores({ db, who: "pipeline", reason: `before ${runId} sources`, at: now().toISOString() }, readings));
  const settings = Settings.open(places.dataDir);
  try {
    const env = environmentOf(places, settings);
    const paths = dataPaths({ ...env, AUTOPILOT_DATA: places.dataDir, AUTOPILOT_RESUMES: "" });
    const search = loadSearch(settings);
    const { sources, status } = sourcesOf(places, settings, search, now());
    const leftOut = new Set(latestRun(db)?.leftOut ?? []);
    const stops = portalStops(places, settings, now());
    return {
      portals: portalSites(settings).filter((site) => !leftOut.has(site) && !stops.has(site)),
      search,
      logistics: loadLogistics(paths.profilePath),
      skills: loadSkills(paths.profilePath),
      apis: apisFromEnv(env),
      collection: status,
      sources,
    };
  } finally {
    settings.close();
  }
}

/**
 * Sources the run until every source is read, the batch is full or the time budget is spent,
 * then selects the rest of the batch. Returns without finishing when the run stops or
 * `signal` aborts. A failure that stops all sourcing is recorded on the run, not thrown.
 */
export async function sourceRun(db: DatabaseSync, places: SourcingPlaces, runId: string, now: () => Date, signal: AbortSignal): Promise<void> {
  try {
    const ready = prepare(db, places, runId, now);
    const read = store.sourcesRead(db, runId);
    const unread = ready.sources.filter((s) => !read.has(sourceKey(s)) && isRead(db, sourceKey(s)));
    const portals = ready.portals.filter((site) => !read.has(site) && isRead(db, site));
    const kinds = new Set(ready.sources.filter((s) => read.has(sourceKey(s)) || isRead(db, sourceKey(s))).map((s) => kindOf(s.system)));
    if (portals.length > 0 || ready.portals.some((site) => read.has(site))) kinds.add("portals");
    const quota = quotas(ready.search.batchSize, ready.search.shares, kinds);
    const pass: Pass = { db, runId, now, search: ready.search, logistics: ready.logistics, skills: ready.skills, quota };
    transaction(db, () => {
      store.beginSourcing(db, runId, read.size + unread.length + portals.length, ready.collection, quota, now().toISOString());
      queueReads(change(pass, "sourcing began"), runId, portals);
    });
    const context = readContext(ready.search, new HostLimiter(ready.search.limits), ready.apis, now(), (id) => store.storedPosting(db, id));
    const outcome = await readSources(pass, unread, context, signal);
    if (outcome === "halted") return;
    transaction(db, () => {
      if (!running(db, runId)) return;
      cancelReads(change(pass, "sourcing ended"), runId, `sourcing ended: ${outcome.replaceAll("_", " ")}`);
      selectRest(pass);
      finish(db, runId, outcome, null, now);
    });
  } catch (error) {
    if (signal.aborted) return;
    transaction(db, () => finish(db, runId, "failed", errorMessage(error), now));
  }
}

/** What an adapter is given to read a source under these settings. */
export function readContext(search: SearchConfig, limiter: HostLimiter, apis: AdapterContext["apis"], now: Date, stored: AdapterContext["stored"]): AdapterContext {
  return {
    limiter,
    apis,
    now,
    stored,
    detailMaxAgeDays: search.detailMaxAgeDays,
    // The Bundesagentur takes 0 to 100 days.
    search: { relevant: (title) => titlePasses(title, search), publishedWithinDays: Math.min(100, search.freshnessDays), maxPages: search.bundesagenturMaxPages },
  };
}

type ReadOutcome = "done" | "batch_full" | "out_of_time" | "halted";

/** Reads the sources, hosts at once and one host's boards in turn, storing each as soon as it is read. */
async function readSources(pass: Pass, sources: Source[], context: AdapterContext, signal: AbortSignal): Promise<ReadOutcome> {
  const { db, runId, search } = pass;
  const full = (): boolean => search.earlySelectScore !== null && store.selectedCount(db, runId) >= search.batchSize;
  if (signal.aborted || !running(db, runId)) return "halted";
  if (full()) return "batch_full";
  const pending = (): boolean => readsPending(db, runId);
  if (sources.length === 0 && !pending()) return "done";
  const fetched = fetchInParallel(
    sources,
    search.parallelBoards,
    (s) => (s.origin === "collected" ? "collected" : boardHost(s.system, s.board, context.apis)),
    // Null: not read, because its kind's budget is spent.
    async (s) => (spent(pass, kindOf(s.system)) ? null : s.read(context).catch((error: unknown) => ({ board: s.board, postings: [], rejected: [], error: errorMessage(error) }))),
  );
  const ended = Promise.withResolvers<ReadOutcome>();
  let over = false;
  const end = (outcome: ReadOutcome): void => {
    over = true;
    ended.resolve(outcome);
  };
  const deadline = setTimeout(() => end("out_of_time"), search.discoveryBudgetMinutes * 60_000);
  let left = sources.length;
  /** Ends the pass once nothing is left to read, by the pipeline or by an agent, or the batch is full. */
  const settle = (): void => {
    if (left === 0 && !pending()) end("done");
    else if (full()) end("batch_full");
  };
  const watch = setInterval(() => (signal.aborted || !running(db, runId) ? end("halted") : settle()), HALT_CHECK_MS);
  for (const [i, result] of fetched.results.entries()) {
    const source = sources[i] as Source;
    result
      .then((read) => {
        if (over) return;
        if (signal.aborted) return end("halted");
        if (read === null) {
          left--;
          return settle();
        }
        const stored = transaction(db, () => {
          // Checked with the write lock held: a stop that arrived during the read wins.
          if (!running(db, runId)) return false;
          takeIn(pass, read.postings);
          store.markSourceRead(db, runId, { key: sourceKey(source), system: source.system, board: source.board, error: read.error });
          recordRead(change(pass, "read for the run"), sourceKey(source), read.postings.length, read.error);
          return true;
        });
        if (!stored) return end("halted");
        left--;
        settle();
      })
      .catch((error: unknown) => {
        over = true;
        ended.reject(error);
      });
  }
  try {
    return await ended.promise;
  } finally {
    clearTimeout(deadline);
    clearInterval(watch);
    fetched.halt();
  }
}

const repeats = (job: LedgerJob): string => `ledger: this role is already ${job.id}, "${job.role}" at ${job.company} (${job.status})`;

const asRole = (p: Posting): Name => ({ company: p.company, role: p.title, url: p.applyUrl });

/** Decides what becomes of each posting of one source: merged, known, filtered, or scored and perhaps selected early. */
function takeIn(pass: Pass, postings: SourcedPosting[]): void {
  const { db, runId, search, logistics, skills } = pass;
  const at = pass.now();
  let known = ledgerMatcher(db);
  for (const { firstSeen, lastSeen, ...read } of postings) {
    if (store.hasPosting(db, runId, read.id)) continue;
    const posting: Posting = {
      ...(read as Omit<Posting, "firstSeen" | "lastSeen" | "mergeKey" | "canonicalId" | "removedAt">),
      firstSeen: firstSeen ?? store.storedPosting(db, read.id)?.firstSeen ?? at.toISOString(),
      lastSeen: lastSeen ?? at.toISOString(),
      mergeKey: mergeKey(read),
      canonicalId: null,
      removedAt: null,
    };
    const first = store.mergedInto(db, runId, posting.mergeKey);
    if (first) {
      const reason = `duplicate: the same company, title and city as "${first.title}" from ${first.source} board ${first.board}`;
      store.keepPosting(db, runId, { posting: { ...posting, canonicalId: first.id }, outcome: "merged", reason });
      continue;
    }
    const job = known(asRole(posting));
    if (job) {
      store.keepPosting(db, runId, { posting, outcome: "known", reason: repeats(job), jobId: job.id });
      continue;
    }
    const filtered = hardFilterReason(posting, logistics, search, at);
    if (filtered) {
      store.keepPosting(db, runId, { posting, outcome: "filtered", reason: filtered });
      continue;
    }
    const kind = kindOf(posting.source);
    if (spent(pass, kind)) {
      store.keepPosting(db, runId, { posting, outcome: "filtered", reason: `budget: ${kind.replaceAll("_", " ")} stop at ${search.budgets[kind]} postings a run` });
      continue;
    }
    const breakdown = scorePosting(posting, logistics, search, skills, at);
    const bar = search.earlySelectScore;
    if (bar !== null && breakdown.total >= bar && store.selectedCount(db, runId) < search.batchSize && hasRoom(pass, kind)) {
      const jobId = enter(pass, posting, breakdown, `selected early: score ${breakdown.total} is at or above the early-select bar ${bar}`);
      store.keepPosting(db, runId, { posting, outcome: "selected", breakdown, jobId });
      syncTask(change(pass, "selected early"), jobId);
      known = ledgerMatcher(db);
    } else store.keepPosting(db, runId, { posting, outcome: "scored", breakdown });
  }
}

/** Takes a selected posting into the ledger and through the stages it has passed; returns its job. */
function enter(pass: Pick<Pass, "db" | "runId" | "now">, posting: Posting, breakdown: ScoreBreakdown, why: string): string {
  const c: Change = { db: pass.db, who: "pipeline", reason: why, at: pass.now().toISOString() };
  const { id: postingId, source, board, title, location, applyUrl } = posting;
  const jobId = addSourced(c, asRole(posting), { tookIn: { run: pass.runId, source, board }, produced: { postingId, title, location, applyUrl } });
  advance(c, jobId, "scored", { tookIn: { postingId }, produced: { score: breakdown.total, breakdown } });
  advance(c, jobId, "selected", { tookIn: { score: breakdown.total }, produced: { why } });
  passAsFresh(c, jobId, posting);
  return jobId;
}

/** Takes in the postings an agent read on a portal, as those of any source; call it inside a transaction while the run sources. */
export function takeInPortal(c: Change, runId: string, user: Pick<Pass, "search" | "logistics" | "skills">, postings: SourcedPosting[]): void {
  const { search, logistics, skills } = user;
  takeIn({ db: c.db, runId, now: () => new Date(c.at), search, logistics, skills, quota: store.quotaOf(c.db, runId) }, postings);
}

/** Why an agent should stop reading portals now, or null while the run takes more of them. */
export function portalBatchStop(db: DatabaseSync, runId: string, search: SearchConfig): string | null {
  if (search.earlySelectScore !== null && store.selectedCount(db, runId) >= search.batchSize) return "the batch is full";
  const budget = search.budgets.portals;
  return budget !== null && ofKind(db, runId, "portals", ["scored", "selected", "left_out"]) >= budget ? "the portals' budget is spent" : null;
}

/**
 * Fills what early selection left of the batch: first each kind of source up to its share with
 * its best jobs, then the slots a kind could not fill with the best of the rest.
 */
function selectRest(pass: Pass): void {
  const { db, runId, search } = pass;
  let taken = store.selectedCount(db, runId);
  const ranked = rankJobs(store.waiting(db, runId)).map((w, i) => ({ ...w, rank: taken + i + 1 }));
  const decided = new Set<string>();
  /** Two postings of one role in two cities are one role to the ledger. */
  const isKnown = (w: (typeof ranked)[number]): boolean => {
    const job = ledgerMatcher(db)(asRole(w.posting));
    if (!job) return false;
    decided.add(w.id);
    store.decidePosting(db, runId, w.id, "known", repeats(job), job.id);
    return true;
  };
  for (const overflow of [false, true]) {
    for (const w of ranked) {
      if (taken >= search.batchSize) break;
      if (decided.has(w.id) || (!overflow && !hasRoom(pass, kindOf(w.posting.source))) || isKnown(w)) continue;
      taken++;
      const left = overflow ? ", in a slot another kind of source left empty" : "";
      const jobId = enter(pass, w.posting, w.breakdown, `selected: ranked ${w.rank} (score ${w.score}) in the batch of ${search.batchSize}${left}`);
      decided.add(w.id);
      store.decidePosting(db, runId, w.id, "selected", null, jobId);
      syncTask(change(pass, "selected"), jobId);
    }
  }
  for (const w of ranked) {
    if (!decided.has(w.id) && !isKnown(w)) store.decidePosting(db, runId, w.id, "left_out", `selection: ranked ${w.rank} (score ${w.score}), below the batch of ${search.batchSize}`, null);
  }
}

/**
 * Gives the slots that closed postings freed to the best jobs selection left out, once the run
 * has sourced. Call it inside a transaction.
 */
export function refill(db: DatabaseSync, runId: string, batchSize: number, now: () => Date): void {
  const state = store.sourcingState(db, runId);
  if (state === null || state === "sourcing" || state === "failed") return;
  let free = batchSize - store.selectedCount(db, runId);
  if (free <= 0) return;
  for (const w of rankJobs(store.waiting(db, runId, "left_out"))) {
    const job = ledgerMatcher(db)(asRole(w.posting));
    if (job) {
      store.decidePosting(db, runId, w.id, "known", repeats(job), job.id);
      continue;
    }
    const jobId = enter({ db, runId, now }, w.posting, w.breakdown, `selected: the next best (score ${w.score}) for a slot a closed posting freed`);
    store.decidePosting(db, runId, w.id, "selected", null, jobId);
    syncTask({ db, who: "pipeline", reason: "selected", at: now().toISOString() }, jobId);
    if (--free === 0) return;
  }
}
