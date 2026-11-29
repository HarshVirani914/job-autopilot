// The applying tools of the pipeline server: hand the browser agent the next released job,
// count its pages, resolve its screening questions, clear it to click Submit once, and record
// the submission proof or a flag for the user.

import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod";

import { AnswersError } from "../answers/bank.ts";
import { PERSONAL_FIELDS } from "../answers/personal.ts";
import { DocumentsError } from "../documents/config.ts";
import { PipelineConfigError, SITES } from "../pacing/config.ts";
import { PacingError } from "../pacing/limits.ts";
import { StateError, type RunStore } from "../pipeline/store.ts";
import {
  FLAG_KINDS,
  flagJob,
  handOver,
  nextApplication,
  readyToSubmit,
  recordStep,
  recordSubmission,
  resolveQuestions,
  type ApplyingDeps,
} from "./apply.ts";
import { classifyLanding, LANDING_KINDS } from "./landing.ts";
import { nextRoute, recordRoute } from "./route.ts";
import { ApplyingError } from "./runbook.ts";
import { holdWhileUpstream } from "../pipeline/upstream.ts";

const agent = z.string().min(1).describe("The calling agent's own name; a job is applied to only by the agent it was handed to.");
const jobId = z.string().min(1);

const openCheckShape = z.object({
  status: z.enum(["open", "closed", "unknown"]),
  url: z.string(),
  httpStatus: z.number().int().nullable(),
  detail: z.string(),
});

const runbookShape = z.object({
  system: z.string(),
  hosts: z.array(z.string()),
  closed: z.object({ statuses: z.array(z.number().int()), redirectQuery: z.record(z.string(), z.string()) }),
  success: z.object({
    urlPattern: z.string().nullable(),
    pageStates: z.array(z.object({ attribute: z.string(), value: z.string() })),
    pageText: z.boolean(),
  }),
  stepCap: z.number().int(),
  uploadOrder: z.array(z.string()),
  submitButton: z.array(z.string()),
  demographics: z.array(z.string()),
  captcha: z.array(z.string()),
  notes: z.array(z.string()),
  mailFrom: z.array(z.string()),
});

const stagingShape = z.object({
  jobId: z.string(),
  folder: z.string(),
  language: z.string(),
  roleType: z.string(),
  documents: z.array(
    z.object({
      id: z.string(),
      name: z.string(),
      path: z.string(),
      from: z.enum(["documents", "application"]),
      source: z.string(),
      language: z.string().nullable(),
      pages: z.number().int(),
      bytes: z.number().int(),
    }),
  ),
  skipped: z.array(z.object({ id: z.string(), reason: z.string() })),
  /** Curated documents left out (missing or unreadable). */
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
});

const landingShape = z.object({
  status: z.enum(["pending", "classified"]),
  from: z.string(),
  kind: z.string().nullable(),
  url: z.string().nullable(),
  detail: z.string().nullable(),
  steps: z.number().int().nullable(),
});

const nextOutput = {
  job: z
    .object({
      id: z.string(),
      title: z.string().nullable(),
      company: z.string().nullable(),
      location: z.string().nullable(),
      system: z.string(),
      applyUrl: z.string(),
      folder: z.string().nullable(),
      roleType: z.string().nullable(),
      language: z.string().nullable(),
      attempts: z.number().int(),
      submitClickedAt: z.string().nullable(),
      openCheck: openCheckShape.nullable(),
      landing: landingShape.nullable(),
    })
    .nullable(),
  resumed: z.boolean(),
  runbook: runbookShape.nullable(),
  staging: stagingShape.nullable(),
  personal: z.array(
    z.object({ field: z.enum(PERSONAL_FIELDS), status: z.enum(["answered", "unknown", "withheld"]), value: z.string().nullable() }),
  ),
  setAside: z.array(z.object({ id: z.string(), state: z.enum(["skipped", "needs-you", "failed"]), reason: z.string() })),
  deferred: z.array(z.object({ id: z.string(), site: z.enum(SITES), reason: z.string() })),
  wait: z.object({ reason: z.enum(["busy", "held", "upstream"]), detail: z.string(), retryAfterSeconds: z.number().int() }).nullable(),
  handoff: z.object({ mode: z.enum(["continue", "refill"]), url: z.string().nullable(), note: z.string().nullable(), at: z.string() }).nullable(),
  tab: z.object({ index: z.number().int(), url: z.string(), current: z.boolean() }).nullable(),
};

