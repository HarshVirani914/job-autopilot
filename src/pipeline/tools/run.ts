// The run-control tools: start, stop, resume, status, phase completion and the run summary.

import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod";

import { GERMAN_LEVELS } from "../../discovery/search.ts";
import { unfinishedApplying } from "../../applying/apply.ts";
import { routesPending } from "../../applying/route.ts";
import { runRetention } from "../../retention/retention.ts";
import { loadPipelineConfig, PipelineConfigError } from "../../pacing/config.ts";
import { buildSummary, renderSummary } from "../../review/summary.ts";
import { stopSignedOutBoards } from "../../boards/preflight.ts";
import { JOB_STATES, PHASES, type JobState } from "../states.ts";
import { StateError, type Run, type RunStore } from "../store.ts";
import { guarded, result, runOutput, runShape } from "./shared.ts";
import type { ToolDeps } from "./deps.ts";

const statusOutput = {
  run: z.object(runShape).nullable(),
  jobCounts: z.record(z.enum(JOB_STATES), z.number().int()),
  jobs: z.array(
    z.object({
      id: z.string(),
      state: z.enum(JOB_STATES),
      updatedAt: z.string().optional(),
      reason: z.string().nullable(),
      title: z.string().nullable(),
      company: z.string().nullable(),
      // The fields below come only with detail true.
      location: z.string().nullable().optional(),
      postedAt: z.string().nullable().optional(),
      firstSeen: z.string().nullable().optional(),
      lastSeen: z.string().nullable().optional(),
      change: z.enum(["new", "changed", "unchanged"]).nullable().optional(),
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
        .nullable()
        .optional(),
      sources: z.array(
        z.object({
          id: z.string(),
          source: z.string(),
          board: z.string(),
          sourceId: z.string(),
          applyUrl: z.string(),
          removed: z.boolean(),
        }),
      )
        .optional(),
    }),
  ),
};

