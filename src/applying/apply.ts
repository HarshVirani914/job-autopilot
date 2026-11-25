// Applying (issue #21, spec "Applying"): hand the browser agent the next released job
// with its staged documents, resolved personal fields and its system's runbook, after
// checking the posting is still open; count its pages against the step cap; clear it to
// click Submit once; record the proof of a submission or flag the job for the user with its
// saved progress. Dry runs stop before Submit, and a job whose Submit was clicked is
// never cleared to click it again, even after a crash.

import { mkdirSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";

import { AccountsError } from "../accounts/vault.ts";
import { loadAnswers, lookupAnswer, type AnswerMatch } from "../answers/bank.ts";
import { loadApplicationDetails, PERSONAL_FIELDS, personalField, type FormLang, type PersonalField, type RoleType } from "../answers/personal.ts";
import type { AnswersConfig } from "../answers/provenance.ts";
import { onPosting } from "../boards/guard.ts";
import { isLinkedInUrl, siteOfUrl, withOrigin, type SiteOrigins } from "../boards/sites.ts";
import { DocumentsError } from "../documents/config.ts";
import { readStaging, stageDocuments, type Staging, type StagingConfig } from "../documents/staging.ts";
import { writeApplication, type AutopilotStatus, type TrackerLocation } from "../gate/tracker.ts";
import { loadPipelineConfig, SITES, type Site } from "../pacing/config.ts";
import type { SiteLimits } from "../pacing/limits.ts";
import { HOLD_LAPSE_MS, StateError, type Application, type Handoff, type Job, type Landing, type Route, type RunStore } from "../pipeline/store.ts";
import { applyingUpstreamWait } from "../pipeline/upstream.ts";
import { bannerScript } from "../review/banner.ts";
import { findJobTab } from "../review/handoff.ts";
import type { Tab } from "../review/tabs.ts";
import { checkOpen, type OpenCheck } from "./open-check.ts";
import { agentSignsIn, namesPosting, type SignInContext } from "./portal.ts";
import { ApplyingError, coversHost, describeSuccess, findRunbook, GENERIC, isSuccess, loadRunbook, type Runbook, type SuccessBy } from "./runbook.ts";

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
  staging: StagingConfig & { dataDir: string };
  answers: AnswersConfig;
  tracker: TrackerLocation;
  now: () => Date;
  /**
   * The job boards' nightly caps and stops (pipeline.yml), for applications on XING,
   * StepStone and Indeed, and the boards' configured origins. Without it no board job is
   * handed out.
   */
  sites?: { limits: SiteLimits; configPath: string; origins: SiteOrigins };
  /**
   * Releases the queued jobs the user approved in an earlier morning review into the running
   * run (#25), before a job is handed out; returns their ids.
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
   * server posts a Hermes chat message from it when the run window is not open (#24).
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
 * apply-by-hand: a job the agent leaves for the user to apply to themselves. No pipeline path
 * sets it since LinkedIn's Easy Apply is automated (#71); the agent may still use it.
 */
export const FLAG_KINDS = ["captcha", "login", "unknown-question", "unknown-page", "step-cap", "error", "apply-by-hand"] as const;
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
  /**
   * A job-board posting whose apply button decides where it is applied to (issue #68):
   * status pending until classify_landing has read the page it led to.
   */
  landing: Omit<Landing, "at"> | null;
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
  /** Released jobs passed over because their job board is stopped or at its cap tonight; they stay released for the next night. */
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

/**
 * What keeps phase applying open (2026-11-24: a run finished with eight jobs never tried,
 * behind one the agent left applying): jobs an agent still holds (applying), and released
 * jobs next_application would hand out now, that is all but those waiting for a job
 * board's next night (stopped, or at its cap).
 */
export function unfinishedApplying(store: RunStore, deps: ApplyingDeps): { applying: string[]; released: string[] } {
  const run = store.latestRun();
  if (!run) return { applying: [], released: [] };
  const jobs = store.jobs(run.id);
  const released = jobs
    .filter((job) => job.state === "released")
    .filter((job) => deferral(store, deps, job).reason === null)
    .map((job) => job.id);
  return { applying: jobs.filter((job) => job.state === "applying").map((job) => job.id), released };
}

export async function nextApplication(store: RunStore, deps: ApplyingDeps, agent: string): Promise<NextApplication> {
  store.runningRunIn("applying");
  // Read before a job is claimed, so a profile without application_details refuses the call
  // instead of stranding a job in applying.
  const details = loadApplicationDetails(deps.answers.profilePath);
  deps.releaseApproved?.();
  const setAside: NextApplication["setAside"] = [];
  const deferredById = new Map<string, NextApplication["deferred"][number]>();
  const deferred = (): NextApplication["deferred"] => [...deferredById.values()];
  const none = (wait: NextApplication["wait"]): NextApplication => ({
    job: null,
    resumed: false,
    runbook: null,
    staging: null,
    personal: [],
    setAside,
    deferred: deferred(),
    wait,
    handoff: null,
    tab: null,
  });

  // The user is working in the browser: no agent acts in it until they press Done.
  const userTab = store.heldTab();
  if (userTab) {
    return none({
      reason: "held",
      detail: `The user holds the browser tab of job ${userTab.jobId} since ${userTab.heldSince ?? "now"}; leave the browser alone until they hand it back.`,
      retryAfterSeconds: 120,
    });
  }

  const held = store.heldApplication(agent);
  if (held) {
    const app = held.handoff?.mode === "refill" ? await takeSignIn(store, deps, held) : held;
    return { ...(await handOut(store, deps, details, app, true, setAside)), deferred: deferred() };
  }

  for (;;) {
    const other = store.otherApplication(agent);
    if (other) {
      return none({
        reason: "busy",
        detail: `Agent ${other.agent} is applying to job ${other.jobId}; applications run one at a time in the one browser.`,
        retryAfterSeconds: 60,
      });
    }
    const claimed = store.claimApplication(agent, (job) => {
      const { target: t, reason } = deferral(store, deps, job);
      if (reason === null) return t;
      deferredById.set(job.id, { id: job.id, site: reason.site, reason: reason.reason });
      return null;
    });
    if (!claimed) return none(applyingUpstreamWait(store));
    const app = await takeSignIn(store, deps, claimed);

    let runbook = awaitsLanding(app) ? undefined : loadRunbook(deps.applying.runbooksDir, app.system);
    if (!runbook && !awaitsLanding(app)) {
      // A system no runbook covers yet: applied to with the generic runbook (#107).
      runbook = loadRunbook(deps.applying.runbooksDir, GENERIC);
      if (runbook) store.switchApplication(app.jobId, GENERIC, app.applyUrl);
    }
    if (runbook) {
      const check = await checkOpen(app.applyUrl, runbook);
      store.setOpenCheck(app.jobId, check);
      if (check.status === "closed") {
        const reason = `posting closed: ${check.detail}`;
        store.moveJob(app.jobId, "skipped", reason);
        setAside.push({ id: app.jobId, state: "skipped", reason });
        continue;
      }
    } else if (awaitsLanding(app)) {
      // A job-board posting without a known target (issue #68): where it is applied to is
      // decided by what its apply button opens, at classify_landing. No open check: a
      // request from the pipeline to a board could look like a bot, and the agent sees a
      // closed posting on screen.
      store.setLanding(app.jobId, { status: "pending", from: app.applyUrl, kind: null, url: null, detail: null, steps: null });
    } else {
      const reason = `no runbook for ${app.system} yet; apply by hand`;
      flagInStore(store, deps, app.jobId, { kind: "unknown-page", detail: reason, url: app.applyUrl, screenshot: null });
      setAside.push({ id: app.jobId, state: "needs-you", reason });
      continue;
    }
    try {
      return { ...(await handOut(store, deps, details, store.application(app.jobId) ?? app, false, setAside)), deferred: deferred() };
    } catch (error) {
      if (!(error instanceof DocumentsError)) throw error;
      const reason = `staging failed: ${error.message}`;
      store.moveJob(app.jobId, "failed", reason);
      setAside.push({ id: app.jobId, state: "failed", reason });
    }
  }
}

/**
 * A job the user gave back (Resolve or Done) whose blocker was a company portal's sign-in is
 * the agent's: a refill would only put the sign-in page in front of them again, so it is
 * applied to afresh. When the page names the job the agent starts there with its runbook
 * and account tools; otherwise it follows the job's own apply URL and classifies again.
 */
async function takeSignIn(store: RunStore, deps: ApplyingDeps, app: Application): Promise<Application> {
  const { handoff } = app;
  if (!handoff || handoff.flag?.["kind"] !== "login" || app.submitClickedAt) return app;
  const blocked = handoff.flag["url"];
  const page = handoff.url ?? (typeof blocked === "string" ? blocked : app.applyUrl);
  if (!(await agentSignsIn(signInContext(deps), page, null))) return app;
  return store.transaction(() => {
    if (handoff.mode === "refill") store.setHandoff(app.jobId, null);
    if (namesPosting(page)) {
      const system = findRunbook(deps.applying.runbooksDir, "", page)?.system ?? GENERIC;
      store.switchApplication(app.jobId, system, page);
      store.setLanding(app.jobId, {
        status: "classified",
        from: app.applyUrl,
        kind: "runbook",
        url: page,
        detail: `handed back at a company portal's sign-in (${page}): the agent signs in with the ${system} runbook`,
        steps: 0,
      });
    }
    return store.application(app.jobId) ?? app;
  });
}

function signInContext(deps: ApplyingDeps): SignInContext {
  return { runbooksDir: deps.applying.runbooksDir, origins: deps.sites?.origins, hasAccount: deps.hasAccount };
}

async function handOut(
  store: RunStore,
  deps: ApplyingDeps,
  details: Record<string, unknown>,
  app: Application,
  resumed: boolean,
  setAside: NextApplication["setAside"],
): Promise<Omit<NextApplication, "deferred">> {
  const job = jobOf(store, app.jobId);
  const fm = store.draft(app.jobId)?.frontMatter ?? {};
  const roleType = typeof fm["role_type"] === "string" ? fm["role_type"] : null;
  const language = typeof fm["posting_language"] === "string" ? fm["posting_language"] : null;
  const runbook = app.landing?.status === "pending" ? null : mustRunbook(deps, app);
  const staging = await stageDocuments(store, deps.staging, app.jobId);
  // A curated document missing from the documents folder is a warning on the job, not a failure.
  store.setDocumentWarnings(app.jobId, staging.warnings ?? []);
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
      landing: app.landing
        ? { status: app.landing.status, from: app.landing.from, kind: app.landing.kind, url: app.landing.url, detail: app.landing.detail, steps: app.landing.steps }
        : null,
    },
    resumed,
    runbook,
    staging,
    personal,
    setAside,
    wait: null,
    handoff: app.handoff ? { mode: app.handoff.mode, url: app.handoff.url, note: app.handoff.note ?? null, at: app.handoff.at } : null,
    tab: await openTab(deps, store.application(app.jobId) ?? app),
  };
}

