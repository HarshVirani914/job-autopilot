// The pipeline MCP server: the tools an agent uses to drive a run.

import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod";

import {
  configuredBatchSize,
  configuredSources,
  defaultDiscoveryConfig,
  runDiscovery,
  selectJobs,
  type DiscoveryConfig,
} from "../discovery/discover.ts";
import { GERMAN_LEVELS, SearchConfigError } from "../discovery/search.ts";
import { RunLimiters } from "../discovery/limiter.ts";
import { LogisticsError } from "../discovery/logistics.ts";
import { SOURCES } from "../discovery/posting.ts";
import { ProfileSkillsError } from "../discovery/scoring.ts";
import { TrackerError } from "../discovery/tracker.ts";
import { JOB_STATES, PHASES, RUN_STATUSES, type JobState } from "./states.ts";
import { StateError, type Run, type RunStore } from "./store.ts";

const runShape = {
  id: z.string(),
  dryRun: z.boolean(),
  phase: z.enum(PHASES),
  status: z.enum(RUN_STATUSES),
  startedAt: z.string(),
  updatedAt: z.string(),
  stopReason: z.string().nullable(),
};

const runOutput = { run: z.object(runShape) };

const statusOutput = {
  run: z.object(runShape).nullable(),
  jobCounts: z.record(z.enum(JOB_STATES), z.number().int()),
  jobs: z.array(
    z.object({
      id: z.string(),
      state: z.enum(JOB_STATES),
      updatedAt: z.string(),
      reason: z.string().nullable(),
      title: z.string().nullable(),
      company: z.string().nullable(),
      location: z.string().nullable(),
      postedAt: z.string().nullable(),
      firstSeen: z.string().nullable(),
      lastSeen: z.string().nullable(),
      change: z.enum(["new", "changed", "unchanged"]).nullable(),
      score: z.number().nullable(),
      scoreBreakdown: z
        .object({
          total: z.number(),
          mustHaves: z.object({ score: z.number(), weight: z.number(), covered: z.array(z.string()), missing: z.array(z.string()) }),
          roleType: z.object({ score: z.number(), weight: z.number(), type: z.string(), tier: z.string() }),
          freshness: z.object({ score: z.number(), weight: z.number(), ageDays: z.number().int() }),
          angle: z.object({ score: z.number(), weight: z.number(), angle: z.string().nullable(), keywords: z.array(z.string()) }),
          german: z.object({
            level: z.enum(GERMAN_LEVELS).nullable(),
            confidence: z.number(),
            required: z.boolean(),
            evidence: z.string().nullable(),
          }),
        })
        .nullable(),
      sources: z.array(
        z.object({
          id: z.string(),
          source: z.string(),
          board: z.string(),
          sourceId: z.string(),
          applyUrl: z.string(),
          removed: z.boolean(),
        }),
      ),
    }),
  ),
};

const discoveryOutput = {
  boards: z.array(
    z.object({
      system: z.enum(SOURCES),
      board: z.string(),
      found: z.number().int(),
      added: z.number().int(),
      changed: z.number().int(),
      merged: z.number().int(),
      tracked: z.number().int(),
      filtered: z.number().int(),
      removed: z.array(z.string()),
      rejected: z.array(z.object({ entry: z.string(), reason: z.string() })),
      error: z.string().nullable(),
    }),
  ),
};

const selectionOutput = {
  limit: z.number().int(),
  selected: z.array(z.string()),
  skipped: z.array(z.string()),
};

