// The pipeline MCP server: the tools an agent uses to drive a run.

import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod";

import {
  DEFAULT_SELECTION_SIZE,
  defaultDiscoveryConfig,
  runDiscovery,
  selectJobs,
  type DiscoveryConfig,
} from "../discovery/discover.ts";
import { LogisticsError } from "../discovery/logistics.ts";
import { SOURCES } from "../discovery/posting.ts";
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
      filtered: z.number().int(),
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
        "In phase discovery: fetch the given job boards, store each posting, add the new ones to the run as discovered jobs, and mark those that fail a hard filter from profile logistics (location, on-site rules, hours, start date, study end) as filtered with the reason. Calling it again adds only postings the run does not have yet. A board that cannot be read is reported with its error and does not fail the call.",
      inputSchema: {
        sources: z
          .array(z.object({ system: z.enum(SOURCES), board: z.string().min(1) }))
          .min(1)
          .describe("Boards to read, for example { system: 'greenhouse', board: 'celonis' }."),
      },
      outputSchema: discoveryOutput,
    },
    async ({ sources }) => guardedAsync(async () => result({ boards: await runDiscovery(store, sources, discovery) })),
  );

  server.registerTool(
    "select_jobs",
    {
      title: "Select jobs",
      description: `In phase selection: keep the top limit discovered jobs (default ${DEFAULT_SELECTION_SIZE}) as selected and skip the rest with their rank. Ranked by newest posting first until weighted scoring exists. Calling it again changes nothing.`,
      inputSchema: { limit: z.number().int().min(1).default(DEFAULT_SELECTION_SIZE) },
      outputSchema: selectionOutput,
    },
    ({ limit }) => guarded(() => result({ ...selectJobs(store, limit) })),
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
  if (error instanceof StateError || error instanceof LogisticsError) {
    return { content: [{ type: "text", text: error.message }], isError: true };
  }
  throw error;
}