/** The open tab that shows the job; null when none, or the browser is unreachable. */
async function openTab(deps: ApplyingDeps, app: Application): Promise<NextApplication["tab"]> {
  if (!deps.browser?.listTabs) return null;
  try {
    const tab = findJobTab(await deps.browser.listTabs(), app);
    return tab ? { index: tab.index, url: tab.url, current: tab.current } : null;
  } catch {
    return null;
  }
}

/**
 * The system and apply URL of a job: its first source with a runbook (by the source's
 * name, or by its apply URL's host, so a registry posting that applies on Workday gets
 * Workday's, and a job-board posting that links to a company's Greenhouse page gets
 * Greenhouse's), else its first source. A page on LinkedIn is never a target while the
 * job has any other (the employer's channel, or another board, comes first); with none,
 * the job's system is linkedin, and its posting's landing is classified on screen (#71).
 */
export function target(deps: ApplyingDeps, job: Job, route?: Route): { system: string; applyUrl: string } {
  const config = deps.applying;
  // The application page selection found (#108) comes first: it is where the job's apply
  // buttons led. Its landing is still classified on screen when no runbook covers it.
  if (route?.status === "found" && route.url) {
    const runbook = findRunbook(config.runbooksDir, "", route.url);
    if (runbook && runbook.system !== "linkedin") return { system: runbook.system, applyUrl: rewrite(config, runbook, route.url) };
    const site = siteOfUrl(route.url, deps.sites?.origins);
    return { system: site ?? "unknown", applyUrl: route.url };
  }
  const sources = job.sources.filter((s) => !s.removed);
  const live = sources.length > 0 ? sources : job.sources;
  const onLinkedIn = (url: string): boolean => isLinkedInUrl(url, deps.sites?.origins);
  // A posting's own page on XING, StepStone or Indeed is never matched to a runbook: where
  // it is applied to is decided from the page its apply button opens (#68), whatever
  // runbooks exist.
  const onBoard = (s: { source: string; applyUrl: string }): boolean =>
    (SITES as readonly string[]).includes(s.source) && siteOfUrl(s.applyUrl, deps.sites?.origins) === s.source;
  for (const s of live) {
    if (onLinkedIn(s.applyUrl) || onBoard(s)) continue;
    const runbook = findRunbook(config.runbooksDir, s.source, s.applyUrl);
    if (runbook && runbook.system !== "linkedin") return { system: runbook.system, applyUrl: rewrite(config, runbook, s.applyUrl) };
  }
  const pick = live.find((s) => !onLinkedIn(s.applyUrl));
  if (pick) {
    // A job-board posting that links to a company page without a runbook is that page's, not the board's.
    const site = siteOfUrl(pick.applyUrl, deps.sites?.origins);
    // A Bundesagentur posting is the same: its apply button leads to the employer's own page.
    const board = ((SITES as readonly string[]).includes(pick.source) && site !== pick.source) || pick.source === "bundesagentur";
    const applyUrl = site !== null && site === pick.source ? withOrigin(site, pick.applyUrl, deps.sites?.origins ?? {}) : pick.applyUrl;
    return { system: board ? "unknown" : pick.source, applyUrl };
  }
  const linkedin = live[0];
  if (!linkedin) return { system: "unknown", applyUrl: "" };
  return { system: "linkedin", applyUrl: withOrigin("linkedin", linkedin.applyUrl, deps.sites?.origins ?? {}) };
}

