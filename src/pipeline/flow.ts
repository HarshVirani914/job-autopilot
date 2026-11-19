// The pipelined overnight run (issue #39): discovery reads in the background of this
// server process while agents draft and apply, a run's stage timings, and a plain wait
// for agents that must ask again later.

import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod";

import { boardKeyOf, loadCollection } from "../collect/set.ts";
import { configuredSources, runDiscovery, type BoardReport, type DiscoveryConfig, type SourceRef } from "../discovery/discover.ts";
import type { RunLimiters } from "../discovery/limiter.ts";
import { LogisticsError } from "../discovery/logistics.ts";
import { SOURCES } from "../discovery/posting.ts";
import { RegistryError } from "../discovery/registry.ts";
import { ProfileSkillsError } from "../discovery/scoring.ts";
import { loadSearch, SearchConfigError } from "../discovery/search.ts";
import { TrackerError } from "../discovery/tracker.ts";
import { JOB_STATES, type JobState } from "./states.ts";
import { StateError, type RunStore } from "./store.ts";

export const DISCOVERY_STATES = ["idle", "reading", "done", "out-of-time", "stopped", "failed"] as const;
export type DiscoveryState = (typeof DISCOVERY_STATES)[number];

interface Reading {
  runId: string;
  state: DiscoveryState;
  startedAt: string;
  deadline: string;
  sources: SourceRef[];
  alreadyRead: number;
  reports: BoardReport[];
  unread: SourceRef[];
  error: string | null;
  collection: string;
  controller: AbortController;
}

export interface DiscoveryView {
  runId: string | null;
  state: DiscoveryState;
  /** Wall-clock times of this read: when it started and when its time budget runs out. */
  startedAt: string | null;
  deadline: string | null;
  /** Sources this read takes on, and those the run read before it (an earlier call, or before a restart). */
  sources: number;
  alreadyRead: number;
  read: number;
  left: number;
  found: number;
  added: number;
  filtered: number;
  tracked: number;
  /** Jobs of the run selected so far, early or by select_jobs; never more than batch_size. */
  selected: number;
  errors: { system: string; board: string; error: string }[];
  /** After running out of time: the sources carried over to the next run. */
  unread: { system: string; board: string }[];
  collection: string | null;
  detail: string;
}

/**
 * The discovery read running in the background of this server process. One per
 * process: the state database keeps what it stored and which sources it read, so after
 * a restart start_discovery goes on with the sources the run has not read yet.
 */
export class BackgroundDiscovery {
  #current: Reading | null = null;

  /** Whether this process is reading for run `runId` now. */
  reading(runId: string): boolean {
    return this.#current?.runId === runId && this.#current.state === "reading";
  }

  /** Halts a read in progress, as when the run is stopped. */
  halt(): void {
    this.#current?.controller.abort();
  }

  start(store: RunStore, config: DiscoveryConfig, limiters: RunLimiters): DiscoveryView {
    const run = store.runningRunIn("discovery");
    const current = this.#current;
    if (current?.runId === run.id && ["reading", "done", "out-of-time"].includes(current.state)) return this.view(store);
    const search = loadSearch(config.searchPath);
    const read = store.sourcesRead(run.id);
    const sources = configuredSources(config, store).filter((s) => !read.has(boardKeyOf(s.system, s.board)));
    const { set, status } = loadCollection(config.collectedPath, config.now());
    const started = Date.now();
    const reading: Reading = {
      runId: run.id,
      state: "reading",
      startedAt: new Date(started).toISOString(),
      deadline: new Date(started + search.discoveryBudgetMinutes * 60_000).toISOString(),
      sources,
      alreadyRead: read.size,
      reports: [],
      unread: [],
      error: null,
      collection: status,
      controller: new AbortController(),
    };
    this.#current = reading;
    runDiscovery(store, sources, config, limiters, {
      collected: set,
      signal: reading.controller.signal,
      onBoard: (report) => reading.reports.push(report),
    }).then(
      (result) => {
        reading.state = result.outcome;
        reading.unread = result.unread;
      },
      (error: unknown) => {
        reading.state = error instanceof StateError ? "stopped" : "failed";
        reading.error = error instanceof Error ? error.message : String(error);
        if (reading.state === "failed") console.error(`background discovery failed: ${reading.error}`);
      },
    );
    return this.view(store);
  }

