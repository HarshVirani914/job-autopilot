// Applying (issue #21, spec "Applying"): hand the browser agent the next released job
// with its staged documents, resolved personal fields and its system's runbook, after
// checking the posting is still open; count its pages against the step cap; clear it to
// click Submit once; record the proof of a submission or flag the job for Harsh with its
// saved progress. Dry runs stop before Submit, and a job whose Submit was clicked is
// never cleared to click it again, even after a crash.

import { mkdirSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";

import { loadAnswers, lookupAnswer, type AnswerMatch } from "../answers/bank.ts";
import { loadApplicationDetails, PERSONAL_FIELDS, personalField, type FormLang, type PersonalField, type RoleType } from "../answers/personal.ts";
import type { AnswersConfig } from "../answers/provenance.ts";
import { DocumentsError } from "../documents/config.ts";
import { stageDocuments, type Staging, type StagingConfig } from "../documents/staging.ts";
import { writeApplication, type AutopilotStatus, type TrackerScript } from "../gate/tracker.ts";
import { StateError, type Application, type Handoff, type Job, type RunStore } from "../pipeline/store.ts";
import { bannerScript } from "../review/banner.ts";
import { checkOpen, type OpenCheck } from "./open-check.ts";
import { ApplyingError, coversHost, describeSuccess, findRunbook, isSuccess, loadRunbook, type Runbook } from "./runbook.ts";

export interface ApplyingConfig {
  /** The runbooks folder, one {system}.yml per application system. */
  runbooksDir: string;
  /** Where the proof of each submission and the screenshot of each flag are saved. */
  proofDir: string;
  /**
   * Per system, an origin (with an optional path) that takes the place of the runbook's
   * hosts in apply URLs, for the open check and the URL the browser opens. Tests and the
   * acceptance run point it at the mock application site.
   */
  origins: Partial<Record<string, string>>;
}

export const defaultApplyingConfig: ApplyingConfig = { runbooksDir: "runbooks", proofDir: "runs/proof", origins: {} };

/** The apply-URL origins from AUTOPILOT_{SYSTEM}_BOARDS: AUTOPILOT_WORKDAY_BOARDS sets workday's. */
export function applyOrigins(env: Record<string, string | undefined>): Partial<Record<string, string>> {
  const origins: Partial<Record<string, string>> = {};
  for (const [name, value] of Object.entries(env)) {
    const m = /^AUTOPILOT_([A-Z0-9]+)_BOARDS$/.exec(name);
    if (m?.[1] && value) origins[m[1].toLowerCase()] = value;
  }
  return origins;
}

export interface ApplyingDeps {
  applying: ApplyingConfig;
  staging: StagingConfig & { resumesDir: string };
  answers: AnswersConfig;
  tracker: TrackerScript;
  now: () => Date;
  /** Called once a submission is recorded (retention deletes the application's step artefacts). */
  onSubmitted?: (runId: string, jobId: string) => void;
  /**
   * Called once a job needs Harsh (flagged, or handed over after a refill); the pipeline
   * server posts a Hermes chat message from it when the run window is not open (#24).
   */
  needsYou?: (event: NeedsYouEvent) => void;
  /** Calls a Playwright MCP tool in the agent's browser session (the browser proxy), for the your-turn banner. */
  browser?: { callTool(name: string, args: Record<string, unknown>): Promise<{ isError: boolean; text: string }> } | null;
}

export interface NeedsYouEvent {
  jobId: string;
  title: string | null;
  company: string | null;
  reason: string;
  url: string | null;
  /** flagged: the agent stopped on the job. your-turn: the form is refilled and the tab is Harsh's. */
  kind: "flagged" | "your-turn";
}

export const FLAG_KINDS = ["captcha", "login", "unknown-question", "unknown-page", "step-cap", "error"] as const;
export type FlagKind = (typeof FLAG_KINDS)[number];

export interface HandedJob {
  id: string;
  title: string | null;
  company: string | null;
  location: string | null;
  system: string;
  applyUrl: string;
  folder: string | null;
  roleType: string | null;
  language: string | null;
  attempts: number;
  /** When Submit was clicked in an earlier attempt or before a crash: then never click it again. */
  submitClickedAt: string | null;
  openCheck: OpenCheck | null;
}

export interface PersonalAnswer {
  field: PersonalField;
  status: "answered" | "unknown" | "withheld";
  value: string | null;
}

export interface NextApplication {
  job: HandedJob | null;
  resumed: boolean;
  runbook: Runbook | null;
  staging: Staging | null;
  personal: PersonalAnswer[];
  /** Jobs taken out of the queue on the way: closed postings, missing runbooks, failed staging. */
  setAside: { id: string; state: "skipped" | "needs-you" | "failed"; reason: string }[];
  wait: { reason: "busy" | "held"; detail: string; retryAfterSeconds: number } | null;
  /** Set when Harsh handed the job back (Done) or asked for a refill (Resolve); see next_application. */
  handoff: Omit<Handoff, "flag"> | null;
}

export async function nextApplication(store: RunStore, deps: ApplyingDeps, agent: string): Promise<NextApplication> {
  store.runningRunIn("applying");
  // Read before a job is claimed, so a profile without application_details refuses the call
  // instead of stranding a job in applying.
  const details = loadApplicationDetails(deps.answers.profilePath);
  const setAside: NextApplication["setAside"] = [];
  const none = (wait: NextApplication["wait"]): NextApplication => ({
    job: null,
    resumed: false,
    runbook: null,
    staging: null,
    personal: [],
    setAside,
    wait,
    handoff: null,
  });

  // Harsh is working in the browser: no agent acts in it until he presses Done.
  const harsh = store.heldTab();
  if (harsh) {
    return none({
      reason: "held",
      detail: `Harsh holds the browser tab of job ${harsh.jobId} since ${harsh.heldSince ?? "now"}; leave the browser alone until he hands it back.`,
      retryAfterSeconds: 120,
    });
  }

  const held = store.heldApplication(agent);
  if (held) return handOut(store, deps, details, held, true, setAside);

  for (;;) {
    const other = store.otherApplication(agent);
    if (other) {
      return none({
        reason: "busy",
        detail: `Agent ${other.agent} is applying to job ${other.jobId}; applications run one at a time in the one browser.`,
        retryAfterSeconds: 60,
      });
    }
    const app = store.claimApplication(agent, (job) => target(deps.applying, job));
    if (!app) return none(null);

    const runbook = loadRunbook(deps.applying.runbooksDir, app.system);
    if (!runbook) {
      const reason = `no runbook for ${app.system} yet; apply by hand`;
      flagInStore(store, deps, app.jobId, { kind: "unknown-page", detail: reason, url: app.applyUrl, screenshot: null });
      setAside.push({ id: app.jobId, state: "needs-you", reason });
      continue;
    }
    const check = await checkOpen(app.applyUrl, runbook);
    store.setOpenCheck(app.jobId, check);
    if (check.status === "closed") {
      const reason = `posting closed: ${check.detail}`;
      store.moveJob(app.jobId, "skipped", reason);
      setAside.push({ id: app.jobId, state: "skipped", reason });
      continue;
    }
    try {
      return await handOut(store, deps, details, store.application(app.jobId) ?? app, false, setAside);
    } catch (error) {
      if (!(error instanceof DocumentsError)) throw error;
      const reason = `staging failed: ${error.message}`;
      store.moveJob(app.jobId, "failed", reason);
      setAside.push({ id: app.jobId, state: "failed", reason });
    }
  }
}

async function handOut(
  store: RunStore,
  deps: ApplyingDeps,
  details: Record<string, unknown>,
  app: Application,
  resumed: boolean,
  setAside: NextApplication["setAside"],
): Promise<NextApplication> {
  const job = jobOf(store, app.jobId);
  const fm = store.draft(app.jobId)?.frontMatter ?? {};
  const roleType = typeof fm["role_type"] === "string" ? fm["role_type"] : null;
  const language = typeof fm["posting_language"] === "string" ? fm["posting_language"] : null;
  const runbook = mustRunbook(deps, app);
  const staging = await stageDocuments(store, deps.staging, app.jobId);
  const lang = language === "de" || language === "en" ? (language as FormLang) : undefined;
  const personal = PERSONAL_FIELDS.map((field): PersonalAnswer => {
    const v = personalField(details, { field, required: false, lang, roleType: (roleType ?? undefined) as RoleType | undefined });
    return { field, status: v.status, value: v.value };
  });
  return {
    job: {
      id: app.jobId,
      title: job.title,
      company: job.company,
      location: job.location,
      system: app.system,
      applyUrl: app.applyUrl,
      folder: store.draft(app.jobId)?.app ?? null,
      roleType,
      language,
      attempts: app.attempts,
      submitClickedAt: app.submitClickedAt,
      openCheck: (app.openCheck as OpenCheck | null) ?? null,
    },
    resumed,
    runbook,
    staging,
    personal,
    setAside,
    wait: null,
    handoff: app.handoff ? { mode: app.handoff.mode, url: app.handoff.url, at: app.handoff.at } : null,
  };
}

/**
 * The system and apply URL of a job: its first source with a runbook (by the source's
 * name, or by its apply URL's host, so a registry posting that applies on Workday gets
 * Workday's), else its first source.
 */
function target(config: ApplyingConfig, job: Job): { system: string; applyUrl: string } {
  const sources = job.sources.filter((s) => !s.removed);
  for (const s of sources) {
    const runbook = findRunbook(config.runbooksDir, s.source, s.applyUrl);
    if (runbook) return { system: runbook.system, applyUrl: rewrite(config, runbook, s.applyUrl) };
  }
  const pick = sources[0] ?? job.sources[0];
  if (!pick) return { system: "unknown", applyUrl: "" };
  return { system: pick.source, applyUrl: pick.applyUrl };
}

/** Puts the configured origin in place of one of the runbook's hosts. */
function rewrite(config: ApplyingConfig, runbook: Runbook, url: string): string {
  const origin = config.origins[runbook.system];
  if (!origin) return url;
  try {
    const u = new URL(url);
    if (!coversHost(runbook, u.host)) return url;
    return `${origin.replace(/\/+$/, "")}${u.pathname}${u.search}`;
  } catch {
    return url;
  }
}

export interface StepResult {
  steps: number;
  stepCap: number;
  /** true when the cap is exceeded: the job is flagged and the agent stops. */
  stop: boolean;
  state: "applying" | "needs-you";
}

/** Counts one page of the application; past the runbook's step cap the job is flagged. */
export function recordStep(store: RunStore, deps: ApplyingDeps, agent: string, jobId: string, url: string, note: string | null): StepResult {
  return store.transaction(() => {
    const app = held(store, agent, jobId);
    const runbook = mustRunbook(deps, app);
    const steps = store.addStep(jobId, url, note).steps.length;
    if (steps <= runbook.stepCap) return { steps, stepCap: runbook.stepCap, stop: false, state: "applying" };
    flagInStore(store, deps, jobId, {
      kind: "step-cap",
      detail: `step cap ${runbook.stepCap} exceeded: page ${steps} at ${url}`,
      url,
      screenshot: null,
    });
    return { steps, stepCap: runbook.stepCap, stop: true, state: "needs-you" };
  });
}

export interface QuestionAnswer {
  question: string;
  required: boolean;
  status: "answered" | "unknown";
  answer: string | null;
  source: "answers" | "rule" | null;
  ref: string | null;
  match: AnswerMatch | null;
}

/**
 * Looks up every screening question the form shows. When any has no approved answer the
 * job is flagged for Harsh with those questions (an optional diversity question is
 * answered by rule and does not flag). Fill nothing when flagged is true.
 */
export function resolveQuestions(
  store: RunStore,
  deps: ApplyingDeps,
  agent: string,
  jobId: string,
  questions: { question: string; required: boolean }[],
  url: string | null,
): { answers: QuestionAnswer[]; flagged: boolean; state: "applying" | "needs-you" } {
  held(store, agent, jobId);
  const bank = loadAnswers(deps.answers.answersPath);
  const answers = questions.map(({ question, required }): QuestionAnswer => {
    const found = lookupAnswer(bank, question, required);
    return { question, required, status: found.status, answer: found.answer, source: found.source, ref: found.ref, match: found.match };
  });
  const unknown = answers.filter((a) => a.status === "unknown");
  if (unknown.length === 0) return { answers, flagged: false, state: "applying" };
  return store.transaction(() => {
    held(store, agent, jobId);
    flagInStore(store, deps, jobId, {
      kind: "unknown-question",
      detail: `no approved answer for: ${unknown.map((a) => `"${a.question}"`).join("; ")}`,
      url,
      screenshot: null,
      questions: unknown.map((a) => a.question),
    });
    return { answers, flagged: true, state: "needs-you" as const };
  });
}

export interface SubmitClearance {
  /** true: click the real Submit button now, once. false: do not click (dry run). */
  submit: boolean;
  dryRun: boolean;
  state: "applying" | "skipped";
  submitClickedAt: string | null;
}

/**
 * Clears the agent to click Submit, exactly once per job. In a dry run the job ends
 * here, skipped, and Submit is never clicked. A job whose Submit was clicked before (an
 * earlier attempt, or before a crash) is refused: check whether it went through instead.
 */
export function readyToSubmit(store: RunStore, agent: string, jobId: string): SubmitClearance {
  return store.transaction(() => {
    const app = held(store, agent, jobId);
    const run = store.runningRunIn("applying");
    if (app.submitClickedAt) {
      throw new ApplyingError(
        `Submit was already clicked for job ${jobId} at ${app.submitClickedAt}; never click it again. Check whether the page is the confirmation (record_submission) or flag the job for Harsh.`,
      );
    }
    if (run.dryRun) {
      store.moveJob(jobId, "skipped", "dry run: stopped before Submit");
      return { submit: false, dryRun: true, state: "skipped", submitClickedAt: null };
    }
    store.markSubmitClicked(jobId);
    return { submit: true, dryRun: false, state: "applying", submitClickedAt: store.application(jobId)?.submitClickedAt ?? null };
  });
}

export interface SubmissionInput {
  agent: string;
  jobId: string;
  /** The URL of the page after Submit. */
  url: string;
  /** The page's HTML, saved as the confirmation page. */
  page: string;
  /** A PNG screenshot of that page, base64. */
  screenshot: string;
}

export interface SubmissionResult {
  state: "submitted";
  by: "url" | "page-state";
  proof: { folder: string; screenshot: string; page: string };
  tracker: { status: "written" | "dry-run" | "failed"; error: string | null };
}

/**
 * Records a submission once the final page shows success by the runbook's rule (URL or
 * page state, never wording): saves the screenshot and confirmation page as proof,
 * moves the job to submitted and writes the tracker row as Submitted.
 */
export function recordSubmission(store: RunStore, deps: ApplyingDeps, input: SubmissionInput): SubmissionResult {
  const run = store.runningRunIn("applying");
  if (run.dryRun) throw new ApplyingError("This is a dry run: nothing is submitted, so no submission is recorded.");
  const app = held(store, input.agent, input.jobId);
  if (!app.submitClickedAt) throw new ApplyingError(`Job ${input.jobId} was never cleared to submit; call ready_to_submit before clicking Submit.`);
  const runbook = mustRunbook(deps, app);
  const success = isSuccess(runbook, input.url, input.page);
  if (!success.success || success.by === null) {
    throw new ApplyingError(
      `${input.url} is not ${runbook.system}'s confirmation (${describeSuccess(runbook)}); a thank-you text alone is not proof. If the submission did not go through, flag the job.`,
    );
  }
  const png = decodePng(input.screenshot);
  const folder = proofFolder(deps, run.id, input.jobId);
  const screenshot = join(folder, "final.png");
  const page = join(folder, "confirmation.html");
  writeFileSync(screenshot, png);
  writeFileSync(page, input.page);

  const done = store.transaction(() => {
    held(store, input.agent, input.jobId);
    const submittedAt = deps.now().toISOString();
    store.setSubmission(input.jobId, { url: input.url, by: success.by, folder, screenshot, page, at: submittedAt });
    store.moveJob(input.jobId, "submitted");
    return true;
  });
  if (!done) throw new StateError(`Job ${input.jobId} could not be recorded.`);
  // After the move: a submitted job stays submitted even when the tracker cannot be written.
  const tracker = trackerWrite(store, deps, input.jobId, "Submitted", `Submitted by autopilot (proof: ${folder})`);
  deps.onSubmitted?.(run.id, input.jobId);
  return { state: "submitted", by: success.by, proof: { folder, screenshot, page }, tracker };
}

export interface FlagInput {
  kind: FlagKind;
  detail: string;
  url: string | null;
  /** A PNG screenshot of the blocking page, base64. */
  screenshot: string | null;
  questions?: string[];
}

/** Flags the job the agent holds for Harsh: needs-you with the reason and the saved progress. */
export function flagJob(store: RunStore, deps: ApplyingDeps, agent: string, jobId: string, flag: FlagInput): Application {
  return store.transaction(() => {
    held(store, agent, jobId);
    return flagInStore(store, deps, jobId, flag);
  });
}

function flagInStore(store: RunStore, deps: ApplyingDeps, jobId: string, flag: FlagInput): Application {
  const run = store.runningRunIn("applying");
  const before = store.application(jobId);
  let screenshot: string | null = null;
  if (flag.screenshot !== null) {
    screenshot = join(proofFolder(deps, run.id, jobId), `flag-${(before?.attempts ?? 1).toString()}.png`);
    writeFileSync(screenshot, decodePng(flag.screenshot));
  }
  const reason = `${flag.kind}: ${flag.detail}`;
  store.moveJob(jobId, "needs-you", reason);
  store.setHandoff(jobId, null);
  store.setFlag(jobId, {
    kind: flag.kind,
    detail: flag.detail,
    questions: flag.questions ?? [],
    // The saved progress: where the agent stopped, the pages it went through and the form
    // values recorded so far (get_application lists them).
    url: flag.url,
    steps: before?.steps.length ?? 0,
    formValues: store.formValues(jobId).length,
    submitClickedAt: before?.submitClickedAt ?? null,
    screenshot,
    at: deps.now().toISOString(),
  });
  trackerWrite(store, deps, jobId, "NeedsYou", `Needs Harsh (autopilot): ${reason}`);
  const job = store.jobs(run.id).find((j) => j.id === jobId);
  deps.needsYou?.({ jobId, title: job?.title ?? null, company: job?.company ?? null, reason, url: flag.url, kind: "flagged" });
  return store.application(jobId) as Application;
}

/**
 * After a refill Harsh asked for (Resolve with the tab gone): the form is filled up to
 * the blocking page, so the job goes back to needs-you with its old flag, the tab is
 * marked as Harsh's and shows the your-turn banner. The agent stops touching the browser.
 */
export async function handOver(store: RunStore, deps: ApplyingDeps, agent: string, jobId: string, url: string): Promise<Application> {
  const app = held(store, agent, jobId);
  if (app.handoff?.mode !== "refill") {
    throw new ApplyingError(`Job ${jobId} has no refill to hand over; hand_over is only for a job Harsh asked to have refilled.`);
  }
  // The banner goes up while the agent still holds the browser, before the tab is Harsh's.
  let banner = "not shown: no browser proxy";
  if (deps.browser) {
    try {
      const res = await deps.browser.callTool("browser_evaluate", { function: bannerScript() });
      banner = res.isError ? "not shown: the browser refused it" : "shown";
    } catch {
      banner = "not shown: the browser could not be reached";
    }
  }
  const flag = app.handoff.flag ?? {};
  const reason = `${String(flag["kind"] ?? "refilled")}: ${String(flag["detail"] ?? "refilled for Harsh")}`;
  const done = store.transaction(() => {
    held(store, agent, jobId);
    store.moveJob(jobId, "needs-you", reason);
    store.setFlag(jobId, { ...flag, url, refilled: { at: deps.now().toISOString(), banner } });
    store.setHandoff(jobId, null);
    return store.holdTab(jobId);
  });
  const run = store.runningRunIn("applying");
  const job = store.jobs(run.id).find((j) => j.id === jobId);
  deps.needsYou?.({ jobId, title: job?.title ?? null, company: job?.company ?? null, reason, url, kind: "your-turn" });
  return done;
}

function trackerWrite(store: RunStore, deps: ApplyingDeps, jobId: string, status: AutopilotStatus, note: string): SubmissionResult["tracker"] {
  const run = store.runningRunIn("applying");
  let tracker: SubmissionResult["tracker"];
  const draft = store.draft(jobId);
  if (run.dryRun) {
    tracker = { status: "dry-run", error: null };
  } else if (!draft) {
    tracker = { status: "failed", error: "no draft recorded for the job" };
  } else {
    const fm = draft.frontMatter ?? {};
    const error = writeApplication(
      deps.tracker,
      {
        company: String(fm["company"] ?? ""),
        role: String(fm["role"] ?? ""),
        folder: `applications/${draft.app}`,
        url: typeof fm["url"] === "string" ? fm["url"] : null,
        verdict: typeof draft.fit?.["verdict"] === "string" ? draft.fit["verdict"] : null,
        note,
      },
      status,
    );
    tracker = error ? { status: "failed", error } : { status: "written", error: null };
  }
  store.setApplicationTracker(jobId, { ...tracker, wrote: status });
  return tracker;
}

/** The application `agent` holds for `jobId`; refused otherwise. */
export function held(store: RunStore, agent: string, jobId: string): Application {
  const app = store.application(jobId);
  const run = store.runningRunIn("applying");
  if (!app) throw new StateError(`Job ${jobId} was not handed out for applying in run ${run.id}; ask next_application for one.`);
  if (app.agent !== agent) throw new StateError(`Job ${jobId} is held by agent ${app.agent}, not ${agent}.`);
  const state = store.jobState(jobId);
  if (state !== "applying") throw new StateError(`Job ${jobId} is ${state ?? "gone"}, no longer applying.`);
  return app;
}

export function mustRunbook(deps: ApplyingDeps, app: Application): Runbook {
  const runbook = loadRunbook(deps.applying.runbooksDir, app.system);
  if (!runbook) throw new ApplyingError(`There is no runbook for ${app.system}.`);
  return runbook;
}

function jobOf(store: RunStore, jobId: string): Job {
  const run = store.runningRunIn("applying");
  const job = store.jobs(run.id).find((j) => j.id === jobId);
  if (!job) throw new StateError(`Job ${jobId} is not in run ${run.id}.`);
  return job;
}

function proofFolder(deps: ApplyingDeps, runId: string, jobId: string): string {
  const folder = resolve(deps.applying.proofDir, runId, jobId);
  mkdirSync(folder, { recursive: true });
  return folder;
}

const PNG_MAGIC = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

function decodePng(base64: string): Buffer {
  const data = Buffer.from(base64.replace(/^data:image\/png;base64,/, ""), "base64");
  if (data.length < PNG_MAGIC.length || !data.subarray(0, PNG_MAGIC.length).equals(PNG_MAGIC)) {
    throw new ApplyingError("The screenshot is not a base64 PNG.");
  }
  return data;
}