export function createPipelineServer(
  store: RunStore,
  discovery: DiscoveryConfig = defaultDiscoveryConfig,
): McpServer {
  const server = new McpServer({ name: "job-autopilot-pipeline", version: "0.1.0" });
  const limiters = new RunLimiters();

  server.registerTool(
    "start_run",
    {
      title: "Start run",
      description:
        "Start a new overnight run in phase warm-up. With dry_run true the run does everything except the final Submit click. Fails while another run is running or stopped; resume that one instead.",
      inputSchema: { dry_run: z.boolean().default(false) },
      outputSchema: runOutput,
    },
    ({ dry_run }) => guarded(() => runResult(store.startRun(dry_run))),
  );

  server.registerTool(
    "get_status",
    {
      title: "Get status",
      description:
        "Read the latest run (phase, status, dry-run flag) and the state of each of its jobs. run is null when no run was ever started.",
      outputSchema: statusOutput,
      annotations: { readOnlyHint: true },
    },
    () => guarded(() => statusResult(store)),
  );

  server.registerTool(
    "stop_run",
    {
      title: "Stop run",
      description:
        "Halt the open run immediately. Its phase and job states are kept, and resume_run continues from there. Stopping a stopped run changes nothing.",
      inputSchema: { reason: z.string().optional() },
      outputSchema: runOutput,
    },
    ({ reason }) => guarded(() => runResult(store.stopRun(reason ?? null))),
  );

  server.registerTool(
    "resume_run",
    {
      title: "Resume run",
      description:
        "Continue the open run from its saved phase, after a stop or a restart. Resuming a running run changes nothing.",
      outputSchema: runOutput,
    },
    () => guarded(() => runResult(store.resumeRun())),
  );

  server.registerTool(
    "complete_phase",
    {
      title: "Complete phase",
      description:
        "Mark the named phase of the running run as done and move to the next phase; completing reporting finishes the run. The phase must be the run's current phase.",
      inputSchema: { phase: z.enum(PHASES) },
      outputSchema: runOutput,
    },
    ({ phase }) => guarded(() => runResult(store.completePhase(phase))),
  );

  server.registerTool(
    "run_discovery",
    {
      title: "Run discovery",
      description:
        "In phase discovery: fetch job boards and Bundesagentur searches (the given ones, or the sources and bundesagentur searches in search.yml), store each posting and add it to the run as a discovered job. The same posting on several sources becomes one job. A job the tracker already has (same or near-duplicate role at the same company) is skipped. A job that fails a hard filter (search titles and exclusions, freshness, location, on-site rules, start date, study end, German above the allowed level) is filtered with the reason. The rest get a weighted score with a breakdown, shown by get_status. Calling it again adds postings the run does not have yet, evaluates changed postings again and skips jobs whose posting is gone from its board. Every request goes through a per-host limiter (rate_limit in search.yml): 403 and 429 are retried with backoff, and a bot wall stops that host for the rest of the run. A board that cannot be read, or only partly, is reported with its error and does not fail the call; the Bundesagentur API is unofficial and is read at low volume (v6 search, v4 when v6 fails).",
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
      guardedAsync(async () =>
        result({ boards: await runDiscovery(store, sources ?? configuredSources(discovery), discovery, limiters) }),
      ),
  );

  server.registerTool(
    "select_jobs",
    {
      title: "Select jobs",
      description:
        "In phase selection: keep the top limit discovered jobs (default: batch_size in search.yml) as selected and skip the rest with their rank. Ranked by score, then newest posting. Calling it again changes nothing.",
      inputSchema: { limit: z.number().int().min(1).optional() },
      outputSchema: selectionOutput,
    },
    ({ limit }) => guarded(() => result({ ...selectJobs(store, limit ?? configuredBatchSize(discovery)) })),
  );

  return server;
}

function runResult(run: Run): CallToolResult {
  return result({ run });
}

function statusResult(store: RunStore): CallToolResult {
  const run = store.latestRun() ?? null;
  const jobs = run ? store.jobs(run.id) : [];
  const jobCounts = Object.fromEntries(JOB_STATES.map((s) => [s, 0])) as Record<JobState, number>;
  for (const job of jobs) jobCounts[job.state] += 1;
  return result({ run, jobCounts, jobs });
}

function result(structuredContent: Record<string, unknown>): CallToolResult {
  return {
    content: [{ type: "text", text: JSON.stringify(structuredContent, null, 2) }],
    structuredContent,
  };
}

/** Turns a refused request into a tool error the agent can read; other errors propagate. */
function guarded(fn: () => CallToolResult): CallToolResult {
  try {
    return fn();
  } catch (error) {
    return refusal(error);
  }
}

async function guardedAsync(fn: () => Promise<CallToolResult>): Promise<CallToolResult> {
  try {
    return await fn();
  } catch (error) {
    return refusal(error);
  }
}

function refusal(error: unknown): CallToolResult {
  if (
    error instanceof StateError ||
    error instanceof LogisticsError ||
    error instanceof SearchConfigError ||
    error instanceof ProfileSkillsError ||
    error instanceof TrackerError
  ) {
    return { content: [{ type: "text", text: error.message }], isError: true };
  }
  throw error;
}
