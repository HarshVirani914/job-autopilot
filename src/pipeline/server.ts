// The pipeline MCP server: the tools an agent uses to drive a run.

import { join } from "node:path";

import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod";

import { loadCollection } from "../collect/set.ts";
import {
  configuredBatchSize,
  routesBoardJobs,
  configuredSources,
  defaultDiscoveryConfig,
  importRegistry,
  runDiscovery,
  selectJobs,
  validateRegistry,
  type DiscoveryConfig,
} from "../discovery/discover.ts";
import { BOARD_STATUSES, BOARD_SYSTEMS, REGISTRY_SOURCES, RegistryError } from "../discovery/registry.ts";
import { GERMAN_LEVELS, SearchConfigError } from "../discovery/search.ts";
import { RunLimiters } from "../discovery/limiter.ts";
import { LogisticsError } from "../discovery/logistics.ts";
import { SOURCES } from "../discovery/posting.ts";
import { ProfileSkillsError } from "../discovery/scoring.ts";
import { TrackerError } from "../tracker/tracker.ts";
import { dataPaths } from "../config/data-dir.ts";
import { DocumentsError, LANGUAGES } from "../documents/config.ts";
import { defaultStagingConfig, stageDocuments, type StagingConfig } from "../documents/staging.ts";
import { defaultAnswersConfig, type AnswersConfig } from "../answers/provenance.ts";
import { registerAnswerTools } from "../answers/tools.ts";
import { defaultApplyingConfig, held, unfinishedApplying, type ApplyingConfig } from "../applying/apply.ts";
import { registerApplyingTools, registerRouteTools } from "../applying/tools.ts";
import { routeNeeded, routesPending } from "../applying/route.ts";
import { registerBoardTools } from "../boards/tools.ts";
import type { AccountsDeps } from "../accounts/accounts.ts";
import { registerAccountTools } from "../accounts/tools.ts";
import { findConfirmation } from "../replies/replies.ts";
import { registerReplyTools } from "../replies/tools.ts";
import { defaultLogsDir, finishApplication, runRetention, type RetentionConfig } from "../retention/retention.ts";
import { registerRetentionTools } from "../retention/tools.ts";
import { AccountsError, Vault } from "../accounts/vault.ts";
import { gateJobs, gateReasons } from "../gate/gate.ts";
import { loadPipelineConfig } from "../pacing/config.ts";
import { buildSummary, renderSummary } from "../review/summary.ts";
import { stopSignedOutBoards } from "../boards/preflight.ts";
import { SiteLimits } from "../pacing/limits.ts";
import { gateByRunWindow, registerSiteTools, type PacingOptions } from "../pacing/tools.ts";
import { announceQueued, chatOutsideWindow, defaultChatLinks, LogNotifier, type ChatLinks, type ChatNotifier } from "../review/notify.ts";
import { JD_ENUMS } from "../tailoring/application.ts";
import { CV_COMMANDS } from "../tailoring/cv.ts";
import { FIT_STATUSES, FitError, VERDICTS } from "../tailoring/fit.ts";
import { ITEM_KINDS, ProvisionalError } from "../tailoring/provisional.ts";
import {
  addCoverLetter,
  defaultTailoringConfig,
  finishDraft,
  nextJob,
  proposeItem,
  recordFitRows,
  recordJobPosting,
  runCommand,
  buildApplication,
  type TailoringConfig,
} from "../tailoring/tailor.ts";
import { nextJobWait, WAIT_REASONS, type Lisa } from "../lisa/run.ts";
import { BackgroundDiscovery, registerFlowTools } from "./flow.ts";
import { JOB_STATES, PHASES, RUN_STATUSES, type JobState } from "./states.ts";
import { StateError, type Run, type RunStore } from "./store.ts";
import { holdWhileUpstream, tailoringUpstreamWait } from "./upstream.ts";
import { noteCallingAgent, registerRunbookTool, SERVER_INSTRUCTIONS } from "./runbook.ts";