  view(store: RunStore): DiscoveryView {
    const run = store.latestRun();
    const selected = run && run.status !== "finished" ? store.selectedCount() : 0;
    const r = this.#current;
    if (!run || r?.runId !== run.id) {
      const alreadyRead = run ? store.sourcesRead(run.id).size : 0;
      return {
        runId: run?.id ?? null,
        state: "idle",
        startedAt: null,
        deadline: null,
        sources: 0,
        alreadyRead,
        read: 0,
        left: 0,
        found: 0,
        added: 0,
        filtered: 0,
        tracked: 0,
        selected,
        errors: [],
        unread: [],
        collection: null,
        detail:
          "No discovery read runs in this server process for the latest run. In phase discovery, start_discovery reads the sources the run has not read yet.",
      };
    }
    const sum = (key: "found" | "added" | "filtered" | "tracked"): number => r.reports.reduce((n, b) => n + b[key], 0);
    return {
      runId: r.runId,
      state: r.state,
      startedAt: r.startedAt,
      deadline: r.deadline,
      sources: r.sources.length,
      alreadyRead: r.alreadyRead,
      read: r.reports.length,
      left: r.state === "reading" ? r.sources.length - r.reports.length : 0,
      found: sum("found"),
      added: sum("added"),
      filtered: sum("filtered"),
      tracked: sum("tracked"),
      selected,
      errors: r.reports.flatMap((b) => (b.error === null ? [] : [{ system: b.system, board: b.board, error: b.error }])),
      unread: r.unread.map((s) => ({ system: s.system, board: s.board })),
      collection: r.collection,
      detail: DETAILS[r.state] + (r.error ? ` (${r.error})` : ""),
    };
  }
}

const DETAILS: Record<DiscoveryState, string> = {
  idle: "",
  reading: "Reading in the background; jobs are stored, scored and selected early as each board comes in.",
  done: "Every source was read. Read the job boards (if not done yet), then complete_phase discovery and select_jobs.",
  "out-of-time": "The time budget ran out: the unread sources carry over to the next run, read first. Complete phase discovery.",
  stopped: "The read was halted because the run stopped or left phase discovery; after resume_run, start_discovery goes on with the sources not read yet.",
  failed: "The read failed; start_discovery tries the sources not read yet again.",
};

const discoveryShape = {
  runId: z.string().nullable(),
  state: z.enum(DISCOVERY_STATES),
  startedAt: z.string().nullable(),
  deadline: z.string().nullable(),
  sources: z.number().int(),
  alreadyRead: z.number().int(),
  read: z.number().int(),
  left: z.number().int(),
  found: z.number().int(),
  added: z.number().int(),
  filtered: z.number().int(),
  tracked: z.number().int(),
  selected: z.number().int(),
  errors: z.array(z.object({ system: z.enum(SOURCES), board: z.string(), error: z.string() })),
  unread: z.array(z.object({ system: z.enum(SOURCES), board: z.string() })),
  collection: z.string().nullable(),
  detail: z.string(),
};

/** A stage's first and last job, in seconds from the run's start. */
interface StageTiming {
  state: JobState;
  jobs: number;
  firstAt: string | null;
  lastAt: string | null;
  firstSeconds: number | null;
  lastSeconds: number | null;
}

export interface RunTimings {
  runId: string | null;
  startedAt: string | null;
  phases: { phase: string; at: string; seconds: number }[];
  discovery: { startedAt: string; endedAt: string | null; seconds: number | null; sources: number; read: number; unread: number; outcome: string | null }[];
  stages: StageTiming[];
  batch: { size: number; drafted: number; reachedAt: string | null; seconds: number | null };
}

/** Wall-clock times per stage of the latest run, from its recorded phase changes, discovery reads and job moves. */
export function runTimings(store: RunStore, config: DiscoveryConfig): RunTimings {
  const run = store.latestRun();
  const size = loadSearch(config.searchPath).batchSize;
  if (!run) {
    return { runId: null, startedAt: null, phases: [], discovery: [], stages: [], batch: { size, drafted: 0, reachedAt: null, seconds: null } };
  }
  const start = Date.parse(run.startedAt);
  const secs = (at: string | null): number | null => (at === null ? null : Math.round((Date.parse(at) - start) / 1000));
  const moves = store.jobMoves(run.id);
  const stages = JOB_STATES.flatMap((state): StageTiming[] => {
    const at = moves.filter((m) => m.state === state).map((m) => m.at);
    if (at.length === 0) return [];
    const firstAt = at[0] ?? null;
    const lastAt = at.at(-1) ?? null;
    return [{ state, jobs: new Set(moves.filter((m) => m.state === state).map((m) => m.jobId)).size, firstAt, lastAt, firstSeconds: secs(firstAt), lastSeconds: secs(lastAt) }];
  });
  const draftedAt = [...new Map(moves.filter((m) => m.state === "drafted").map((m) => [m.jobId, m.at])).values()].sort();
  const reachedAt = draftedAt[size - 1] ?? null;
  return {
    runId: run.id,
    startedAt: run.startedAt,
    phases: store.runPhases(run.id).map((p) => ({ phase: p.phase, at: p.at, seconds: secs(p.at) ?? 0 })),
    discovery: store.discoverySessions(run.id).map((d) => ({
      ...d,
      seconds: d.endedAt === null ? null : Math.round((Date.parse(d.endedAt) - Date.parse(d.startedAt)) / 1000),
    })),
    stages,
    batch: { size, drafted: draftedAt.length, reachedAt, seconds: secs(reachedAt) },
  };
}