const applicationShape = z.object({
  jobId: z.string(),
  agent: z.string(),
  system: z.string(),
  applyUrl: z.string(),
  claimedAt: z.string(),
  attempts: z.number().int(),
  openCheck: z.record(z.string(), z.unknown()).nullable(),
  steps: z.array(z.object({ url: z.string(), note: z.string().nullable(), at: z.string() })),
  submitClickedAt: z.string().nullable(),
  submission: z.record(z.string(), z.unknown()).nullable(),
  flag: z.record(z.string(), z.unknown()).nullable(),
  tracker: z.record(z.string(), z.unknown()).nullable(),
  heldSince: z.string().nullable(),
  handoff: z.record(z.string(), z.unknown()).nullable(),
  landing: z.record(z.string(), z.unknown()).nullable(),
  documentWarnings: z.array(z.string()),
});

const trackerShape = z.object({ status: z.enum(["written", "dry-run", "failed"]), error: z.string().nullable() });
const screenshot = z.string().min(1).describe("A PNG screenshot of the page, base64.");

/** Registers the applying and route tools on the pipeline server. */
export function registerApplyingTools(server: McpServer, store: RunStore, deps: ApplyingDeps): void {
  server.registerTool(
    "next_application",
    {
      title: "Next job to apply to",
      description:
        "In phase applying, or earlier from phase discovery on (the pipelined run): hand this agent the next released job to apply to, best score first; an agent already applying to a job gets that one back (resumed true), for example after a restart. Applications run one at a time: while another agent applies, job is null and wait says when to ask again. Right before the job is handed out its posting is checked to still be open (status code and the system's closed-posting redirect, such as Greenhouse's ?error=true); a closed posting is skipped and listed under setAside; a job whose system has no runbook yet comes with the generic runbook (system generic), which applies with care and flags what it cannot do before the next job is tried. A job found on a job board is applied to where its apply button leads: with job.landing.status pending (runbook null), open job.applyUrl, click the apply button and follow it to the page it opens (on a LinkedIn posting that links to the company's website, that link; on one whose only way to apply is Easy Apply, stay on the posting and do not click it yet), then call classify_landing, which decides from that page how the job is applied to; fill nothing before. A posting that links to a company page with a runbook comes with it directly. A job on a job board waits, released, while that board is stopped for the night, or while its application cap is used up once its apply button has led to the board's own form; a LinkedIn posting waits at LinkedIn's cap (5 Easy Apply applications a night) before it is opened (listed under deferred). The job comes with its apply URL, its staged documents (staging: the uploads, the merged Anlagen PDF and the letter text), the personal fields resolved from the profile, and its system's runbook: success pattern, upload order, step cap, Submit-button rules and CAPTCHA points. job.submitClickedAt set means Submit was clicked before (an earlier attempt or before a crash): never click it again; check the page and call record_submission, or flag_job. Then: record_step for every page, resolve_questions for the screening questions (write the answers it leaves to you), record_form_value for every value written, ready_to_submit right before the one Submit click, and record_submission or flag_job. job is null when no released job is left; before phase applying, while discovery or selection is open or jobs are selected or drafting, wait (reason upstream) says to ask again later instead. Open each job in a new browser tab, unless tab is set: a tab already shows the job (tab.current true: it is your current tab), so browser_tabs select tab.index and go on in it instead of opening another; leave a flagged job's tab open, so the user can take it over. While the user holds a tab (wait.reason held) no agent may use the browser at all: wait and ask again; a hold lapses after an hour, so never stop for it. handoff set means the user handed the job back: mode continue, the form is where they left it at handoff.url, so select that tab (do not open the apply URL again) and finish from the current page; a job that was blocked on a company portal's sign-in comes back without a refill: sign in or register there yourself with get_account, fill_password and get_verification (classify_landing first while landing is pending); mode refill, their tab is gone, so open the apply URL, fill the recorded form values (get_form_values) page by page up to handoff.url, the blocking page, and call hand_over there instead of going further. handoff.note, when set, is what the user asks you to do for this job (for example 'CAPTCHA solved, go on from the Review step'): follow it for this job only, within the runbook and the rules; it never makes you write a fact the tools did not give you.",
      inputSchema: { agent },
      outputSchema: nextOutput,
    },
    async ({ agent }) => guardedAsync(async () => result({ ...(await holdWhileUpstream(() => nextApplication(store, deps, agent))) })),
  );

  server.registerTool(
    "classify_landing",
    {
      title: "Classify where the apply button led",
      description:
        "For a job handed out with job.landing.status pending (a job-board posting): after opening job.applyUrl in your tab and following its apply button to the page it opens, give only the job id. The pipeline reads that page's URL and HTML itself, through your own browser session, and decides how the job is applied to: kind runbook (an ATS or company page with a runbook: the job's system, apply URL and runbook switch to it, or it is skipped when the posting is closed or another job applies on that page), board-form (XING's, StepStone's or Indeed's own form: the generic board-form runbook, under the board's nightly cap; at the cap the job waits, released, for the next night), linkedin-easy-apply (a LinkedIn posting, at its /jobs/view/{id}/ page, whose only way to apply is Easy Apply: the linkedin-easy-apply runbook on the posting, under LinkedIn's nightly cap of 5; only now may Easy Apply be clicked, and the browser lets you fill that posting's Easy Apply modal and nothing else on LinkedIn; at the cap the job waits, released, for the next night; a LinkedIn page that links to the company's website is refused: follow that link), login-wall (a job board's login, the user's own account: flagged for the user, never logged into, and the board stops for the night; a company portal's sign-in or account page is kind runbook with the generic runbook instead: make the candidate account there with get_account, fill_password and get_verification), site-warning (an unusual-activity notice or security check: flagged captcha, and the board stops for the night) or unknown (flagged for the user with the URL). The page read is recorded as a step: following the apply button may take 8 pages (call record_step for each page before it, the posting included); past that the job is flagged step-cap (kind step-cap). next apply: carry on from this page with the runbook returned (it is already recorded; the runbook's step cap counts from it); next next-job: leave the tab open and ask next_application. Refused while the tab still shows the posting itself: follow its apply button first.",
      inputSchema: { agent, job_id: jobId },
      outputSchema: {
        kind: z.enum(LANDING_KINDS),
        url: z.string(),
        next: z.enum(["apply", "next-job"]),
        state: z.enum(["applying", "needs-you", "released", "skipped"]),
        system: z.string().nullable(),
        applyUrl: z.string().nullable(),
        site: z.enum(SITES).nullable(),
        runbook: runbookShape.nullable(),
        detail: z.string(),
      },
    },
    async ({ agent, job_id }) => guardedAsync(async () => result({ ...(await classifyLanding(store, deps, agent, job_id)) })),
  );

  server.registerTool(
    "record_step",
    {
      title: "Record a page",
      description:
        "Count one page of the application the agent holds (every page it reaches, the first form page included; for a job-board posting with a pending landing, every page while following its apply button, under a cap of 8). Past the runbook's step cap the job is flagged for the user (step-cap) and stop is true: stop working on it and ask next_application for the next job.",
      inputSchema: {
        agent,
        job_id: jobId,
        url: z.string().min(1).describe("The page's URL."),
        note: z.string().min(1).optional().describe("What the page is, for example 'application form' or 'review page'."),
      },
      outputSchema: {
        steps: z.number().int(),
        stepCap: z.number().int(),
        stop: z.boolean(),
        state: z.enum(["applying", "needs-you"]),
      },
    },
    ({ agent, job_id, url, note }) => guarded(() => result({ ...recordStep(store, deps, agent, job_id, url, note ?? null) })),
  );

  server.registerTool(
    "resolve_questions",
    {
      title: "Resolve screening questions",
      description:
        "Look up every screening question the form shows in the user's approved answers.yml, before filling any. Each comes back answered (with the entry and match: use that answer) or unknown; an optional diversity or disability question the bank does not cover is answered \"Prefer not to say\" by rule. An unknown question does not flag the job: it is listed in write, and bank lists the user's approved answers. Write each one yourself, in the form's language, from the user's facts only: an approved answer that asks the same in other words or another language (\"Wie wurden Sie auf uns aufmerksam?\" is heard-about-us), the job's personal fields and get_personal_field, and the staged letter text for a motivation question. Record it with record_form_value, source written, ref naming what it rests on (answers.yml#heard-about-us, profile:weekly_hours_semester, letter) and your confidence. Leave an optional question empty when nothing backs it, and decline optional extras (WhatsApp, newsletter). flag_job with kind unknown-question and the questions only when a required question needs a fact you were not given (a grade or certificate the profile lacks, a legal declaration, a test); never make one up.",
      inputSchema: {
        agent,
        job_id: jobId,
        questions: z
          .array(z.object({ question: z.string().min(1).describe("Exactly as the form shows it."), required: z.boolean() }))
          .min(1),
      },
      outputSchema: {
        answers: z.array(
          z.object({
            question: z.string(),
            required: z.boolean(),
            status: z.enum(["answered", "unknown"]),
            answer: z.string().nullable(),
            source: z.enum(["answers", "rule"]).nullable(),
            ref: z.string().nullable(),
            match: z.enum(["exact", "normalised"]).nullable(),
          }),
        ),
        write: z.array(z.string()),
        bank: z.array(z.object({ id: z.string(), questions: z.array(z.string()), answer: z.string() })),
      },
    },
    ({ agent, job_id, questions }) => guarded(() => result({ ...resolveQuestions(store, deps, agent, job_id, questions) })),
  );

  server.registerTool(
    "ready_to_submit",
    {
      title: "Ready to submit",
      description:
        "Call right before clicking the real Submit button, with every field filled and recorded. For an application on a job board (its own form, or LinkedIn's Easy Apply) it counts against the board's nightly application cap and pacing first, and is refused when the cap is used up, the board is stopped after a warning, or it is too soon (wait and call again). For Easy Apply, call it on the modal's review step: the pipeline reads that page itself and refuses unless it shows the job's own staged CV (never a CV LinkedIn has stored); the modal's Submit button can be clicked only after it. submit true: click it now, exactly once, then call record_submission with the page you land on (or flag_job if it is not the confirmation). In a dry run submit is false and the job ends here as skipped: do not click. Refused when Submit was already clicked for the job (an earlier attempt or before a crash): never click it again.",
      inputSchema: { agent, job_id: jobId },
      outputSchema: {
        submit: z.boolean(),
        dryRun: z.boolean(),
        state: z.enum(["applying", "skipped"]),
        submitClickedAt: z.string().nullable(),
      },
    },
    ({ agent, job_id }) => guardedAsync(async () => result({ ...(await readyToSubmit(store, deps, agent, job_id)) })),
  );

  server.registerTool(
    "record_submission",
    {
      title: "Record submission",
      description:
        "After the Submit click, with the confirmation page open in the browser tab you work in: give only the job id. The pipeline reads the page's URL and HTML and takes a full-page screenshot itself, through your own browser session; you send neither. The page must be on the job's own site (refused otherwise). Success is decided by the runbook's rule: the URL, the page-state attribute, or, only where the runbook allows it (page_text, for portals whose confirmation keeps the URL), confirmation wording on a page that no longer holds the form (by page-text). When the page is not the confirmation (a portal that lands on its candidate profile after Submit), the employer's confirmation mail in the dedicated mailbox since the Submit click is proof instead (by mail): it is refused while none has arrived, so wait about two minutes and call it again, up to about ten minutes after Submit; then flag the job. Elsewhere a thank-you text alone is never proof. On success the screenshot and the page's HTML (with any password replaced by <secret>) are saved as proof, the job is submitted and the tracker row becomes Submitted (channel autopilot); a tracker failure is reported but the job stays submitted. Refused in a dry run and before ready_to_submit.",
      inputSchema: {
        agent,
        job_id: jobId,
      },
      outputSchema: {
        state: z.literal("submitted"),
        by: z.enum(["url", "page-state", "page-text", "mail"]),
        proof: z.object({ folder: z.string(), screenshot: z.string(), page: z.string() }),
        tracker: trackerShape,
      },
    },
    ({ agent, job_id }) => guardedAsync(async () => result({ ...(await recordSubmission(store, deps, { agent, jobId: job_id })) })),
  );

  server.registerTool(
    "flag_job",
    {
      title: "Flag job for the user",
      description:
        "Stop applying to the job and hand it to the user: a CAPTCHA (never solve one), a login, a page you do not understand, an error, or anything else that needs them. A captcha or login on a job board (LinkedIn included) also stops that board for the night. A Bundesagentur posting whose way to apply hides behind its security check (or offers contact details only) is refused until you searched the employer's own careers site for the job: give that page as searched. A company portal's sign-in or registration is yours, not the user's: kind login is refused there until you made the account (get_account, fill_password); flag it only when that account still cannot get in, and kind apply-by-hand when the portal offers no registration with email and password. The job becomes needs-you with the reason, and its progress is saved: the URL, the pages gone through, the form values recorded so far, whether Submit was clicked, and the screenshot. The tracker row becomes NeedsYou (not in a dry run). Then ask next_application for the next job.",
      inputSchema: {
        agent,
        job_id: jobId,
        kind: z.enum(FLAG_KINDS),
        detail: z.string().min(1).describe("What blocks the job, in one line."),
        url: z.string().min(1).optional(),
        screenshot: screenshot.optional(),
        searched: z
          .string()
          .min(1)
          .optional()
          .describe("For a Bundesagentur posting (captcha or unknown-page): the employer's own careers page you searched for the same job, which does not have it."),
        questions: z
          .array(z.string().min(1))
          .optional()
          .describe("For kind unknown-question: each question nothing you were given answers, exactly as the form shows it; the user answers them once in the morning review."),
      },
      outputSchema: { application: applicationShape },
    },
    ({ agent, job_id, kind, detail, url, screenshot, searched, questions }) =>
      guardedAsync(async () =>
        result({
          application: await flagJob(store, deps, agent, job_id, { kind, detail, url: url ?? null, screenshot: screenshot ?? null, searched: searched ?? null, ...(questions ? { questions } : {}) }),
        }),
      ),
  );

  server.registerTool(
    "hand_over",
    {
      title: "Hand a refilled job to the user",
      description:
        "For a job handed out with handoff.mode refill only: once the form is filled up to the blocking page (handoff.url), call this instead of going further. The job goes back to needs-you with its flag and the tab gets the your-turn banner. When the user asked for the refill within the hour the tab becomes their (application.heldSince set): no agent uses the browser until they press Done, or for an hour at most, when the hold lapses. An older refill request finds nobody waiting: the tab stays open with the banner, unheld (heldSince null), and the night goes on. Then ask next_application, which waits while they hold the tab.",
      inputSchema: { agent, job_id: jobId, url: z.string().min(1).describe("The page the tab shows now, the blocking page.") },
      outputSchema: { application: applicationShape },
    },
    async ({ agent, job_id, url }) => guardedAsync(async () => result({ application: await handOver(store, deps, agent, job_id, url) })),
  );

  server.registerTool(
    "get_application",
    {
      title: "Get application",
      description:
        "Read a job's application in the latest run: the agent, apply URL, open check, pages recorded, when Submit was clicked, the submission proof or the flag with its saved progress, and the last tracker write. application is null when the job was never handed out for applying.",
      inputSchema: { job_id: jobId },
      outputSchema: { application: applicationShape.nullable() },
      annotations: { readOnlyHint: true },
    },
    ({ job_id }) => guarded(() => result({ application: store.applications.application(job_id) ?? null })),
  );
}

