// The discovery tools: read the job boards, then select the jobs to tailor.

import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";

import { loadCollection } from "../../collect/set.ts";
import { configuredBatchSize, routesBoardJobs, configuredSources, runDiscovery } from "../../discovery/discover.ts";
import { DROP_KINDS, dropJob, MAX_DROPS_PER_RUN } from "../../discovery/drop.ts";
import { selectJobs } from "../../discovery/selection.ts";
import { BOARD_SYSTEMS } from "../../discovery/registry.ts";
import { SOURCES } from "../../discovery/posting.ts";
import { routeNeeded } from "../../applying/route.ts";
import { StateError } from "../store.ts";
import { guarded, guardedAsync, result } from "./shared.ts";
import type { ToolDeps } from "./deps.ts";

const discoveryOutput = {
  collection: z.object({
    status: z.enum(["fresh", "missing", "invalid", "stale", "not-used"]),
    collectedAt: z.string().nullable(),
    detail: z.string().nullable(),
  }),
  boards: z.array(
    z.object({
      system: z.enum(SOURCES),
      board: z.string(),
      origin: z.enum(["collected", "local"]),
      found: z.number().int(),
      added: z.number().int(),
      changed: z.number().int(),
      merged: z.number().int(),
      tracked: z.number().int(),
      filtered: z.number().int(),
      removed: z.array(z.string()),
      discovered: z.array(z.object({ system: z.enum(BOARD_SYSTEMS), board: z.string() })),
      rejected: z.array(z.object({ entry: z.string(), reason: z.string() })),
      error: z.string().nullable(),
    }),
  ),
  outcome: z.enum(["done", "out-of-time", "batch-full"]),
  budgetMinutes: z.number(),
  unread: z.array(z.object({ system: z.enum(SOURCES), board: z.string() })),
};

const selectionOutput = {
  limit: z.number().int(),
  selected: z.array(z.string()),
  skipped: z.array(z.string()),
  routing: z.array(z.string()),
};