const timingsShape = {
  runId: z.string().nullable(),
  startedAt: z.string().nullable(),
  phases: z.array(z.object({ phase: z.string(), at: z.string(), seconds: z.number().int() })),
  discovery: z.array(
    z.object({
      startedAt: z.string(),
      endedAt: z.string().nullable(),
      seconds: z.number().int().nullable(),
      sources: z.number().int(),
      read: z.number().int(),
      unread: z.number().int(),
      outcome: z.string().nullable(),
    }),
  ),
  stages: z.array(
    z.object({
      state: z.enum(JOB_STATES),
      jobs: z.number().int(),
      firstAt: z.string().nullable(),
      lastAt: z.string().nullable(),
      firstSeconds: z.number().int().nullable(),
      lastSeconds: z.number().int().nullable(),
    }),
  ),
  batch: z.object({ size: z.number().int(), drafted: z.number().int(), reachedAt: z.string().nullable(), seconds: z.number().int().nullable() }),
};

/**
 * The longest single wait (#81): a longer wait is several calls, so no blocking pipeline call
 * comes near the tool timeout Hermes uses (400 s), whose failures trip its circuit breaker.
 */
export const MAX_WAIT_SECONDS = 60;

export function registerFlowTools(
  server: McpServer,
  store: RunStore,
  deps: { discovery: DiscoveryConfig; limiters: RunLimiters; background: BackgroundDiscovery },
): void {
  server.registerTool(
    "start_discovery",
    {
      title: "Start discovery in the background",
      description:
        "In phase discovery: start reading, in the background of this server, the sources a default run_discovery reads (search.yml's sources, the registry's manual and discovered boards, the Bundesagentur searches; sources carried over from a run that ran out of time come first) that the run has not read yet, and return at once. Each board is stored, filtered and scored as soon as its read finishes, and with early_select_score in search.yml a job scoring at least that is selected at once (never more than batch_size), so next_job can hand it out while discovery goes on. Requests go through the same per-host limiter as run_discovery. The read stops after discovery_budget_minutes (search.yml, default 75); the sources left unread carry over to the next run. Calling it while the read runs, or after it finished, returns its progress (as get_discovery does) and starts nothing; after a stop, a failure or a restart it goes on with the sources not read yet. complete_phase discovery is refused while the read runs; stop_run halts it.",
      outputSchema: discoveryShape,
    },
    () => guarded(() => result({ ...deps.background.start(store, deps.discovery, deps.limiters) })),
  );

  server.registerTool(
    "get_discovery",
    {
      title: "Discovery progress",
      description:
        "The background discovery read of the latest run in this server process: state (idle, reading, done, out-of-time, stopped or failed), when it started and when its time budget runs out, the sources read and left, the postings found, jobs added, filtered and tracked, the jobs selected so far, boards that failed with their error, and the sources carried over when time ran out. idle means no read runs in this process for the run (none started, or the server restarted); alreadyRead counts the sources the run read before.",
      outputSchema: discoveryShape,
      annotations: { readOnlyHint: true },
    },
    () => guarded(() => result({ ...deps.background.view(store) })),
  );

  server.registerTool(
    "get_run_timings",
    {
      title: "Run timings",
      description:
        "Wall-clock times of the latest run's stages, in seconds from its start: when it entered each phase, each discovery read (start, end, sources read and unread, outcome), for each job state the first and last time a job entered it, and batch: when the batch_size-th job was drafted (the time to a full batch of drafts).",
      outputSchema: timingsShape,
      annotations: { readOnlyHint: true },
    },
    () => guarded(() => result({ ...runTimings(store, deps.discovery) })),
  );

  server.registerTool(
    "wait",
    {
      title: "Wait",
      description: `Wait the given seconds (at most ${MAX_WAIT_SECONDS}; wait longer with several calls) and return, for an agent told to ask again later (wait.retryAfterSeconds of next_job or next_application, or discovery still reading). It touches nothing, the browser included.`,
      inputSchema: { seconds: z.number().int().min(1).max(MAX_WAIT_SECONDS) },
      outputSchema: { waitedSeconds: z.number().int() },
    },
    async ({ seconds }) => {
      await new Promise((resolve) => setTimeout(resolve, seconds * 1000));
      return result({ waitedSeconds: seconds });
    },
  );
}

function result(structuredContent: Record<string, unknown>): CallToolResult {
  return { content: [{ type: "text", text: JSON.stringify(structuredContent, null, 2) }], structuredContent };
}

function guarded(fn: () => CallToolResult): CallToolResult {
  try {
    return fn();
  } catch (error) {
    if (
      error instanceof StateError ||
      error instanceof SearchConfigError ||
      error instanceof LogisticsError ||
      error instanceof ProfileSkillsError ||
      error instanceof TrackerError ||
      error instanceof RegistryError
    ) {
      return { content: [{ type: "text", text: error.message }], isError: true };
    }
    throw error;
  }
}