/**
 * Whether a job is applied to where its apply button leads (issue #68): a posting on
 * LinkedIn, XING, StepStone or Indeed itself, or a job-board posting's company page that
 * has no runbook (system unknown). classify_landing then decides from the page on screen.
 */
function awaitsLanding(app: Application): boolean {
  return app.applyUrl !== "" && (LANDING_SYSTEMS as readonly string[]).includes(app.system);
}

/**
 * Whether a job has to be followed to its application page before it is tailored (#108):
 * its target is a job-board posting whose apply button decides where it is applied to.
 */
export function needsRoute(deps: ApplyingDeps, job: Job): boolean {
  const t = target(deps, job);
  return t.applyUrl !== "" && (LANDING_SYSTEMS as readonly string[]).includes(t.system);
}

/** The systems target() gives a job-board posting whose apply button has to be followed. */
const LANDING_SYSTEMS = ["linkedin", "xing", "stepstone", "indeed", "unknown"] as const;

/** The job board a target applies on, when it is one of the boards under nightly caps. */
function boardOf(deps: ApplyingDeps, t: { system: string; applyUrl: string }): Site | null {
  if ((SITES as readonly string[]).includes(t.system)) return t.system as Site;
  return siteOfUrl(t.applyUrl, deps.sites?.origins);
}

