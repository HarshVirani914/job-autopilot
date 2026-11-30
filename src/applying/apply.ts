// Applying: the types and the checks around handing a released job to the browser agent, counting
// its pages against the step cap, resolving its screening questions and flagging it for the user.
// The pieces live in handout.ts, submit.ts, transitions.ts and routing.ts; this file re-exports them.
// Dry runs stop before Submit, and a job whose Submit was clicked is never cleared to click it
// again, even after a crash.


import { loadAnswers, lookupAnswer, type AnswerMatch } from "../answers/bank.ts";
import { type PersonalField } from "../answers/personal.ts";
import type { AnswersConfig } from "../answers/provenance.ts";
import { siteOfUrl, type SiteOrigins } from "../boards/sites.ts";
import { type Staging, type StagingConfig } from "../documents/staging.ts";
import { loadPipelineConfig, type Site } from "../pacing/config.ts";
import type { SiteLimits } from "../pacing/limits.ts";
import { HOLD_LAPSE_MS, type Application, type Handoff, type Landing, type RunStore } from "../pipeline/store.ts";
import { bannerScript } from "../review/banner.ts";
import type { Tab } from "../review/tabs.ts";
import { signInContext } from "./handout.ts";
import { held, markNeedsYou, type FlagInput, type SubmissionInput, type SubmissionResult } from "./transitions.ts";
import { type OpenCheck } from "./open-check.ts";
import { agentSignsIn } from "./portal.ts";
import { ApplyingError, loadRunbook, type Runbook } from "./runbook.ts";
import type { ConfigSource } from "../settings/source.ts";

/** Where the runbooks and proofs live, and the per-system origin overrides. */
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

/** Defaults for a run started without a config. */
export const defaultApplyingConfig: ApplyingConfig = { runbooksDir: "runbooks", proofDir: "runs/proof", origins: {} };

/** The apply-URL origins per system taken from the environment. Settings: see docs/reference.md. */
export function applyOrigins(env: Record<string, string | undefined>): Partial<Record<string, string>> {
  const origins: Partial<Record<string, string>> = {};
  for (const [name, value] of Object.entries(env)) {
    const m = /^AUTOPILOT_([A-Z0-9]+)_BOARDS$/.exec(name);
    if (m?.[1] && value) origins[m[1].toLowerCase()] = value;
  }
  return origins;
}

/** Everything the applying tools read: config, staging, answers, the clock and optional browser, mail and notification hooks. */
export interface ApplyingDeps {
  applying: ApplyingConfig;
  staging: StagingConfig & { dataDir: string };
  answers: AnswersConfig;
  now: () => Date;
  /**
   * The job boards' nightly caps and stops (the pipeline settings), for applications on XING,
   * StepStone and Indeed, and the boards' configured origins. Without it no board job is
   * handed out.
   */
  sites?: { limits: SiteLimits; configPath: ConfigSource; origins: SiteOrigins };
  /**
   * Releases the queued jobs the user approved in an earlier morning review into the running
    * run, before a job is handed out; returns their ids.
   */
  releaseApproved?: () => string[];
  /**
   * The employer's confirmation mail for a job since its Submit click, read from the
   * dedicated mailbox, for a portal whose page after Submit is no confirmation page.
   */
  confirmationMail?: (jobId: string, since: Date) => Promise<{ id: string; from: string; receivedAt: string; subject: string } | null>;
  /** Called once a submission is recorded (retention deletes the application's step artefacts). */
  onSubmitted?: (runId: string, jobId: string) => void;
  /**
   * Called once a job needs the user (flagged, or handed over after a refill); the pipeline
    * server posts a Hermes chat message from it.
   */
  needsYou?: (event: NeedsYouEvent) => void;
  /** Whether the vault has an account for a host; null when no account can be made (no vault key). */
  hasAccount?: (host: string) => Promise<boolean | null>;
  /** Calls a Playwright MCP tool in the agent's browser session (the browser proxy), for the your-turn banner. */
  browser?: {
    callTool(name: string, args: Record<string, unknown>, options?: { redact?: boolean }): Promise<{ isError: boolean; text: string; images: string[] }>;
    scrub(text: string): Promise<string>;
    /** The browser's open tabs, `current` meaning the agent's current tab. */
    listTabs?(): Promise<Tab[]>;
  } | null;
}