/** Registers the tools that read the job boards and select the jobs to tailor. */
export function registerDiscoveryTools(server: McpServer, deps: ToolDeps): void {
  const { store, discovery, limiters, background, applyingDeps } = deps;
  server.registerTool(
    "run_discovery",
    {
      title: "Run discovery",
      description:
        "In phase discovery: fetch job boards and Bundesagentur searches (the given ones, or by default the sources and bundesagentur searches in the search settings plus the registry boards with source manual or discovered that are not pruned), store each posting and add it to the run as a discovered job. The same posting on several sources becomes one job. A job the tracker already has (same or near-duplicate role at the same company) is skipped. A job that fails a hard filter (search titles and exclusions, freshness, location, on-site rules, start date, study end, German above the allowed level) is filtered with the reason. The rest get a weighted score with a breakdown, shown by get_status. Calling it again adds postings the run does not have yet, evaluates changed postings again and skips jobs whose posting is gone from its board. Every request goes through a per-host limiter (rate_limit in the search settings): 403 and 429 are retried with backoff, and a bot wall stops that host for the rest of the run. Each read of a registry board counts as its validation, and a posting whose apply URL names another board the registry can read adds that board to the registry as discovered (listed per board under discovered), so the next default call reads it. A board that cannot be read, or only partly, is reported with its error and does not fail the call; the Bundesagentur API is unofficial and is read at low volume (v6 search, v4 when v6 fails). Without sources, the collected set the scheduled collection made (downloaded before the run) is used when it is at most 12 hours old: each source it read completely is stored from it (origin collected), and only the others (not in the set, failed, partly read or skipped, as Workday is by the scheduled collection) are read now (origin local). collection says whether the set was fresh, missing, invalid or stale; when it is not fresh every source is read now. Given sources are always read now. Each board is stored as soon as its read finishes; with early_select_score in the search settings a job scoring at least that is selected at once (up to batch_size). The read stops after discovery_budget_minutes (the search settings, default 75), outcome out-of-time, and as soon as early selection has selected batch_size jobs with sources left, outcome batch-full; either way unread lists the sources not read, and the next round or run reads them first. For the pipelined run use start_discovery, which reads in the background.",
      inputSchema: {
        sources: z
          .array(z.object({ system: z.enum(SOURCES), board: z.string().min(1), company: z.string().min(1).optional() }))
          .min(1)
          .optional()
          .describe(
            "Boards to read, for example { system: 'greenhouse', board: 'celonis' }. Lever takes a slug or https://jobs.eu.lever.co/{slug} for the EU region; Workday takes the careers URL https://{company}.wdN.myworkdayjobs.com/{site}; bundesagentur takes a search, '{keywords}' for all of Germany or '{keywords} @ {place} +{radius}km', for example 'Werkstudent KI @ Nürnberg +100km'. company, when given, names the company in place of what the source says. Default: the sources in search.yml.",
          ),
      },
      outputSchema: discoveryOutput,
    },
    async ({ sources }) =>
      guardedAsync(async () => {
        const read = store.latestRun();
        if (read && background.reading(read.id)) {
          throw new StateError(`Discovery of run ${read.id} is reading in the background (start_discovery); follow it with get_discovery.`);
        }
        if (sources !== undefined) {
          const { boards, outcome, budgetMinutes, unread } = await runDiscovery(store, sources, discovery, limiters);
          return result({
            collection: { status: "not-used", collectedAt: null, detail: "sources were given" },
            boards,
            outcome,
            budgetMinutes,
            unread: unread.map((s) => ({ system: s.system, board: s.board })),
          });
        }
        store.lookup.runningIn("discovery");
        const { set, ...collection } = loadCollection(discovery.collectedPath, discovery.now());
        const done = await runDiscovery(store, configuredSources(discovery, store), discovery, limiters, { collected: set });
        return result({
          collection,
          boards: done.boards,
          outcome: done.outcome,
          budgetMinutes: done.budgetMinutes,
          unread: done.unread.map((s) => ({ system: s.system, board: s.board })),
        });
      }),
  );

  server.registerTool(
    "select_jobs",
    {
      title: "Select jobs",
      description:
        "In phase selection: keep the top limit discovered jobs (default: batch_size in the search settings) and skip the rest with their rank. Ranked by score, then newest posting. Jobs already selected count toward the limit wherever they are now (selected early during discovery, drafting, applied to), so it fills only the slots left and calling it again changes nothing. A top job whose application page is not known yet (one found on a job board: Bundesagentur, XING, StepStone, Indeed, LinkedIn) is not selected at once: it is listed under routing, and next_route hands it to the browser agent to follow to its application form first. While any route is open the jobs below the top stay discovered, as spares for a job without a way to apply.",
      inputSchema: { limit: z.number().int().min(1).optional() },
      outputSchema: selectionOutput,
    },
    ({ limit }) => guarded(() => result({ ...selectJobs(store, limit ?? configuredBatchSize(discovery), routesBoardJobs(discovery) ? routeNeeded(applyingDeps) : undefined) })),
  );

  server.registerTool(
    "drop_job",
    {
      title: "Drop a job from the run",
      description: `Remove a discovered or selected job from the run when it must not be applied to, with a reason that is kept on the job: kind already-applied (give evidence: where the application is on record; the tracker gets an Applied row so no later run picks it up), posting-closed, no-way-to-apply, or duplicate (give kept_job_id, the job that stays). detail must say what you saw and where, in at least 30 characters. Refused for any other state (flag a job in work with flag_job) and after ${MAX_DROPS_PER_RUN} drops in one run: then leave the rest and tell the user. A job being a poor fit is not a reason: scoring and selection decide that.`,
      inputSchema: {
        job_id: z.string().min(1),
        kind: z.enum(DROP_KINDS),
        detail: z.string().min(1),
        evidence: z.string().min(1).optional(),
        kept_job_id: z.string().min(1).optional(),
      },
      outputSchema: {
        jobId: z.string(),
        state: z.literal("skipped"),
        reason: z.string(),
        dropped: z.number().int(),
        tracker: z.string().nullable(),
      },
    },
    ({ job_id, kind, detail, evidence, kept_job_id }) =>
      guarded(() => result({ ...dropJob(store, discovery.dataDir, { jobId: job_id, kind, detail, evidence, keptJobId: kept_job_id }) })),
  );
}