/**
 * Where a released job would be applied to and whether it can start tonight. The one place
 * both questions are asked together: next_application claims by it, and what keeps phase
 * applying open counts by it, so the two cannot disagree on what is waiting.
 */
function deferral(store: RunStore, deps: ApplyingDeps, job: Job): { target: { system: string; applyUrl: string }; reason: { site: Site; reason: string } | null } {
  const t = target(deps, job, store.route(job.id));
  return { target: t, reason: boardUnavailable(deps, t, store.application(job.id)?.landing ?? null) };
}

/**
 * Why an application on a job board cannot start tonight: the board is stopped after a
 * warning, or its application cap is used up. Null for a target that is not on a board.
 *
 * The cap counts only applications on the board itself (issue #68): its own form, or
 * LinkedIn's Easy Apply (#71). On XING, StepStone and Indeed it holds a posting back only
 * when that is where it is applied to: its apply button led to the board's form earlier
 * tonight (`landing`). A posting not yet followed is handed out while the board has a cap
 * left or not: its button may lead to an ATS, which counts against nothing on the board.
 * A LinkedIn posting is held back at LinkedIn's cap either way: it is handed out on
 * LinkedIn only when it has no company page, so its one way to apply there is Easy Apply,
 * and opening it would spend one of LinkedIn's 40 views for nothing.
 */