/** A job that now needs the user, for the chat notification. */
export interface NeedsYouEvent {
  jobId: string;
  title: string | null;
  company: string | null;
  reason: string;
  url: string | null;
  /** flagged: the agent stopped on the job. your-turn: the form is refilled and the tab is the user's. */
  kind: "flagged" | "your-turn";
}

/**
 * What a flag says is blocking the job. apply-by-hand leaves a job for the user to apply to
 * themselves; no pipeline path sets it now that LinkedIn's Easy Apply is automated, but the
 * agent may still use it.
 */
export const FLAG_KINDS = ["captcha", "login", "unknown-question", "unknown-page", "step-cap", "error", "apply-by-hand"] as const;
export type FlagKind = (typeof FLAG_KINDS)[number];

/** The job next_application hands the agent, with everything it needs to start. */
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
  /**
    * A job-board posting whose apply button decides where it is applied to:
   * status pending until classify_landing has read the page it led to.
   */
  landing: Omit<Landing, "at"> | null;
}

/** One personal field resolved for the form; unknown and withheld ones are left empty. */
export interface PersonalAnswer {
  field: PersonalField;
  status: "answered" | "unknown" | "withheld";
  value: string | null;
}

/** The reply of next_application: a job, or none with the reason to wait. */
export interface NextApplication {
  job: HandedJob | null;
  resumed: boolean;
  runbook: Runbook | null;
  staging: Staging | null;
  personal: PersonalAnswer[];
  /** Jobs taken out of the queue on the way: closed postings, missing runbooks, failed staging. */
  setAside: { id: string; state: "skipped" | "needs-you" | "failed"; reason: string }[];
  /** Released jobs passed over because their job board is stopped or at its cap tonight; they stay released for a later run. */
  deferred: { id: string; site: Site; reason: string }[];
  wait: { reason: "busy" | "held" | "upstream"; detail: string; retryAfterSeconds: number } | null;
  /** Set when the user handed the job back (Done) or asked for a refill (Resolve); see next_application. */
  handoff: Omit<Handoff, "flag"> | null;
  /**
   * A browser tab that already shows the job (its last page, the page it was handed back
   * on, or a page of its application): the agent selects it instead of opening a new one.
   * current: it is the agent's current tab already.
   */
  tab: { index: number; url: string; current: boolean } | null;
}

/** The reply of count_step. */
export interface StepResult {
  steps: number;
  stepCap: number;
  /** true when the cap is exceeded: the job is flagged and the agent stops. */
  stop: boolean;
  state: "applying" | "needs-you";
}

/**
 * The pages a job-board posting's apply button may take before classify_landing:
 * the posting, a redirect or two, a cookie banner, a new tab.
 */
export const LANDING_STEP_CAP = 8;

/**
 * Counts one page of the application; past the step cap the job is flagged. While a
 * job-board posting's landing is pending the cap is LANDING_STEP_CAP; after it, the
 * runbook's, counted from the page classify_landing read.
 */
export function recordStep(store: RunStore, deps: ApplyingDeps, agent: string, jobId: string, url: string, note: string | null): StepResult {
  return store.transaction(() => {
    const app = held(store, agent, jobId);
    const pending = app.landing?.status === "pending";
    const stepCap = pending ? LANDING_STEP_CAP : mustRunbook(deps, app).stepCap;
    const steps = store.applications.addStep(jobId, url, note).steps.length - (pending ? 0 : (app.landing?.steps ?? 0));
    if (steps <= stepCap) return { steps, stepCap, stop: false, state: "applying" };
    markNeedsYou(store, deps, jobId, {
      kind: "step-cap",
      detail: pending
        ? `step cap ${stepCap} exceeded following the apply button before classify_landing: page ${steps} at ${url}`
        : `step cap ${stepCap} exceeded: page ${steps} at ${url}`,
      url,
      screenshot: null,
    });
    return { steps, stepCap, stop: true, state: "needs-you" };
  });
}