function result(structuredContent: Record<string, unknown>): CallToolResult {
  return { content: [{ type: "text", text: JSON.stringify(structuredContent) }], structuredContent };
}

function refusal(error: unknown): CallToolResult {
  if (
    error instanceof ApplyingError ||
    error instanceof StateError ||
    error instanceof AnswersError ||
    error instanceof DocumentsError ||
    error instanceof PacingError ||
    error instanceof PipelineConfigError
  ) {
    return { content: [{ type: "text", text: error.message }], isError: true };
  }
  throw error;
}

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

/**
 * The route tools: in phase selection the browser agent follows each top job found on a job
 * board to its application form before it is tailored.
 */
export function registerRouteTools(server: McpServer, store: RunStore, deps: ApplyingDeps, selection: () => { limit: number; routing: boolean }): void {
  server.registerTool(
    "next_route",
    {
      title: "Next job to follow to its application page",
      description:
        "In phase selection, for the browser agent: the best selected job whose application page is not known yet (found on a job board), to follow to the employer's application form before it is tailored. It also tops the batch up: when a job had no way to apply, the next best discovered job takes its place (selected at once when its page is known, else handed out here). Open job.postingUrl in a new tab and follow it: the apply button, the employer's own job page, a 'continue to the company website' page, a careers portal (search the job title there), until an application form, or the start of one (an ATS's Apply page, a login or account page), is on screen. A CAPTCHA or security check is never solved: look for the same job on the employer's own careers site instead. Then record_route. job null and done true: selection is complete, call complete_phase selection.",
      inputSchema: { agent, limit: z.number().int().min(1).optional().describe("The batch size select_jobs was given, when it was given one.") },
      outputSchema: {
        job: z
          .object({
            id: z.string(),
            title: z.string().nullable(),
            company: z.string().nullable(),
            location: z.string().nullable(),
            score: z.number().nullable(),
            postingUrl: z.string(),
            description: z.enum(["read"]).nullable(),
          })
          .nullable(),
        done: z.boolean(),
        selected: z.number().int(),
        limit: z.number().int(),
        pending: z.number().int(),
        detail: z.string(),
      },
    },
    ({ limit }) => guarded(() => result({ ...nextRoute(store, deps, limit ?? selection().limit, selection().routing) })),
  );

  server.registerTool(
    "record_route",
    {
      title: "Record what the job's page shows",
      description:
        "For the job next_route handed out. The pipeline reads the page in your tab itself (its URL and HTML, through your browser session). outcome page: the tab shows the employer's own description of the job (not the board's copy); its text is kept and tailoring uses it in place of the board's. outcome found: the tab shows the application form (or an ATS's Apply page, a login or account page that starts it, or a LinkedIn posting whose only way to apply is Easy Apply); the job is selected and applied to on this page later. Refused when the page has no form yet: follow it further. outcome none, with detail: there is no way to apply the autopilot can use (only an e-mail address, the job is gone, nothing found on the employer's site); the job is skipped and next_route offers the next best.",
      inputSchema: {
        agent,
        job_id: jobId,
        outcome: z.enum(["page", "found", "none"]),
        detail: z.string().min(1).optional().describe("outcome none: what the pages offered instead of a way to apply."),
      },
      outputSchema: {
        jobId: z.string(),
        status: z.enum(["pending", "found", "none"]),
        url: z.string().nullable(),
        kind: z.string().nullable(),
        descriptionChars: z.number().int().nullable(),
        detail: z.string(),
      },
    },
    async ({ job_id, outcome, detail }) => guardedAsync(async () => result({ ...(await recordRoute(store, deps, { jobId: job_id, outcome, detail })) })),
  );
}