const runShape = {
  id: z.string(),
  dryRun: z.boolean(),
  applyOnly: z.boolean(),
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

const registryEntryShape = {
  system: z.enum(BOARD_SYSTEMS),
  board: z.string(),
  company: z.string().nullable(),
  sources: z.array(z.enum(REGISTRY_SOURCES)),
  status: z.enum(BOARD_STATUSES),
  misses: z.number().int(),
  checkedAt: z.string().nullable(),
  lastError: z.string().nullable(),
  addedAt: z.string(),
  discoveredFrom: z.string().nullable(),
};

const countsShape = z.object({
  total: z.number().int(),
  status: z.record(z.string(), z.number().int()),
  source: z.record(z.string(), z.number().int()),
});

const importOutput = {
  lists: z.array(
    z.object({
      source: z.enum(REGISTRY_SOURCES),
      entries: z.number().int(),
      added: z.number().int(),
      dropped: z.number().int(),
      rejected: z.number().int(),
      rejectedSample: z.array(z.object({ entry: z.string(), reason: z.string() })),
    }),
  ),
  counts: countsShape,
};

const validationOutput = {
  checked: z.array(z.object({ ...registryEntryShape, error: z.string().nullable() })),
  unknown: z.array(z.object({ system: z.enum(BOARD_SYSTEMS), board: z.string() })),
  counts: countsShape,
};

const registryOutput = {
  counts: countsShape,
  entries: z.array(z.object(registryEntryShape)),
};

const selectionOutput = {
  limit: z.number().int(),
  selected: z.array(z.string()),
  skipped: z.array(z.string()),
  routing: z.array(z.string()),
};

const nextJobOutput = {
  job: z
    .object({
      id: z.string(),
      title: z.string().nullable(),
      company: z.string().nullable(),
      location: z.string().nullable(),
      postedAt: z.string().nullable(),
      applyUrl: z.string().nullable(),
      score: z.number().nullable(),
      description: z.string(),
      folder: z.string(),
      sendDate: z.string(),
      startDate: z.string(),
    })
    .nullable(),
  resumed: z.boolean(),
  wait: z
    .object({ reason: z.enum(WAIT_REASONS), detail: z.string(), retryAfterSeconds: z.number().int() })
    .nullable(),
};

const contactShape = z
  .object({ name: z.string(), last_name: z.string().nullable(), gender: z.enum(["f", "m"]).nullable() })
  .nullable();

const intakeShape = z.object({
  cvLang: z.enum(["en", "de"]),
  coverLetter: z.boolean(),
  sendDate: z.string(),
  startDate: z.string(),
  contact: contactShape,
});

const postingOutput = {
  path: z.string(),
  frontMatter: z.record(z.string(), z.unknown()),
  intake: intakeShape,
};

const cvResultShape = {
  command: z.enum(CV_COMMANDS),
  exitCode: z.number().int(),
  ok: z.boolean(),
  stdout: z.string(),
  stderr: z.string(),
  files: z.array(z.object({ path: z.string(), bytes: z.number().int(), written: z.boolean() })),
  truth: z
    .object({
      ok: z.boolean(),
      errors: z.array(z.string()),
      notes: z.array(z.string()),
      provisional: z.array(z.object({ id: z.string(), critical: z.boolean() })),
    })
    .nullable(),
};
const cvOutput = cvResultShape;

const fitShape = {
  verdict: z.enum(VERDICTS),
  reason: z.string(),
  fixFirst: z.string().nullable(),
  proposedVerdict: z.string().nullable(),
  mustHaves: z.array(
    z.object({ must: z.string(), status: z.string(), by: z.enum(["script", "agent"]), evidence: z.string().nullable() }),
  ),
  missing: z.array(z.string()),
};
const fitOutput = fitShape;

const proposalOutput = {
  id: z.string(),
  forApp: z.string(),
  file: z.string(),
  critical: z.boolean(),
  reasons: z.array(z.string()),
};

const draftShape = z.object({
  jobId: z.string(),
  agent: z.string(),
  app: z.string(),
  claimedAt: z.string(),
  frontMatter: z.record(z.string(), z.unknown()).nullable(),
  intake: intakeShape.nullable(),
  fit: z.object(fitShape).nullable(),
  commands: z.array(
    z.object({
      seq: z.number().int(),
      command: z.enum(CV_COMMANDS),
      exitCode: z.number().int(),
      at: z.string(),
      result: z.object(cvResultShape),
    }),
  ),
  proposals: z.array(
    z.object({ id: z.string(), kind: z.string(), critical: z.boolean(), reasons: z.array(z.string()), at: z.string() }),
  ),
});

const stagingOutput = {
  jobId: z.string(),
  folder: z.string(),
  language: z.enum(LANGUAGES),
  roleType: z.string(),
  documents: z.array(
    z.object({
      id: z.string(),
      name: z.string(),
      path: z.string(),
      from: z.enum(["documents", "application"]),
      source: z.string(),
      language: z.enum(LANGUAGES).nullable(),
      pages: z.number().int(),
      bytes: z.number().int(),
    }),
  ),
  skipped: z.array(z.object({ id: z.string(), reason: z.string() })),
  /** Curated documents left out (missing or unreadable), see #78. */
  warnings: z.array(z.string()).optional(),
  anlagen: z.object({ name: z.string(), path: z.string(), pages: z.number().int(), order: z.array(z.string()) }),
  letter: z
    .object({
      language: z.string(),
      salutation: z.string(),
      paragraphs: z.array(z.string()),
      closing: z.string(),
      signature: z.string(),
      text: z.string(),
    })
    .nullable(),
};

/** What the account tools need from main.ts. */
export type AccountsSetup = Pick<AccountsDeps, "vault" | "browser" | "mail" | "mailFrom">;

/** State that belongs to the server process, not to one MCP session. */
export interface ProcessState {
  limiters: RunLimiters;
  background: BackgroundDiscovery;
}

export function newProcessState(): ProcessState {
  return { limiters: new RunLimiters(), background: new BackgroundDiscovery() };
}

export function createPipelineServer(
  store: RunStore,
  discovery: DiscoveryConfig = defaultDiscoveryConfig,
  tailoring: TailoringConfig = { ...defaultTailoringConfig, profilePath: discovery.profilePath },
  // main.ts passes counters kept in the state database; this default keeps them in memory.
  pacing: PacingOptions = { configPath: dataPaths({}).pipelinePath, limits: new SiteLimits(":memory:", discovery.now), now: discovery.now },
  lisa: Lisa | null = null,
  answers: AnswersConfig = { ...defaultAnswersConfig, profilePath: discovery.profilePath },
  staging: StagingConfig = defaultStagingConfig,
  applying: ApplyingConfig = defaultApplyingConfig,
  // main.ts passes the vault, the browser proxy and the mailbox; without them every account tool is refused.
  accounts: AccountsSetup = { vault: new Vault("runs/vault.age", null, discovery.now), browser: null, mail: null, mailFrom: {} },
  // Where the agent harness writes its logs and step screenshots; retention deletes them after 15 days.
  logsDir: string = defaultLogsDir,
  // Where a block outside the run window is announced (#24): the Hermes chat, with links.
  chat: { notifier: ChatNotifier; links: ChatLinks } = { notifier: new LogNotifier(), links: defaultChatLinks },
  // The process's own state: the per-host limiters and the background discovery read. Over
  // HTTP (#52) main.ts passes one set to the server of every MCP session.
  processState: ProcessState = newProcessState(),
): McpServer {
  const server = new McpServer({ name: "otium-pipeline", version: "0.1.0" }, { instructions: SERVER_INSTRUCTIONS });
  // Before any tool is registered: outside the run window every tool but a few is refused.
  gateByRunWindow(server, store, pacing);
  // Outermost: every call, refused ones too, notes which agent harness is at work (any MCP client).
  noteCallingAgent(server, (name) => store.noteAgent(name));
  registerRunbookTool(server);
  const { limiters, background } = processState;
  const retention: RetentionConfig = {
    proofDir: applying.proofDir,
    stagingDir: staging.stagingDir,
    logsDir,
    applicationsDir: join(tailoring.dataDir, "applications"),
  };

  server.registerTool(
    "start_run",
    {
      title: "Start run",
      description:
        "Start a new overnight run in phase warm-up, and send LISA its warm-up request (see get_lisa). With dry_run true the run does everything except the final Submit click. With apply_only true (The user asked to apply now) the run is live and starts in phase applying: no discovery, selection, tailoring or gate, and no further rounds; next_application hands out only the jobs the user approved or handed back since their run, and once job is null with no wait, complete_phase applying and report. apply_only cannot be a dry run. Fails while another run is running or stopped; resume that one instead.",
      inputSchema: { dry_run: z.boolean().default(false), apply_only: z.boolean().default(false) },
      outputSchema: runOutput,
    },
    ({ dry_run, apply_only }) =>
      guarded(() => {
        const run = store.startRun(dry_run, apply_only);
        // Overnight housekeeping; a failed sweep must never keep a run from starting.
        try {
          runRetention(store, retention, discovery.now());
        } catch (error) {
          console.error(`retention cleanup failed: ${error instanceof Error ? error.name : typeof error}`);
        }
        // The login preflight's result: a board signed out when last checked stays closed tonight.
        if (pacing.boardSessions !== undefined) {
          try {
            const stopped = stopSignedOutBoards({ sessionsPath: pacing.boardSessions, limits: pacing.limits, config: loadPipelineConfig(pacing.configPath), now: discovery.now() });
            if (stopped.length > 0) console.error(`login preflight: stopped for the night: ${stopped.join(", ")}`);
          } catch (error) {
            console.error(`login preflight failed: ${error instanceof Error ? error.name : typeof error}`);
          }
        }
        void lisa?.controller.warmUp();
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
        const run = store.stopRun(reason ?? null);
        background.halt();
        return runResult(run);
      }),
  );

  server.registerTool(
    "resume_run",
    {
      title: "Resume run",
      description:
        "Continue the open run from its saved phase, after a stop or a restart (for example the next start after the run window or the user stopped it), and send LISA a warm-up request. Resuming a running run changes nothing.",
      outputSchema: runOutput,
    },
    () =>
      guarded(() => {
        const wasRunning = store.latestRun()?.status === "running";
        const run = store.resumeRun();
        if (!wasRunning) void lisa?.controller.warmUp();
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
        return runResult(store.completePhase(phase));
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
        const run = run_id === undefined ? store.latestRun() : store.run(run_id);
        if (!run) {
          if (run_id !== undefined) throw new StateError(`No run ${run_id}.`);
          return result({ runId: null, text: "No run yet." });
        }
        return result({ runId: run.id, text: renderSummary(buildSummary(store, run, discovery.now(), lisa?.controller.snapshot() ?? null)) });
      }),
  );

  server.registerTool(
    "run_discovery",
    {
      title: "Run discovery",
      description:
        "In phase discovery: fetch job boards and Bundesagentur searches (the given ones, or by default the sources and bundesagentur searches in search.yml plus the registry boards with source manual or discovered that are not pruned), store each posting and add it to the run as a discovered job. The same posting on several sources becomes one job. A job the tracker already has (same or near-duplicate role at the same company) is skipped. A job that fails a hard filter (search titles and exclusions, freshness, location, on-site rules, start date, study end, German above the allowed level) is filtered with the reason. The rest get a weighted score with a breakdown, shown by get_status. Calling it again adds postings the run does not have yet, evaluates changed postings again and skips jobs whose posting is gone from its board. Every request goes through a per-host limiter (rate_limit in search.yml): 403 and 429 are retried with backoff, and a bot wall stops that host for the rest of the run. Each read of a registry board counts as its validation, and a posting whose apply URL names another board the registry can read adds that board to the registry as discovered (listed per board under discovered), so the next default call reads it. A board that cannot be read, or only partly, is reported with its error and does not fail the call; the Bundesagentur API is unofficial and is read at low volume (v6 search, v4 when v6 fails). Without sources, the collected set the scheduled collection made (downloaded before the run) is used when it is at most 12 hours old: each source it read completely is stored from it (origin collected), and only the others (not in the set, failed, partly read or skipped, as Workday is by the scheduled collection) are read now (origin local). collection says whether the set was fresh, missing, invalid or stale; when it is not fresh every source is read now. Given sources are always read now. Each board is stored as soon as its read finishes; with early_select_score in search.yml a job scoring at least that is selected at once (up to batch_size). The read stops after discovery_budget_minutes (search.yml, default 75), outcome out-of-time, and as soon as early selection has selected batch_size jobs with sources left, outcome batch-full; either way unread lists the sources not read, and the next round or run reads them first. For the pipelined run use start_discovery, which reads in the background.",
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
        store.runningRunIn("discovery");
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
        "In phase selection: keep the top limit discovered jobs (default: batch_size in search.yml) and skip the rest with their rank. Ranked by score, then newest posting. Jobs already selected count toward the limit wherever they are now (selected early during discovery, drafting, applied to), so it fills only the slots left and calling it again changes nothing. A top job whose application page is not known yet (one found on a job board: Bundesagentur, XING, StepStone, Indeed, LinkedIn) is not selected at once: it is listed under routing, and next_route hands it to the browser agent to follow to its application form first. While any route is open the jobs below the top stay discovered, as spares for a job without a way to apply.",
      inputSchema: { limit: z.number().int().min(1).optional() },
      outputSchema: selectionOutput,
    },
    ({ limit }) => guarded(() => result({ ...selectJobs(store, limit ?? configuredBatchSize(discovery), routesBoardJobs(discovery) ? routeNeeded(applyingDeps) : undefined) })),
  );

  server.registerTool(
    "import_registry",
    {
      title: "Import registry",
      description:
        "Read the company registry's lists into it: the vendored seed lists (work-in-germany's config.yml and ats-scrapers' CSVs under registry/seeds) and companies.yml, the companies the user adds by hand (source manual). Each board records every list that names it; a board a list no longer names loses that source, and one left with no source is removed. Entries naming no board an adapter can read are counted as rejected. Works with or without a run.",
      outputSchema: importOutput,
    },
    () => guarded(() => result({ lists: importRegistry(store, discovery), counts: store.registryCounts() })),
  );

  server.registerTool(
    "validate_registry",
    {
      title: "Validate registry",
      description:
        "Read registry boards to see whether they still answer: the given boards, or up to limit (default validate_limit in search.yml) of those due, never read first, then the longest unread. A board that answers is live; one not found (404) is dead, and pruned once it was not found on prune_after (search.yml, default 3) separate days in a row. A pruned board is kept but no longer read by discovery or validated unless include_pruned is set; a later read that answers makes it live again. A failed read other than a 404 (bot wall, timeout) leaves the status as it was. Discovery's own board reads count as validation too. SmartRecruiters and Workday boards are read one listing page deep. Works with or without a run; while a run is running it shares that run's limiter.",
      inputSchema: {
        limit: z.number().int().min(1).optional(),
        system: z.enum(BOARD_SYSTEMS).optional(),
        source: z.enum(REGISTRY_SOURCES).optional().describe("Only boards a list of this source names."),
        include_pruned: z.boolean().default(false),
        boards: z
          .array(z.object({ system: z.enum(BOARD_SYSTEMS), board: z.string().min(1) }))
          .min(1)
          .optional()
          .describe("Validate exactly these registry boards (pruned ones included)."),
      },
      outputSchema: validationOutput,
    },
    async ({ limit, system, source, include_pruned, boards }) =>
      guardedAsync(async () => {
        const filter = { ...(system === undefined ? {} : { system }), ...(source === undefined ? {} : { source }) };
        const report = await validateRegistry(store, discovery, limiters, {
          ...(limit === undefined ? {} : { limit }),
          ...(boards === undefined ? {} : { boards }),
          filter,
          includePruned: include_pruned,
        });
        return result({ ...report, counts: store.registryCounts() });
      }),
  );

  server.registerTool(
    "get_registry",
    {
      title: "Get registry",
      description:
        "Read the company registry: counts per status and per source, and the entries matching the filters (up to limit, default 100), each with its board, company, the lists that name it, status (unchecked, live, dead, pruned), misses and last read. run_discovery reads, besides search.yml's sources, the registry boards with source manual or discovered that are not pruned.",
      inputSchema: {
        system: z.enum(BOARD_SYSTEMS).optional(),
        source: z.enum(REGISTRY_SOURCES).optional(),
        status: z.enum(BOARD_STATUSES).optional(),
        limit: z.number().int().min(1).default(100),
      },
      outputSchema: registryOutput,
      annotations: { readOnlyHint: true },
    },
    ({ system, source, status, limit }) =>
      guarded(() => {
        const filter = {
          ...(system === undefined ? {} : { system }),
          ...(source === undefined ? {} : { source }),
          ...(status === undefined ? {} : { status }),
        };
        return result({ counts: store.registryCounts(filter), entries: store.registryEntries(filter, limit) });
      }),
  );

  const agent = z.string().min(1).describe("The calling agent's own name; a job is worked on only by the agent it was handed to.");
  const jobId = z.string().min(1);
  const today = (): string => discovery.now().toISOString().slice(0, 10);

  server.registerTool(
    "next_job",
    {
      title: "Next job to draft",
      description:
        "In phase tailoring, or earlier from phase discovery on (the pipelined run: jobs selected early during discovery are drafted while discovery goes on): hand this agent a selected job to tailor. Each selected job is handed to exactly one agent, best score first, and moves to drafting; an agent that already holds a drafting job gets that one back (resumed true), for example after a restart. job is null when no selected job is left; while the run is still in phase discovery or selection, wait (reason upstream) says to ask again later instead, since more jobs may be selected. The job comes with its posting text and its application folder in the user data directory (applications/{Company}_{Role}, created empty), plus the intake answers that do not depend on the posting: send_date is the run's night and start_date follows the profile's earliest-start rule from it. While LISA is down, or while as many jobs are drafting as LISA's parallelism limit allows (get_lisa), no new job is handed out: job is null and wait gives the reason and when to ask again; keep the agent and ask again then. Then: record_job_posting, run_cv fit, record_fit, build_application (select, check-truth, build and ats-check in one call), propose_provisional where the library lacks a sentence, and finish_draft.",
      inputSchema: { agent },
      outputSchema: nextJobOutput,
    },
    ({ agent }) =>
      guardedAsync(async () => {
        store.runningRunIn("tailoring");
        // An empty answer is held server-side (holdWhileUpstream) rather than sent back for the agent to wait and ask again.
        const answer = await holdWhileUpstream(() => {
          const wait = lisa ? nextJobWait(store, lisa.controller, agent) : null;
          if (wait) return { job: null, resumed: false, wait };
          const next = nextJob(store, tailoring, agent);
          return { ...next, wait: next.job === null ? tailoringUpstreamWait(store) : null };
        });
        return result({ ...answer });
      }),
  );

  server.registerTool(
    "record_job_posting",
    {
      title: "Record job posting",
      description:
        "Write the job's job_posting.md (the rules are the apply skill's job-posting reference): the front matter read from the posting, then the posting text verbatim. company, role and url default to the posting's. The intake answers are set by the pipeline, not asked: cv_lang = posting_language, cover_letter = true unless the application form takes no cover letter, send_date = the run's night, start_date from the profile's rule, contact = the contact person named in the posting or null for a generic greeting. Writing it again replaces the file. Returns the front matter as written.",
      inputSchema: {
        agent,
        job_id: jobId,
        cover_letter: z.boolean().default(true).describe("false only when the application form accepts no cover letter."),
        front_matter: z.object({
          company: z.string().min(1).optional(),
          role: z.string().min(1).optional(),
          url: z.string().min(1).optional(),
          company_website: z.string().min(1).optional(),
          job_id: z.string().min(1).optional().describe("Kennziffer / job id from the posting."),
          city: z.string().describe("Where the work happens; empty when fully remote."),
          work_mode: z.enum(JD_ENUMS.workMode),
          role_type: z.enum(JD_ENUMS.roleType),
          internship_kind: z
            .enum(JD_ENUMS.internshipKind)
            .optional()
            .describe("Internships only: mandatory when the posting takes only a Pflichtpraktikum, voluntary, either, or unknown."),
          hours_per_week: z.number().nullable(),
          start: z.string().nullable().describe('"YYYY-MM-DD", "asap" or null.'),
          duration_months: z.number().nullable(),
          german_required: z.enum(JD_ENUMS.german),
          english_required: z.enum(JD_ENUMS.english),
          posting_language: z.enum(JD_ENUMS.language),
          address: z.string().min(1).optional().describe("Company address, only as the posting gives it."),
          must_haves: z.array(z.string().min(1)).describe("One requirement per item, in the posting's own words."),
          nice_to_haves: z.array(z.string().min(1)),
          responsibilities: z.array(z.string().min(1)),
          screener: z.object({ who: z.string().min(1), worries: z.array(z.string().min(1)) }),
          contact: z
            .object({ name: z.string().min(1), last_name: z.string().min(1).nullable(), gender: z.enum(["f", "m"]).nullable() })
            .nullable()
            .describe("The contact person the posting names; null when it names none."),
        }),
      },
      outputSchema: postingOutput,
    },
    ({ agent, job_id, cover_letter, front_matter }) =>
      guarded(() => result({ ...recordJobPosting(store, tailoring, { agent, jobId: job_id, posting: front_matter, coverLetter: cover_letter }) })),
  );

  server.registerTool(
    "run_cv",
    {
      title: "Run a cv command",
      description:
        "Run one CV command (fit, select, check-truth, build or ats-check) on the job's application folder, as its own process (check-truth with --json). Returns the exit code, what it printed, every file in the application folder with whether this run wrote it, and for check-truth its report (errors, notes and the provisional items it used, with their critical flag). A non-zero exit is a result, not a tool error: fix the cause (front matter, fit rows, library proposals) and run it again. Needs record_job_posting first.",
      inputSchema: { agent, job_id: jobId, command: z.enum(CV_COMMANDS) },
      outputSchema: cvOutput,
    },
    async ({ agent, job_id, command }) =>
      guardedAsync(async () => result({ ...(await runCommand(store, tailoring, { agent, jobId: job_id, command })) })),
  );

  server.registerTool(
    "build_application",
    {
      title: "Build the application",
      description:
        "After record_fit: run select, check-truth, build and ats-check on the job's application folder in that order, each as its own process, stopping at the first that fails. One call instead of four run_cv calls. Returns ok, the failed command (null when all passed), each command's exit code with its output only when it failed, check-truth's report (errors, notes, provisional items) and the files the chain wrote. A failure is a result, not a tool error: fix the cause (propose_provisional for a missing sentence, record_fit, record_job_posting) and call it again. Needs record_job_posting first.",
      inputSchema: { agent, job_id: jobId },
      outputSchema: {
        ok: z.boolean(),
        failed: z.enum(CV_COMMANDS).nullable(),
        steps: z.array(z.object({ command: z.enum(CV_COMMANDS), exitCode: z.number().int(), ok: z.boolean(), output: z.string() })),
        truth: cvResultShape.truth,
        written: z.array(z.string()),
      },
    },
    async ({ agent, job_id }) => guardedAsync(async () => result({ ...(await buildApplication(store, tailoring, { agent, jobId: job_id })) })),
  );

  server.registerTool(
    "record_fit",
    {
      title: "Record fit rows",
      description:
        "Complete fit.md after run_cv fit passed (the rules are the apply skill's fit verdict): decide every must-have row fit marked \"needs judgement\" (and any \"partially\" row you can settle) as have, partially or missing, citing the story card field as evidence, and give the verdict (apply, fix-first or skip) with a one-line reason. The pipeline writes the agent sections of fit.md, which fit keeps when run again, and records every must-have's final status; must-haves left missing are listed under missing.",
      inputSchema: {
        agent,
        job_id: jobId,
        judgements: z
          .array(
            z.object({
              must: z.string().min(1).describe("The must-have exactly as fit.md lists it."),
              status: z.enum(FIT_STATUSES),
              evidence: z.string().min(1).optional().describe("For example stories/techstaunch.yml#what_i_did."),
              note: z.string().min(1).optional(),
            }),
          )
          .default([]),
        verdict: z.enum(VERDICTS),
        reason: z.string().min(1),
        fix_first: z.string().min(1).optional().describe("With verdict fix-first: exactly what to fix."),
      },
      outputSchema: fitOutput,
    },
    ({ agent, job_id, judgements, verdict, reason, fix_first }) =>
      guarded(() =>
        result({ ...recordFitRows(store, tailoring, { agent, jobId: job_id, judgements, verdict, reason, fixFirst: fix_first ?? null }) }),
      ),
  );

  server.registerTool(
    "propose_provisional",
    {
      title: "Propose a provisional item",
      description:
        "Add a new library sentence for this one application to library/provisional.yml (for_app = the job's folder), when the approved library has nothing that says what the posting asks and a story card or the profile backs every fact, number and skill in it (list each in sources). The pipeline classes it: a number or skill no approved item has, a company claim (letter-company or letter-custom lines, or the company's name), a letter opening, German text, or critical true from the agent make it critical, so the job is held for the user rather than sent overnight. Run select again afterwards so it can be used, then check-truth.",
      inputSchema: {
        agent,
        job_id: jobId,
        item: z.object({
          id: z.string().regex(/^[a-z0-9][a-z0-9-]*$/, "lower-case letters, digits and hyphens"),
          kind: z.enum(ITEM_KINDS),
          story: z.string().min(1).optional().describe("Bullets: the story card the item belongs to, by name (techstaunch, as in library/bullets/techstaunch.yml); a source path such as stories/techstaunch.yml#what_i_did is taken as that name."),
          angles: z.array(z.string().min(1)).optional(),
          en: z.string().min(1).optional(),
          de: z.string().min(1).optional(),
          sources: z.array(z.string().min(1)).min(1).describe('Where each fact comes from, for example "stories/techstaunch.yml#what_i_did".'),
          place: z.enum(["opening", "after_story"]).optional(),
          after: z.string().min(1).optional(),
          basis: z.enum(["website", "jd"]).optional(),
        }),
        critical: z.boolean().default(false).describe("true holds the item for the user whatever the pipeline's classes say."),
      },
      outputSchema: proposalOutput,
    },
    ({ agent, job_id, item, critical }) =>
      guarded(() => result({ ...proposeItem(store, tailoring, { agent, jobId: job_id, item, critical, today: today() }) })),
  );

  server.registerTool(
    "finish_draft",
    {
      title: "Finish draft",
      description:
        "Close the agent's draft of a job. drafted needs the job posting and fit rows recorded and the latest run of every cv command passed, in order: check-truth and build after the last select, ats-check after the last build. failed needs the reason (for example a check that cannot pass without the user). The job then moves from drafting to drafted or failed.",
      inputSchema: {
        agent,
        job_id: jobId,
        outcome: z.enum(["drafted", "failed"]),
        reason: z.string().min(1).optional(),
      },
      outputSchema: { job: z.object({ id: z.string(), state: z.enum(JOB_STATES), reason: z.string().nullable() }) },
    },
    ({ agent, job_id, outcome, reason }) =>
      guarded(() => {
        const job = finishDraft(store, { agent, jobId: job_id, outcome, reason: reason ?? null });
        return result({ job: { id: job.id, state: job.state, reason: job.reason } });
      }),
  );

  server.registerTool(
    "get_draft",
    {
      title: "Get draft",
      description:
        "Read what tailoring recorded for a job of the latest run: the agent it was handed to, its folder, the front matter and intake answers, the fit rows and verdict, the latest run of each cv command and the provisional items proposed with their class. draft is null when the job was never handed out.",
      inputSchema: { job_id: jobId },
      outputSchema: { draft: draftShape.nullable() },
      annotations: { readOnlyHint: true },
    },
    ({ job_id }) => guarded(() => result({ draft: store.draft(job_id) ?? null })),
  );

  server.registerTool(
    "gate_jobs",
    {
      title: "Gate drafted jobs",
      description:
        "In phase tailoring or applying, or earlier from phase discovery on (the pipelined run): apply the overnight submit rule to every drafted job of the run. A job passes when its fit verdict is apply with no must-have missing, its latest check-truth and ats-check passed, no critical new text was proposed for it or used in it, and it has a page the autopilot may apply on (a LinkedIn-only posting is queued for the user to apply to by hand); it is released, and the applying phase may submit it unattended. Every other job is queued for the user with the reasons, and written to the tracker through the tracker module (src/tracker/tracker.ts) as Queued with channel autopilot and the reasons as its note; a dry run leaves the tracker alone (tracker dry-run). When the tracker script fails the job stays drafted with the error, and the next call tries it again. Call it whenever drafts have finished; each call gates only the jobs drafted since the last one.",
      outputSchema: {
        jobs: z.array(
          z.object({
            id: z.string(),
            state: z.enum(["released", "queued", "drafted"]),
            reasons: z.array(z.string()),
            tracker: z.enum(["written", "dry-run"]).nullable(),
            error: z.string().nullable(),
          }),
        ),
      },
    },
    () =>
      guarded(() => {
        const jobs = gateJobs(store, tailoring.dataDir);
        // A live run's queued jobs wait for the user's approval: tell them now (#102), not only in the morning.
        const run = store.latestRun();
        if (run && !run.dryRun) {
          const byId = new Map(store.jobs(run.id).map((j) => [j.id, j]));
          const queued = jobs
            .filter((o) => o.state === "queued")
            .map((o) => ({ jobId: o.id, company: byId.get(o.id)?.company ?? null, title: byId.get(o.id)?.title ?? null, reason: o.reasons.join("; ") }));
          announceQueued(chat.notifier, chat.links, pacing.configPath, discovery.now, queued);
        }
        return result({ jobs });
      }),
  );

  server.registerTool(
    "stage_documents",
    {
      title: "Stage documents",
      description:
        "For a released job (or one being applied to): copy its uploads into the job's own staging folder, the only files the browser gets. documents.yml decides which go with the job by its role type and CV language: the CV and cover letter the build wrote into its application folder, and curated copies from the documents folder (for example the transcript, the enrollment certificate for Werkstudent and internship roles, the dean's list certificate and the TechStaunch experience letter). Also writes one merged Anlagen PDF of every staged document in documents.yml's order, for a portal with a single upload slot, and returns the approved letter text for a portal with a text field (null when the job takes no letter). A path outside those two folders, through .. or a link, is refused and nothing is staged. Staging again replaces the job's folder.",
      inputSchema: { job_id: z.string().min(1) },
      outputSchema: stagingOutput,
    },
    ({ job_id }) =>
      guardedAsync(async () => result({ ...(await stageDocuments(store, { ...staging, dataDir: tailoring.dataDir }, job_id)) })),
  );

  registerAnswerTools(server, store, answers);
  const applyingDeps = {
    applying,
    staging: { ...staging, dataDir: tailoring.dataDir },
    answers,
    tracker: tailoring,
    now: discovery.now,
    needsYou: chatOutsideWindow(chat.notifier, chat.links, pacing.configPath, discovery.now),
    browser: accounts.browser,
    // Whether the agent already has an account on a portal; null when it can make none.
    hasAccount: async (host: string): Promise<boolean | null> => {
      try {
        return (await accounts.vault.entry(host)) !== undefined;
      } catch (error) {
        if (error instanceof AccountsError) return null;
        throw error;
      }
    },
    sites: { limits: pacing.limits, configPath: pacing.configPath, origins: applying.origins },
    // Queued jobs the user approved in the morning review go out in the next live run (#25).
    releaseApproved: () => store.releaseApproved(),
    // A portal that lands on its candidate profile after Submit: the employer's
    // confirmation mail is the proof (accountsDeps is set below, before any call).
    confirmationMail: async (jobId: string, since: Date) => {
      const run = store.latestRun();
      const job = run ? store.jobs(run.id).find((j) => j.id === jobId) : undefined;
      const app = store.application(jobId);
      if (!run || !job || !app) return null;
      const mail = await findConfirmation(
        store,
        accountsDeps,
        { runId: run.id, jobId, system: app.system, company: job.company ?? "", role: job.title ?? "", applyUrl: app.applyUrl },
        since,
      );
      return mail && { id: mail.id, from: mail.from, receivedAt: mail.receivedAt, subject: mail.subject };
    },
    // An application that finished: its step screenshots and staged uploads go at once.
    onSubmitted: (runId: string, jobId: string) => {
      try {
        finishApplication(store, retention, runId, jobId);
      } catch (error) {
        console.error(`retention cleanup failed: ${error instanceof Error ? error.name : typeof error}`);
      }
    },
  };
  registerApplyingTools(server, store, applyingDeps);

  server.registerTool(
    "add_cover_letter",
    {
      title: "Add a cover letter",
      description:
        "In phase applying, for the job you are applying to: the form wants a cover letter (an upload slot it will not go past, or a letter text field) but the job has none, because tailoring recorded that it takes no cover letter. Builds one from the user's library with the same cv commands as tailoring (select, check-truth, build, ats-check), then stages the documents again: upload the staging's cover letter, or type its letter text. ok false means a check failed or the letter needs text the user has not approved: flag the job with kind unknown-page and the reasons. Refused when the job already has a cover letter.",
      inputSchema: { agent: z.string().min(1), job_id: z.string().min(1) },
    },
    ({ agent, job_id }) =>
      guardedAsync(async () => {
        held(store, agent, job_id);
        const draft = store.draft(job_id);
        if (!draft) throw new StateError(`Job ${job_id} has no draft.`);
        const added = await addCoverLetter(store, tailoring, { jobId: job_id, draft }, gateReasons);
        if (!added.ok) return result({ ...added, staging: null });
        return result({ ...added, staging: await stageDocuments(store, applyingDeps.staging, job_id) });
      }),
  );
  registerRouteTools(server, store, applyingDeps, () => ({ limit: configuredBatchSize(discovery), routing: routesBoardJobs(discovery) }));
  registerRetentionTools(server, store, retention, discovery.now);
  const accountsDeps = {
    ...accounts,
    config: () => loadPipelineConfig(pacing.configPath),
    applying: applyingDeps,
    now: discovery.now,
  };
  registerAccountTools(server, store, accountsDeps);
  registerReplyTools(server, store, accountsDeps);
  registerSiteTools(server, store, pacing);
  registerBoardTools(server, store, { discovery, pacing, origins: applying.origins });
  registerFlowTools(server, store, { discovery, limiters, background, pacing });
  server.registerTool(
    "get_lisa",
    {
      title: "LISA status",
      description:
        "Read the LISA controller: whether LISA is up or down, the proxy URL the agent harness uses as its model provider, the parallelism limit (8 at the start of each run, halved when the median latency of recent calls passes 30 s or a call gets 429 or 5xx, one more after each 5 healthy calls) with the jobs drafting now, the warm-up request's result, and while LISA is down the outage: how long, how many checks, the next check (30 s, then doubling up to 10 min) and the last error, and the model chains (models.text and models.vision: the chain, the active model calls go to now, and the models LISA said do not exist; a call skips those, and the warm-up at each run start tries the first again). An outage pauses the run however long it lasts, never stops it: the checks go on and the run goes on when LISA answers. configured is false when the server has no LISA endpoint (AUTOPILOT_LISA_API).",
      outputSchema: {
        configured: z.boolean(),
        state: z.enum(["off", "unknown", "up", "down"]),
        proxyUrl: z.string().nullable(),
        parallelism: z.object({ limit: z.number().int(), max: z.number().int(), drafting: z.number().int() }),
        medianLatencySeconds: z.number().nullable(),
        samples: z.number().int(),
        warmUp: z
          .object({ state: z.enum(["pending", "ok", "failed"]), latencySeconds: z.number().nullable(), error: z.string().nullable() })
          .nullable(),
        outage: z
          .object({
            forSeconds: z.number(),
            checks: z.number().int(),
            nextCheckInSeconds: z.number().nullable(),
            lastError: z.string(),
          })
          .nullable(),
        calls: z.object({
          total: z.number().int(),
          ok: z.number().int(),
          busy: z.number().int(),
          rejected: z.number().int(),
          failed: z.number().int(),
          fallbacks: z.number().int(),
        }),
        models: z
          .object({
            text: z.object({ chain: z.array(z.string()), active: z.string().nullable(), missing: z.array(z.string()) }),
            vision: z.object({ chain: z.array(z.string()), active: z.string().nullable(), missing: z.array(z.string()) }),
          })
          .nullable(),
      },
      annotations: { readOnlyHint: true },
    },
    () =>
      guarded(() => {
        const run = store.latestRun();
        const drafting = run ? store.jobs(run.id).filter((j) => j.state === "drafting").length : 0;
        if (!lisa) {
          return result({
            configured: false,
            state: "off",
            proxyUrl: null,
            parallelism: { limit: 0, max: 0, drafting },
            medianLatencySeconds: null,
            samples: 0,
            warmUp: null,
            outage: null,
            calls: { total: 0, ok: 0, busy: 0, rejected: 0, failed: 0, fallbacks: 0 },
            models: null,
          });
        }
        const snapshot = lisa.controller.snapshot();
        return result({
          configured: true,
          ...snapshot,
          proxyUrl: lisa.proxy.url,
          parallelism: { ...snapshot.parallelism, drafting },
        });
      }),
  );

  return server;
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
  const jobs = run ? store.jobs(run.id) : [];
  const jobCounts = Object.fromEntries(JOB_STATES.map((s) => [s, 0])) as Record<JobState, number>;
  for (const job of jobs) jobCounts[job.state] += 1;
  const listed = jobs.filter((j) => (states ? states.includes(j.state) : !UNLISTED_STATES.includes(j.state)));
  const shown = detail
    ? listed
    : listed.map((j) => ({ id: j.id, state: j.state, title: j.title, company: j.company, score: j.score, reason: j.reason }));
  return result({ run, jobCounts, jobs: shown });
}

function result(structuredContent: Record<string, unknown>): CallToolResult {
  return {
    content: [{ type: "text", text: JSON.stringify(structuredContent) }],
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
    error instanceof TrackerError ||
    error instanceof RegistryError ||
    error instanceof FitError ||
    error instanceof ProvisionalError ||
    error instanceof DocumentsError
  ) {
    return { content: [{ type: "text", text: error.message }], isError: true };
  }
  throw error;
}
