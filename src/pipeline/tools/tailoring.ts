// The tailoring tools: hand out a job, record what the agent writes for it, and gate the drafts.

import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";

import { gateJobs } from "../../gate/gate.ts";
import { announceQueued } from "../../review/notify.ts";
import { JD_ENUMS } from "../../tailoring/application.ts";
import { CV_COMMANDS } from "../../tailoring/cv.ts";
import { FIT_STATUSES, VERDICTS } from "../../tailoring/fit.ts";
import { ITEM_KINDS } from "../../tailoring/provisional.ts";
import { finishDraft, nextJob, proposeItem, recordFitRows, recordJobPosting, runCommand, buildApplication } from "../../tailoring/tailor.ts";
import { nextJobWait, WAIT_REASONS } from "../../model-proxy/run.ts";
import { JOB_STATES } from "../states.ts";
import { holdWhileUpstream, tailoringUpstreamWait } from "../upstream.ts";
import { guarded, guardedAsync, result } from "./shared.ts";
import type { ToolDeps } from "./deps.ts";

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

/** Registers the tools that hand out a job to draft, record its draft and gate it. */
export function registerTailoringTools(server: McpServer, deps: ToolDeps): void {
  const { store, discovery, tailoring, pacing, modelProxy, chat } = deps;
  const agent = z.string().min(1).describe("The calling agent's own name; a job is worked on only by the agent it was handed to.");
  const jobId = z.string().min(1);
  const today = (): string => discovery.now().toISOString().slice(0, 10);

  server.registerTool(
    "next_job",
    {
      title: "Next job to draft",
      description:
        "In phase tailoring, or earlier from phase discovery on (the pipelined run: jobs selected early during discovery are drafted while discovery goes on): hand this agent a selected job to tailor. Each selected job is handed to exactly one agent, best score first, and moves to drafting; an agent that already holds a drafting job gets that one back (resumed true), for example after a restart. job is null when no selected job is left; while the run is still in phase discovery or selection, wait (reason upstream) says to ask again later instead, since more jobs may be selected. The job comes with its posting text and its application folder in the user data directory (applications/{Company}_{Role}, created empty), plus the intake answers that do not depend on the posting: send_date is the run's night and start_date follows the profile's earliest-start rule from it. While the model endpoint is down, or while as many jobs are drafting as the endpoint's parallelism limit allows (get_model_status), no new job is handed out: job is null and wait gives the reason and when to ask again; keep the agent and ask again then. Then: record_job_posting, run_cv fit, record_fit, build_application (select, check-truth, build and ats-check in one call), propose_provisional where the library lacks a sentence, and finish_draft.",
      inputSchema: { agent },
      outputSchema: nextJobOutput,
    },
    ({ agent }) =>
      guardedAsync(async () => {
        store.lookup.runningIn("tailoring");
        // An empty answer is held server-side (holdWhileUpstream) rather than sent back for the agent to wait and ask again.
        const answer = await holdWhileUpstream(() => {
          const wait = modelProxy ? nextJobWait(store, modelProxy.controller, agent) : null;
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
    ({ job_id }) => guarded(() => result({ draft: store.drafts.draft(job_id) ?? null })),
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
        // A live run's queued jobs wait for the user's approval: tell them now, not only in the morning.
        const run = store.latestRun();
        if (run && !run.dryRun) {
          const byId = new Map(store.jobs.inRun(run.id).map((j) => [j.id, j]));
          const queued = jobs
            .filter((o) => o.state === "queued")
            .map((o) => ({ jobId: o.id, company: byId.get(o.id)?.company ?? null, title: byId.get(o.id)?.title ?? null, reason: o.reasons.join("; ") }));
          announceQueued(chat.notifier, chat.links, pacing.configPath, discovery.now, queued);
        }
        return result({ jobs });
      }),
  );
}