/** One screening question and how the bank answered it. */
export interface QuestionAnswer {
  question: string;
  required: boolean;
  status: "answered" | "unknown";
  answer: string | null;
  source: "answers" | "rule" | null;
  ref: string | null;
  match: AnswerMatch | null;
}

/** Answers from the bank, the questions left for the agent to write, and the bank for reuse. */
export interface ResolvedQuestions {
  answers: QuestionAnswer[];
  /** The questions the bank has no wording for: the agent writes these itself. */
  write: string[];
  /** the user's approved answers, when any question is left to write: reuse one that asks the same. */
  bank: { id: string; questions: string[]; answer: string }[];
}

/**
 * Looks up every screening question the form shows in the answer bank (an optional
 * diversity question it does not cover is answered by rule). A question the bank has no
 * wording for does not flag the job: it comes back in write, with the bank, and the agent
 * writes its answer from the user's facts (source written). The agent flags the job only
 * when a required question has nothing behind it.
 */
export function resolveQuestions(
  store: RunStore,
  deps: ApplyingDeps,
  agent: string,
  jobId: string,
  questions: { question: string; required: boolean }[],
): ResolvedQuestions {
  held(store, agent, jobId);
  const bank = loadAnswers(deps.answers.answersPath);
  const answers = questions.map(({ question, required }): QuestionAnswer => {
    const found = lookupAnswer(bank, question, required);
    return { question, required, status: found.status, answer: found.answer, source: found.source, ref: found.ref, match: found.match };
  });
  const write = answers.filter((a) => a.status === "unknown").map((a) => a.question);
  return { answers, write, bank: write.length === 0 ? [] : bank.map(({ id, questions, answer }) => ({ id, questions, answer })) };
}

/** The Bundesagentur's job pages, whose way to apply can sit behind its security check (Sicherheitsabfrage). */
function onBundesagentur(url: string): boolean {
  try {
    const host = new URL(url).hostname.toLowerCase();
    return host === "arbeitsagentur.de" || host.endsWith(".arbeitsagentur.de");
  } catch {
    return false;
  }
}

/**
 * Flags the job the agent holds for the user: needs-you with the reason and the saved
 * progress. A CAPTCHA or login wall on a job board also stops that board for the night,
 * as report_site_warning would (on LinkedIn at its first one). A company portal's
 * sign-in is refused until the agent made the account there: that is the agent's job.
 */
export async function flagJob(store: RunStore, deps: ApplyingDeps, agent: string, jobId: string, flag: FlagInput): Promise<Application> {
  const app = held(store, agent, jobId);
  if (flag.kind === "login") {
    const pending = app.landing?.status === "pending";
    if (await agentSignsIn(signInContext(deps), flag.url ?? app.applyUrl, pending ? null : app.system)) {
      throw new ApplyingError(
        `A company portal's sign-in is yours to do, not the user's: ${pending ? "call classify_landing on the sign-in page, then " : ""}` +
          "get_account for the email, register with it, fill_password in each password field and get_verification for the mail. " +
          "Flag kind login only when that account exists and still cannot get in (no mail, a phone code). " +
          "When the portal has no registration with email and password at all, flag kind apply-by-hand and say what it offers.",
      );
    }
  }
  let detail = flag.detail;
  // A Bundesagentur posting the agent cannot get past (its security check, or contact
  // details only) is flagged only after the employer's own careers site was searched for
  // the same job: there the job usually has a form the agent can fill.
  if ((flag.kind === "captcha" || flag.kind === "unknown-page") && onBundesagentur(flag.url ?? app.applyUrl)) {
    const searched = flag.searched?.trim() ?? "";
    if (!searched) {
      throw new ApplyingError(
        "Before flagging a Bundesagentur posting, search the employer's own careers site for the same job title (the employer's website, its careers or jobs page, or its ATS). " +
          "Apply there when you find it; flag only when it is not there, with searched set to the careers page you searched.",
      );
    }
    let host = "";
    try {
      host = new URL(searched).hostname;
    } catch {
      // Not a URL: refused below.
    }
    if (!host || onBundesagentur(searched) || siteOfUrl(searched, deps.sites?.origins) !== null) {
      throw new ApplyingError(`searched must be the employer's own careers site (a URL), not ${searched}: a job board or the Bundesagentur does not count.`);
    }
    detail += `; searched ${searched}, the job is not there`;
  }
  const site = flag.kind === "captcha" || flag.kind === "login" ? siteOfUrl(flag.url ?? app.applyUrl, deps.sites?.origins) : null;
  if (site !== null && deps.sites) {
    // Outside the store's transaction: the counters keep their own connection.
    deps.sites.limits.report(loadPipelineConfig(deps.sites.configPath), site, flag.kind === "login" ? "login" : "verification", `${flag.kind} when applying: ${flag.detail}`);
    detail += `; ${site} is stopped for 24 hours`;
  }
  return store.transaction(() => {
    held(store, agent, jobId);
    return markNeedsYou(store, deps, jobId, { ...flag, detail });
  });
}