function boardUnavailable(
  deps: ApplyingDeps,
  t: { system: string; applyUrl: string },
  landing: Landing | null,
): { site: Site; reason: string } | null {
  // One rule for which board holds a job: where it is applied to. Once its apply button was
  // followed, the page it led to says (a board's own form or login page, or off the board:
  // an ATS, the company's page, which no board's stop or cap touches); until then, the posting.
  const followed = landing?.status === "classified" && landing.url ? siteOfUrl(landing.url, deps.sites?.origins) : undefined;
  const site = followed !== undefined ? followed : boardOf(deps, t);
  if (site === null) return null;
  // A landing on a board's own form counts against its cap, also for a company page that led there.
  const landed = site !== null && (landing?.kind === "board-form" || landing?.kind === "linkedin-easy-apply");
  if (!deps.sites) return { site, reason: `${site}: the board caps are not configured for applying` };
  const view = deps.sites.limits.view(loadPipelineConfig(deps.sites.configPath), site);
  if (view.stopped) return { site, reason: `${site} is stopped for the night of ${view.night} after a ${view.stopped.kind} (${view.stopped.detail})` };
  const onBoardItself = site === "linkedin" || landed;
  if (onBoardItself && view.applications.remaining !== null && view.applications.remaining <= 0) {
    return { site, reason: `${site} application cap reached: ${view.applications.used} of ${view.applications.cap ?? 0} on the night of ${view.night}` };
  }
  return null;
}