/** Registers the tools that start, stop, resume and report on a run. */
export function registerRunTools(server: McpServer, deps: ToolDeps): void {
  const { store, discovery, pacing, modelProxy, background, retention, applyingDeps } = deps;
  server.registerTool(
    "start_run",
    {
      title: "Start run",
      description:
        "Start a new run in phase warm-up, at any hour, and send the model endpoint its warm-up request (see get_model_status). With dry_run true the run does everything except the final Submit click. With apply_only true (The user asked to apply now) the run is live and starts in phase applying: no discovery, selection, tailoring or gate, and no further rounds; next_application hands out only the jobs the user approved or handed back since their run, and once job is null with no wait, complete_phase applying and report. apply_only cannot be a dry run. Fails while another run is running or stopped; resume that one instead.",
      inputSchema: { dry_run: z.boolean().default(false), apply_only: z.boolean().default(false) },
      outputSchema: runOutput,
    },
    ({ dry_run, apply_only }) =>
      guarded(() => {
        // An invalid pipeline setting is found now, not by the first board page the run opens.
        try {
          loadPipelineConfig(pacing.configPath);
        } catch (error) {
          if (error instanceof PipelineConfigError) throw new StateError(error.message);
          throw error;
        }
        const run = store.lifecycle.startRun(dry_run, apply_only);
        // Housekeeping; a failed sweep must never keep a run from starting.
        try {
          runRetention(store, retention, discovery.now());
        } catch (error) {
          console.error(`retention cleanup failed: ${error instanceof Error ? error.name : typeof error}`);
        }
        // The login preflight's result: a board signed out when last checked stays closed for 24 hours.
        if (pacing.boardSessions !== undefined) {
          try {
            const stopped = stopSignedOutBoards({ sessionsPath: pacing.boardSessions, limits: pacing.limits, config: loadPipelineConfig(pacing.configPath), now: discovery.now() });
            if (stopped.length > 0) console.error(`login preflight: stopped for 24 hours: ${stopped.join(", ")}`);
          } catch (error) {
            console.error(`login preflight failed: ${error instanceof Error ? error.name : typeof error}`);
          }
        }
        void modelProxy?.controller.warmUp();
        return runResult(run);
      }),
  );

  server.registerTool(
    "get_status",
    {
      title: "Get status",
      description:
        "Read the latest run (phase, status, dry-run flag) and its jobs. run is null when no run was ever started. jobCounts always counts every state. jobs lists each job's id, state, title, company, score and reason; without states it leaves out the discovered and filtered ones (thousands, counted in jobCounts), with states only the jobs in those states. detail true adds each job's location, dates, score breakdown and sources (long: use it only to inspect a few jobs, with states).",
      inputSchema: { states: z.array(z.enum(JOB_STATES)).optional(), detail: z.boolean().optional() },
      outputSchema: statusOutput,
      annotations: { readOnlyHint: true },
    },
    ({ states, detail }) => guarded(() => statusResult(store, states, detail ?? false)),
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
    ({ reason }) =>
      guarded(() => {
        const run = store.lifecycle.stopRun(reason ?? null);
        background.halt();
        return runResult(run);
      }),
  );

  server.registerTool(
    "resume_run",
    {
      title: "Resume run",
      description:
        "Continue the open run from its saved phase, after a stop or a restart (for example after the user stopped it), and send the model endpoint a warm-up request. Resuming a running run changes nothing.",
      outputSchema: runOutput,
    },
    () =>
      guarded(() => {
        const wasRunning = store.latestRun()?.status === "running";
        const run = store.lifecycle.resumeRun();
        if (!wasRunning) void modelProxy?.controller.warmUp();
        return runResult(run);
      }),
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
    ({ phase }) =>
      guarded(() => {
        const open = store.latestRun();
        if (phase === "selection" && open?.phase === "selection" && open.status === "running" && routesPending(store) > 0) {
          throw new StateError(
            `${routesPending(store)} selected job(s) still need their application page found: ask next_route and follow each one until it says selection is complete.`,
          );
        }
        if (phase === "applying" && open?.phase === "applying" && open.status === "running") {
          const left = unfinishedApplying(store, applyingDeps);
          if (left.applying.length > 0) {
            throw new StateError(
              `Job(s) ${left.applying.join(", ")} are still applying: finish each (ready_to_submit and record_submission) or flag_job it for the user with what blocks it, then ask next_application again. Applying is complete only when next_application gives no job and no wait.`,
            );
          }
          if (left.released.length > 0) {
            throw new StateError(
              `${left.released.length} released job(s) are still waiting to be applied to (${left.released.join(", ")}): ask next_application and apply to each, until it gives no job and no wait.`,
            );
          }
        }
        if (phase === "discovery" && open && background.reading(open.id)) {
          throw new StateError(
            `Discovery of run ${open.id} is still reading in the background (get_discovery); wait for it to finish, or stop_run.`,
          );
        }
        return runResult(store.lifecycle.completePhase(phase));
      }),
  );

  server.registerTool(
    "get_run_summary",
    {
      title: "Run summary",
      description:
        "Read a run's summary (the latest run by default), as the summary file written at the end of every run has it: submitted jobs with their proof, jobs queued for the user with the reasons, flagged jobs, errors, form values that differ from their source, and the tokens and minutes used. text is the Markdown file's content; use it to explain the night to the user. Works at any hour.",
      inputSchema: { run_id: z.string().min(1).optional() },
      outputSchema: { runId: z.string().nullable(), text: z.string() },
      annotations: { readOnlyHint: true },
    },
    ({ run_id }) =>
      guarded(() => {
        const run = run_id === undefined ? store.latestRun() : store.lifecycle.run(run_id);
        if (!run) {
          if (run_id !== undefined) throw new StateError(`No run ${run_id}.`);
          return result({ runId: null, text: "No run yet." });
        }
        return result({ runId: run.id, text: renderSummary(buildSummary(store, run, discovery.now(), modelProxy?.controller.snapshot() ?? null)) });
      }),
  );
}

function runResult(run: Run): CallToolResult {
  return result({ run });
}

/** The states a bare get_status leaves out of its job list: every posting read, counted only. */
const UNLISTED_STATES: readonly JobState[] = ["discovered", "filtered"];

/**
 * The run and its jobs. The agent polls this many times a night and every answer stays in
 * its context, so by default each job is a short line and the thousands of discovered and
 * filtered postings are only counted; detail gives the whole record.
 */
function statusResult(store: RunStore, states?: readonly JobState[], detail = false): CallToolResult {
  const run = store.latestRun() ?? null;
  const jobs = run ? store.jobs.inRun(run.id) : [];
  const jobCounts = Object.fromEntries(JOB_STATES.map((s) => [s, 0])) as Record<JobState, number>;
  for (const job of jobs) jobCounts[job.state] += 1;
  const listed = jobs.filter((j) => (states ? states.includes(j.state) : !UNLISTED_STATES.includes(j.state)));
  const shown = detail
    ? listed
    : listed.map((j) => ({ id: j.id, state: j.state, title: j.title, company: j.company, score: j.score, reason: j.reason }));
  return result({ run, jobCounts, jobs: shown });
}