/**
 * After a refill the user asked for (Resolve with the tab gone): the form is filled up to
 * the blocking page, so the job goes back to needs-you with its old flag and the tab
 * shows the your-turn banner. When the user asked within the hour the tab is marked as their
 * and the agent stops touching the browser; an older request leaves the tab unheld.
 */
export async function handOver(store: RunStore, deps: ApplyingDeps, agent: string, jobId: string, url: string): Promise<Application> {
  const app = held(store, agent, jobId);
  if (app.handoff?.mode !== "refill") {
    throw new ApplyingError(`Job ${jobId} has no refill to hand over; hand_over is only for a job the user asked to have refilled.`);
  }
  // The banner goes up while the agent still holds the browser, before the tab is the user's.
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
  const reason = `${String(flag["kind"] ?? "refilled")}: ${String(flag["detail"] ?? "refilled for the user")}`;
  const done = store.transaction(() => {
    held(store, agent, jobId);
    store.jobs.moveJob(jobId, "needs-you", reason);
    store.applications.setFlag(jobId, { ...flag, url, refilled: { at: deps.now().toISOString(), banner } });
    store.applications.setHandoff(jobId, null);
    // A refill asked for over an hour ago finds nobody waiting (the user pressed Resolve and
    // left): the tab waits with the banner, unheld, so the night goes on; Resolve takes
    // it over when they are back.
    const asked = Date.parse(app.handoff?.at ?? "");
    const waiting = Number.isFinite(asked) && deps.now().getTime() - asked < HOLD_LAPSE_MS;
    if (waiting) return store.applications.holdTab(jobId);
    const left = store.applications.application(jobId);
    if (!left) throw new ApplyingError(`Job ${jobId} has no application.`);
    return left;
  });
  const run = store.lookup.runningIn("applying");
  const job = store.jobs.inRun(run.id).find((j) => j.id === jobId);
  deps.needsYou?.({ jobId, title: job?.title ?? null, company: job?.company ?? null, reason, url, kind: "your-turn" });
  return done;
}

/** The runbook of the held application; throws ApplyingError while its landing is still pending or when no runbook exists. */
export function mustRunbook(deps: ApplyingDeps, app: Application): Runbook {
  if (app.landing?.status === "pending") {
    throw new ApplyingError(
      `Job ${app.jobId} is a job-board posting whose apply button was not followed yet: open its apply URL, follow the apply button (on LinkedIn an "Apply on company website" link; never click Easy Apply before classifying the posting) and call classify_landing first.`,
    );
  }
  const runbook = loadRunbook(deps.applying.runbooksDir, app.system);
  if (!runbook) throw new ApplyingError(`There is no runbook for ${app.system}.`);
  return runbook;
}



export { held, markNeedsYou, type FlagInput, type SubmissionInput, type SubmissionResult };


export { needsRoute, rewrite, target } from "./routing.ts";
export { nextApplication, unfinishedApplying } from "./handout.ts";
export { belongs, capturePage, readyToSubmit, recordSubmission, type SubmitClearance } from "./submit.ts";