/** Puts the configured origin in place of one of the runbook's hosts. */
export function rewrite(config: ApplyingConfig, runbook: Runbook, url: string): string {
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

/**
 * The pages a job-board posting's apply button may take before classify_landing (#68):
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
    const steps = store.addStep(jobId, url, note).steps.length - (pending ? 0 : (app.landing?.steps ?? 0));
    if (steps <= stepCap) return { steps, stepCap, stop: false, state: "applying" };
    flagInStore(store, deps, jobId, {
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

export interface QuestionAnswer {
  question: string;
  required: boolean;
  status: "answered" | "unknown";
  answer: string | null;
  source: "answers" | "rule" | null;
  ref: string | null;
  match: AnswerMatch | null;
}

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
 * wording for no longer flags the job (decided 2026-11-24): it comes back in write, with
 * the bank, and the agent writes its answer from the user's facts (source written), flagging
 * the job itself only when a required question has nothing behind it.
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
export async function readyToSubmit(store: RunStore, deps: ApplyingDeps, agent: string, jobId: string): Promise<SubmitClearance> {
  // An application on a job board counts against the board's nightly cap and pacing
  // before Submit is cleared: refused when the cap is used up, the board is stopped, or
  // too soon after the last action there. Counted outside the store's transaction, since
  // the counters keep their own connection to the same database.
  const before = held(store, agent, jobId);
  const runbook = mustRunbook(deps, before);
  // Easy Apply (#71): the review step must show the job's own tailored CV, never one
  // LinkedIn keeps from an earlier application. Checked before anything is counted.
  if (runbook.system === EASY_APPLY_SYSTEM && !before.submitClickedAt) await checkEasyApplyReview(deps, before);
  const run = store.runningRunIn("applying");
  const site = boardOf(deps, before);
  if (site !== null && !before.submitClickedAt && !run.dryRun) {
    if (!deps.sites) throw new ApplyingError(`The board caps are not configured, so nothing is applied to on ${site}.`);
    deps.sites.limits.use(loadPipelineConfig(deps.sites.configPath), site, "apply");
  }
  return store.transaction(() => {
    const app = held(store, agent, jobId);
    const run = store.runningRunIn("applying");
    if (app.submitClickedAt) {
      throw new ApplyingError(
        `Submit was already clicked for job ${jobId} at ${app.submitClickedAt}; never click it again. Check whether the page is the confirmation (record_submission) or flag the job for the user.`,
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

/** The system of a LinkedIn posting applied to through Easy Apply (landing.ts EASY_APPLY). */
const EASY_APPLY_SYSTEM = "linkedin-easy-apply";

/**
 * Reads the Easy Apply review step open in the agent's tab: it must be the job's own
 * posting, and show the file name of the job's staged CV. A CV LinkedIn has stored shows
 * under its own name, so the check refuses it.
 */
async function checkEasyApplyReview(deps: ApplyingDeps, app: Application): Promise<void> {
  const browser = deps.browser;
  if (!browser) throw new ApplyingError("The browser proxy is not configured (AUTOPILOT_BROWSER_UPSTREAM), so the Easy Apply review step cannot be checked.");
  const cv = readStaging(deps.staging, app.jobId)?.documents.find((d) => d.id === "cv");
  if (!cv) throw new ApplyingError(`Job ${app.jobId} has no staged CV, so nothing is submitted through Easy Apply.`);
  let page: { url: string; html: string };
  try {
    page = await capturePage(browser);
  } catch (error) {
    if (error instanceof AccountsError) throw new ApplyingError(error.message);
    throw error;
  }
  if (!onPosting(page.url, app.applyUrl)) {
    throw new ApplyingError(`The browser shows ${page.url}, not the Easy Apply modal of job ${app.jobId}'s posting (${app.applyUrl}); open its review step there.`);
  }
  const shown = (name: string): boolean => page.html.includes(name) || page.html.includes(escapeHtml(name));
  if (!shown(cv.name)) {
    throw new ApplyingError(
      `The Easy Apply review step does not show the job's tailored CV ${cv.name}. Go back to the résumé step, upload ${cv.path} with browser_file_upload (never pick a CV LinkedIn has stored), and check the review step again.`,
    );
  }
}

function escapeHtml(value: string): string {
  return value.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;").replaceAll('"', "&quot;").replaceAll("'", "&#39;");
}

export interface SubmissionInput {
  agent: string;
  jobId: string;
}

export interface SubmissionResult {
  state: "submitted";
  by: SuccessBy | "mail";
  proof: { folder: string; screenshot: string; page: string };
  tracker: { status: "written" | "dry-run" | "failed"; error: string | null };
}

/**
 * Records a submission once the final page shows success by the runbook's rule: its URL, its
 * page-state attribute, or, only where the runbook allows it (page_text), confirmation
 * wording on a page without the form; failing those, the employer's confirmation mail
 * since the Submit click. The pipeline takes the proof itself: the page's URL and
 * HTML and a full-page PNG, read through the agent's own browser session in the proxy
 * (a model cannot reproduce either byte for byte). The page must be on the job's own
 * site, and the stored HTML has the vault's passwords replaced by <secret>. Then the job
 * moves to submitted and the tracker row is written as Submitted.
 */
export async function recordSubmission(store: RunStore, deps: ApplyingDeps, input: SubmissionInput): Promise<SubmissionResult> {
  const run = store.runningRunIn("applying");
  if (run.dryRun) throw new ApplyingError("This is a dry run: nothing is submitted, so no submission is recorded.");
  const app = held(store, input.agent, input.jobId);
  if (!app.submitClickedAt) throw new ApplyingError(`Job ${input.jobId} was never cleared to submit; call ready_to_submit before clicking Submit.`);
  const runbook = mustRunbook(deps, app);
  const browser = deps.browser;
  if (!browser) throw new ApplyingError("The browser proxy is not configured (AUTOPILOT_BROWSER_UPSTREAM), so no proof can be taken.");
  try {
    const page = await capturePage(browser);
    let host = "";
    try {
      host = new URL(page.url).host.toLowerCase();
    } catch {
      // about:blank and the like: no site.
    }
    if (!belongs(app, runbook, host)) {
      throw new ApplyingError(
        `The page open in the browser (${host || page.url}) is not on job ${input.jobId}'s site; proof is taken only there. Open the page you landed on after Submit in the same tab.`,
      );
    }
    const success = isSuccess(runbook, page.url, page.html);
    let by: SuccessBy | "mail";
    let mail: Awaited<ReturnType<NonNullable<ApplyingDeps["confirmationMail"]>>> = null;
    if (success.success && success.by !== null) {
      by = success.by;
    } else {
      // No confirmation page (a portal that lands on its candidate profile): the
      // employer's confirmation mail since the Submit click is proof instead.
      mail = deps.confirmationMail ? await deps.confirmationMail(input.jobId, new Date(app.submitClickedAt)) : null;
      if (!mail) {
        throw new ApplyingError(
          `${page.url} is not ${runbook.system}'s confirmation (${describeSuccess(runbook)}), and no confirmation mail from the employer has arrived in the dedicated mailbox since the Submit click; ${runbook.success.pageText ? "the page does not read as a confirmation (or still holds the form)" : `a thank-you text alone is not proof on ${runbook.system}`}. Confirmation mail can take a few minutes: wait about two minutes and call record_submission again, up to about ten minutes after Submit. If the submission did not go through, or no mail comes, flag the job with kind error and what the page shows.`,
        );
      }
      by = "mail";
    }
    const shot = await browser.callTool("browser_take_screenshot", { type: "png", fullPage: true }, { redact: false });
    const data = shot.images[0];
    if (shot.isError || !data) throw new ApplyingError("The browser gave no screenshot of the page.");
    return finishSubmission(store, deps, input, run.id, page, decodePng(data), by, mail);
  } catch (error) {
    if (error instanceof AccountsError) throw new ApplyingError(error.message);
    throw error;
  }
}

function finishSubmission(
  store: RunStore,
  deps: ApplyingDeps,
  input: SubmissionInput,
  runId: string,
  page: { url: string; html: string },
  png: Buffer,
  by: SuccessBy | "mail",
  mail: { id: string; from: string; receivedAt: string; subject: string } | null = null,
): SubmissionResult {
  const folder = proofFolder(deps, runId, input.jobId);
  const screenshot = join(folder, "final.png");
  const html = join(folder, "confirmation.html");
  writeFileSync(screenshot, png);
  writeFileSync(html, page.html);

  const done = store.transaction(() => {
    held(store, input.agent, input.jobId);
    const submittedAt = deps.now().toISOString();
    store.setSubmission(input.jobId, { url: page.url, by, folder, screenshot, page: html, at: submittedAt, ...(mail ? { mail } : {}) });
    store.moveJob(input.jobId, "submitted");
    return true;
  });
  if (!done) throw new StateError(`Job ${input.jobId} could not be recorded.`);
  // After the move: a submitted job stays submitted even when the tracker cannot be written.
  // A page recognised by its wording alone is worth a look; the employer's mail confirms it later.
  const how = by === "page-text" ? "confirmation page wording, the employer's mail not yet in; " : "";
  const tracker = trackerWrite(store, deps, input.jobId, "Submitted", `Submitted by autopilot (${how}proof: ${folder})`);
  deps.onSubmitted?.(runId, input.jobId);
  return { state: "submitted", by, proof: { folder, screenshot, page: html }, tracker };
}

// Run in the page: its URL and HTML. The answer is base64 so no JSON escaping can break
// it on the way back; it is decoded and redacted here, not in the proxy.
const CAPTURE = `() => {
  const info = { url: String(location.href), html: document.documentElement.outerHTML };
  return "AUTOPILOT_PAGE_" + btoa(unescape(encodeURIComponent(JSON.stringify(info))));
}`;

/** The URL and HTML of the page open in the agent's browser, with the vault's passwords replaced. */
export async function capturePage(browser: NonNullable<ApplyingDeps["browser"]>): Promise<{ url: string; html: string }> {
  const res = await browser.callTool("browser_evaluate", { function: CAPTURE }, { redact: false });
  const encoded = /AUTOPILOT_PAGE_([A-Za-z0-9+/=]+)/.exec(res.text)?.[1];
  if (res.isError || !encoded) throw new ApplyingError("Cannot read the page open in the browser.");
  const info = JSON.parse(Buffer.from(encoded, "base64").toString("utf8")) as { url: string; html: string };
  return { url: await browser.scrub(info.url), html: await browser.scrub(info.html) };
}

/** Whether `host` is the job's apply host or one of its runbook's hosts. */
export function belongs(app: Application, runbook: Runbook, host: string): boolean {
  if (host === "") return false;
  try {
    if (new URL(app.applyUrl).host.toLowerCase() === host) return true;
  } catch {
    // No usable apply URL: only the runbook's hosts.
  }
  return coversHost(runbook, host);
}

export interface FlagInput {
  kind: FlagKind;
  detail: string;
  url: string | null;
  /** A PNG screenshot of the blocking page, base64. */
  screenshot: string | null;
  questions?: string[];
  /** The employer's own careers page searched for the job, for a Bundesagentur posting the agent could not get past. */
  searched?: string | null;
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
 * as report_site_warning would (on LinkedIn at its first one, #71). A company portal's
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
    const stop = deps.sites.limits.report(loadPipelineConfig(deps.sites.configPath), site, flag.kind === "login" ? "login" : "verification", `${flag.kind} when applying: ${flag.detail}`);
    detail += `; ${site} is stopped for the night of ${stop.site.night}`;
  }
  return store.transaction(() => {
    held(store, agent, jobId);
    return flagInStore(store, deps, jobId, { ...flag, detail });
  });
}

export function flagInStore(store: RunStore, deps: ApplyingDeps, jobId: string, flag: FlagInput): Application {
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
  trackerWrite(store, deps, jobId, "NeedsYou", `Needs the user (autopilot): ${reason}`);
  const job = store.jobs(run.id).find((j) => j.id === jobId);
  deps.needsYou?.({ jobId, title: job?.title ?? null, company: job?.company ?? null, reason, url: flag.url, kind: "flagged" });
  return store.application(jobId) as Application;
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
    store.moveJob(jobId, "needs-you", reason);
    store.setFlag(jobId, { ...flag, url, refilled: { at: deps.now().toISOString(), banner } });
    store.setHandoff(jobId, null);
    // A refill asked for over an hour ago finds nobody waiting (The user pressed Resolve and
    // left): the tab waits with the banner, unheld, so the night goes on; Resolve takes
    // it over when they are back.
    const asked = Date.parse(app.handoff?.at ?? "");
    const waiting = Number.isFinite(asked) && deps.now().getTime() - asked < HOLD_LAPSE_MS;
    if (waiting) return store.holdTab(jobId);
    const left = store.application(jobId);
    if (!left) throw new ApplyingError(`Job ${jobId} has no application.`);
    return left;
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
  const warnings = store.application(jobId)?.documentWarnings ?? [];
  if (warnings.length > 0) note = `${note} [${warnings.join(" ")}]`;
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
  if (app.landing?.status === "pending") {
    throw new ApplyingError(
      `Job ${app.jobId} is a job-board posting whose apply button was not followed yet: open its apply URL, follow the apply button (on LinkedIn an "Apply on company website" link; never click Easy Apply before classifying the posting) and call classify_landing first.`,
    );
  }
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
