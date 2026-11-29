// Where a job-board posting is applied to (issue #68), decided from the page its apply
// button led to rather than from what discovery recorded: on a board the button may open
// the company's careers page, redirect to an ATS, or open the board's own form.
//
// The agent follows the button and calls classify_landing; the pipeline reads the page
// itself through the agent's browser session (as record_submission does), so the agent
// never names the page or its system. From the page's host and HTML:
//
// - an ATS or company host with a runbook: the job's system, runbook and apply URL
//   switch to it. Only this switch lets the proof and account checks (belongs) accept the
//   new host.
// - the board's own form on XING, StepStone or Indeed: the generic board-form runbook,
//   under the board's nightly cap and pacing (counted at ready_to_submit, as before).
// - LinkedIn (issue #71): a posting that links to the company's own application page is
//   applied to there, the employer's channel (the call is refused: follow that link). One
//   whose only way to apply is Easy Apply gets the linkedin-easy-apply runbook, under
//   LinkedIn's nightly cap and pacing (counted at ready_to_submit), and the browser proxy
//   lets the agent fill that posting's Easy Apply modal and nothing else on LinkedIn.
//   An unusual-activity notice or security check stops LinkedIn for the night.
// - a job board's login wall: the job goes to the user and the board stops for the night.
// - a company portal's sign-in or account page: the generic runbook, which makes the
//   candidate account with the dedicated address and verifies it by the portal's mail.
// - anything else: the job goes to the user with the URL.

import { readdirSync } from "node:fs";

import { AccountsError } from "../accounts/vault.ts";
import type { EasyApplyHold } from "../boards/guard.ts";
import { siteOfUrl, SITES, withOrigin, type Site } from "../boards/sites.ts";
import { readStaging } from "../documents/staging.ts";
import { loadPipelineConfig } from "../pacing/config.ts";
import type { Application, Job, RunStore } from "../pipeline/store.ts";
import { capturePage, held, markNeedsYou, LANDING_STEP_CAP, rewrite, type ApplyingConfig, type ApplyingDeps, type FlagKind } from "./apply.ts";
import { namesPosting, samePostingIds } from "./portal.ts";
import { ApplyingError, coversHost, findRunbook, GENERIC, loadRunbook, type Runbook } from "./runbook.ts";

/** The runbook for a job-board posting applied to on the board's own form. */
export const BOARD_FORM = "board-form";

/** The runbook (and system) for a LinkedIn posting applied to through Easy Apply (#71). */
export const EASY_APPLY = "linkedin-easy-apply";

export const LANDING_KINDS = ["runbook", "board-form", "linkedin-easy-apply", "login-wall", "site-warning", "unknown", "step-cap"] as const;
export type LandingKind = (typeof LANDING_KINDS)[number];

export interface LandingResult {
  kind: LandingKind;
  /** The page the pipeline read in the agent's tab. */
  url: string;
  /** apply: carry on with the runbook on this page. next-job: leave the job (its tab open) and ask next_application. */
  next: "apply" | "next-job";
  state: "applying" | "needs-you" | "released" | "skipped";
  /** The job's system and apply URL from now on; null when it is not applied to here. */
  system: string | null;
  applyUrl: string | null;
  /** The job board the page is on, if any. */
  site: Site | null;
  runbook: Runbook | null;
  detail: string;
}

/** A login, sign-in or checkpoint page, by URL. */
const LOGIN_URL = /\/(login|signin|sign-in|uas|checkpoint|challenge|auth|authwall|account\/login)\b|^https?:\/\/(login|secure|auth)\./i;
/** A password field: a login wall wherever it is. */
const PASSWORD_FIELD = /<input\b[^>]*\btype\s*=\s*["']?password\b/i;
/** An application form: a form with a file upload, or a form on an apply page. */
const FILE_FIELD = /<input\b[^>]*\btype\s*=\s*["']?file\b/i;
const APPLY_PATH = /\/(apply|bewerb|bewerbung|application)\b/i;
/** LinkedIn's link to the company's own application page, by its label. */
const COMPANY_LINK = /apply[^<>"]{0,60}(on\s+)?company('s)?\s+(web)?site|unternehmenswebsite|website\s+des\s+unternehmens/i;
/** LinkedIn's Easy Apply button, by its label. */
const EASY_APPLY_BUTTON = /easy\s*apply|einfach\s+bewerben/i;
/** A LinkedIn posting's own page, /jobs/view/{id}/ (under a configured origin's prefix in tests). */
const LINKEDIN_POSTING_PATH = /^(.*\/jobs\/view\/[^/]+)(\/|$)/;
/** The Easy Apply flow or its success page under a posting. */
const LINKEDIN_APPLY_PATH = /\/jobs\/view\/[^/]+\/(apply|post-apply)(\/|$)/;
/** LinkedIn telling the browser it looks automated: an unusual-activity notice or a security check. */
const LINKEDIN_WARNING = /unusual\s+activity|ungewöhnliche\s+aktivität|quick\s+security\s+check|kurze\s+sicherheitsüberprüfung/i;
/** Job states in which another job already stands for an application page. */
const TAKEN = new Set(["released", "queued", "applying", "needs-you", "submitted"]);

/**
 * Reads the page open in the agent's tab and decides how the job it holds is applied to.
 * Refused when the job has no pending landing, or the page is still the posting itself.
 */
export async function classifyLanding(store: RunStore, deps: ApplyingDeps, agent: string, jobId: string): Promise<LandingResult> {
  const app = held(store, agent, jobId);
  if (app.landing?.status !== "pending") {
    throw new ApplyingError(
      app.landing
        ? `Job ${jobId}'s landing was already classified (${app.landing.kind ?? "?"} at ${app.landing.url ?? "?"}); carry on with its runbook.`
        : `Job ${jobId} applies on ${app.system} with its runbook; there is no landing to classify.`,
    );
  }
  const browser = deps.browser;
  if (!browser) throw new ApplyingError("The browser proxy is not configured (AUTOPILOT_BROWSER_UPSTREAM), so the page cannot be read.");
  let page: { url: string; html: string };
  try {
    page = await capturePage(browser);
  } catch (error) {
    if (error instanceof AccountsError) throw new ApplyingError(error.message);
    throw error;
  }
  if (!URL.canParse(page.url) || !/^https?:$/.test(new URL(page.url).protocol)) {
    throw new ApplyingError(`The browser shows ${page.url}, not a web page: open job ${jobId}'s apply URL and follow its apply button first.`);
  }
  const url = page.url;
  const html = page.html;
  const site = siteOfUrl(url, deps.sites?.origins);
  // The page read counts as a step of following the apply button, under LANDING_STEP_CAP;
  // the runbook's step cap then counts from it.
  const stepsBefore = app.steps.length;
  const steps = store.transaction(() => {
    held(store, agent, jobId);
    return store.applications.addStep(jobId, url, "landing (classify_landing)").steps.length;
  });
  const login = LOGIN_URL.test(url) || PASSWORD_FIELD.test(html);
  const form = /<form\b/i.test(html) && (FILE_FIELD.test(html) || APPLY_PATH.test(new URL(url).pathname));
  const onPosting = samePage(url, app.applyUrl) && !form;
  const ctx: Ctx = { store, deps, agent, app, url, site, stepsBefore };
  if (steps > LANDING_STEP_CAP) {
    return flag(ctx, "step-cap", "step-cap", `step cap ${LANDING_STEP_CAP} exceeded following the apply button: page ${steps} at ${url}`);
  }

  if (site === "linkedin") {
    if (login) return loginWall(ctx);
    if (LINKEDIN_WARNING.test(html)) return siteWarning(ctx, "linkedin");
    if (COMPANY_LINK.test(html)) {
      throw new ApplyingError(
        "This LinkedIn page links to the company's own application page, which is preferred: click that link (Apply on company website), then call classify_landing on the page it opens. Easy Apply is used only when it is the only way to apply.",
      );
    }
    const posting = LINKEDIN_POSTING_PATH.exec(new URL(url).pathname);
    if (!posting) {
      throw new ApplyingError(
        `${url} is not a LinkedIn posting's own page: open the posting at its /jobs/view/{id}/ page (not in a search or collection view) and call classify_landing there, before clicking anything.`,
      );
    }
    if (LINKEDIN_APPLY_PATH.test(new URL(url).pathname)) {
      throw new ApplyingError("The Easy Apply modal is already open: close it, then call classify_landing on the posting's own page before clicking Easy Apply.");
    }
    if (EASY_APPLY_BUTTON.test(html)) return easyApply(ctx, `${new URL(url).origin}${posting[1] ?? ""}/`);
    return flag(ctx, "unknown", "unknown-page", `the LinkedIn posting at ${url} offers no way to apply the autopilot knows (no Easy Apply, no company link); apply by hand`);
  }

  const runbook = runbookForUrl(deps.applying, url);
  if (runbook) return onRunbook(ctx, runbook);

  // A job board's login is the user's own account: never logged into. A company portal's
  // sign-in is where the candidate account is made with the dedicated address (get_account,
  // fill_password, get_verification), so it is applied to with the generic runbook.
  if (login && site !== null) return loginWall(ctx);
  if (login) return onRunbook(ctx, mustGeneric(ctx), true);
  if (onPosting) {
    throw new ApplyingError(
      `The browser still shows the posting (${url}): click its apply button, follow it to the page it opens (a company page, an ATS or the board's own form), then call classify_landing again. If it has no apply button, flag the job.`,
    );
  }
  if (site !== null && form) return boardForm(ctx, site);
  // An application form no runbook covers: applied to with the generic runbook (#107),
  // which flags whatever it cannot do.
  const generic = form ? loadRunbook(deps.applying.runbooksDir, GENERIC) : undefined;
  if (generic) return onRunbook(ctx, generic);
  // A page without a form is usually a step on the way (the employer's own job page, a
  // board's "continue to the company" page, a careers portal): the agent follows it
  // further, under the landing step cap, and flags the job only when the page offers no
  // way on (#108).
  throw new ApplyingError(noFormYet(url, "classify_landing", "flag the job with kind unknown-page"));
}

/**
 * What an application page found in selection is (#108), from its URL and HTML, by the
 * same rules classify_landing uses; null when the page has no application form yet. A
 * login wall counts as found: it is where the job is applied to, and applying flags it.
 */
export function applicationPageKind(deps: ApplyingDeps, url: string, html: string): "runbook" | "board-form" | "linkedin-easy-apply" | "form" | "login-wall" | null {
  const site = siteOfUrl(url, deps.sites?.origins);
  const login = LOGIN_URL.test(url) || PASSWORD_FIELD.test(html);
  if (site === "linkedin") {
    if (login) return "login-wall";
    if (COMPANY_LINK.test(html)) {
      throw new ApplyingError(
        "This LinkedIn posting links to the company's own application page, which is preferred: follow that link (Apply on company website) and record the page it leads to. Easy Apply is used only when it is the only way to apply.",
      );
    }
    return LINKEDIN_POSTING_PATH.test(new URL(url).pathname) && EASY_APPLY_BUTTON.test(html) ? "linkedin-easy-apply" : null;
  }
  if (runbookForUrl(deps.applying, url)) return "runbook";
  // A company portal's sign-in is applied to with the generic runbook, which makes the account.
  if (login) return site !== null ? "login-wall" : "form";
  const form = /<form\b/i.test(html) && (FILE_FIELD.test(html) || APPLY_PATH.test(new URL(url).pathname));
  if (!form) return null;
  return site !== null ? "board-form" : "form";
}

/** What the agent does on a page that has no application form yet (#108). */
export function noFormYet(url: string, again: string, giveUp: string): string {
  return (
    `${url} has no application form yet. Look for the way on and follow it: an apply or "Bewerben" button or link, a ` +
    `"continue to the company website" link, or this job in a careers portal's list (search it by title). Then call ` +
    `${again} on the page it opens. If a CAPTCHA or security check hides the way on, never solve it: search the ` +
    `employer's own careers site for the same job title instead. Only when the page offers no way to apply (an e-mail ` +
    `address only, or the job is gone) ${giveUp} and say what the page offers.`
  );
}

interface Ctx {
  store: RunStore;
  deps: ApplyingDeps;
  agent: string;
  app: Application;
  url: string;
  site: Site | null;
  /** Pages recorded before the page read. */
  stepsBefore: number;
}

function result(ctx: Ctx, kind: LandingKind, fields: Partial<LandingResult> & Pick<LandingResult, "next" | "state" | "detail">): LandingResult {
  return { kind, url: ctx.url, system: null, applyUrl: null, site: ctx.site, runbook: null, ...fields };
}

function classified(ctx: Ctx, kind: LandingKind, detail: string): void {
  ctx.store.applications.setLanding(ctx.app.jobId, {
    status: "classified",
    from: ctx.app.landing?.from ?? ctx.app.applyUrl,
    kind,
    url: ctx.url,
    detail,
    steps: ctx.stepsBefore,
  });
}

/** The job goes to the user with the page's URL. */
function flag(ctx: Ctx, kind: LandingKind, flagKind: FlagKind, detail: string): LandingResult {
  ctx.store.transaction(() => {
    held(ctx.store, ctx.agent, ctx.app.jobId);
    classified(ctx, kind, detail);
    markNeedsYou(ctx.store, ctx.deps, ctx.app.jobId, { kind: flagKind, detail, url: ctx.url, screenshot: null });
  });
  return result(ctx, kind, { next: "next-job", state: "needs-you", detail });
}

/** The generic runbook, which a company portal's sign-in page is applied to with. */
function mustGeneric(ctx: Ctx): Runbook {
  const generic = loadRunbook(ctx.deps.applying.runbooksDir, GENERIC);
  if (!generic) throw new ApplyingError(`There is no ${GENERIC} runbook in ${ctx.deps.applying.runbooksDir}.`);
  return generic;
}

/** A job board's login wall: never logged into, and the board stops for the night (#26). */
function loginWall(ctx: Ctx): LandingResult {
  let detail = `the apply button led to a login page (${ctx.url}); logging in is never automated, apply by hand`;
  if (ctx.site !== null && ctx.deps.sites) {
    const stop = ctx.deps.sites.limits.report(loadPipelineConfig(ctx.deps.sites.configPath), ctx.site, "login", `login wall when applying: ${ctx.url}`);
    detail += `; ${ctx.site} is stopped for the night of ${stop.site.night}`;
  }
  return flag(ctx, "login-wall", "login", detail);
}

/** An ATS or company page with a runbook: the job moves to that system, unless the page is closed or another job applies there. */
function onRunbook(ctx: Ctx, runbook: Runbook, signIn = false): LandingResult {
  const { store, app, url } = ctx;
  const query = new URL(url).searchParams;
  const marker = Object.entries(runbook.closed.redirectQuery).find(([k, v]) => query.get(k) === v);
  if (marker) {
    const detail = `posting closed: the apply button led to ${runbook.system}'s closed-posting page (${marker[0]}=${marker[1]})`;
    return skip(ctx, runbook, detail);
  }
  // On a company portal the path alone is no posting: every Siemens job signs in at
  // /ApplicationMethods with the job in the query, and every Taleo job at one flow.jsf.
  const portal = runbook.system === GENERIC;
  const sharedPage = portal && (signIn || new URL(url).pathname.endsWith(".jsf")) && !namesPosting(url);
  const twin = sharedPage ? undefined : sameApplication(store, ctx.deps, app.jobId, url, portal);
  if (twin) {
    const detail = `the apply button led to ${url}, the application page of job ${twin.id} (${twin.state}); one application per posting`;
    return skip(ctx, runbook, detail);
  }
  const detail = `the apply button led to ${url}, a ${runbook.system} page: applied to there with the ${runbook.system} runbook`;
  store.transaction(() => {
    held(store, ctx.agent, app.jobId);
    store.applications.switchApplication(app.jobId, runbook.system, url);
    classified(ctx, "runbook", detail);
  });
  return result(ctx, "runbook", { next: "apply", state: "applying", system: runbook.system, applyUrl: url, runbook, detail });
}

function skip(ctx: Ctx, runbook: Runbook, detail: string): LandingResult {
  ctx.store.transaction(() => {
    held(ctx.store, ctx.agent, ctx.app.jobId);
    classified(ctx, "runbook", detail);
    ctx.store.jobs.moveJob(ctx.app.jobId, "skipped", detail);
  });
  return result(ctx, "runbook", { next: "next-job", state: "skipped", system: runbook.system, detail });
}

/**
 * The board's own application form: applied to with the generic board-form runbook,
 * under the board's cap. While the board is stopped or its cap is used up, the job goes
 * back to released and waits for the next night (next_application lists it as deferred).
 */
function boardForm(ctx: Ctx, site: Site): LandingResult {
  return onBoard(ctx, site, BOARD_FORM, "board-form", ctx.url, `${site}'s own form`);
}

/**
 * A LinkedIn posting whose only way to apply is Easy Apply (#71): applied to there with the
 * linkedin-easy-apply runbook, on the posting's own page, under LinkedIn's nightly cap
 * and pacing. A posting another job of the run already stands for is skipped.
 */
function easyApply(ctx: Ctx, postingUrl: string): LandingResult {
  const twin = sameApplication(ctx.store, ctx.deps, ctx.app.jobId, postingUrl);
  if (twin) {
    const detail = `the apply button led to the LinkedIn posting ${postingUrl}, which job ${twin.id} (${twin.state}) stands for; one application per posting`;
    ctx.store.transaction(() => {
      held(ctx.store, ctx.agent, ctx.app.jobId);
      classified(ctx, "linkedin-easy-apply", detail);
      ctx.store.jobs.moveJob(ctx.app.jobId, "skipped", detail);
    });
    return result(ctx, "linkedin-easy-apply", { next: "next-job", state: "skipped", detail });
  }
  return onBoard(ctx, "linkedin", EASY_APPLY, "linkedin-easy-apply", postingUrl, "LinkedIn's Easy Apply");
}

/**
 * An application on a job board itself (its own form, or LinkedIn's Easy Apply): the job
 * switches to `system`'s runbook at `applyUrl`, counted against the board's nightly cap at
 * ready_to_submit. While the board is stopped or at its cap the job goes back to released
 * and waits for the next night (next_application lists it as deferred).
 */
function onBoard(ctx: Ctx, site: Site, system: string, kind: LandingKind, applyUrl: string, what: string): LandingResult {
  const { store, deps, app, url } = ctx;
  const runbook = loadRunbook(deps.applying.runbooksDir, system);
  if (!runbook) return flag(ctx, kind, "unknown-page", `the apply button led to ${what} at ${url}, and there is no ${system} runbook; apply by hand`);
  let heldBack: string | null = deps.sites ? null : `the board caps are not configured, so nothing is applied to on ${site}`;
  if (deps.sites) {
    const view = deps.sites.limits.view(loadPipelineConfig(deps.sites.configPath), site);
    if (view.stopped) heldBack = `${site} is stopped for the night of ${view.night} after a ${view.stopped.kind}`;
    else if (view.applications.remaining !== null && view.applications.remaining <= 0) {
      heldBack = `${site} application cap reached: ${view.applications.used} of ${view.applications.cap ?? 0} on the night of ${view.night}`;
    }
  }
  if (heldBack !== null) {
    const detail = `the apply button led to ${what} (${url}), but ${heldBack}; the job waits, released, for the next night`;
    store.transaction(() => {
      held(store, ctx.agent, app.jobId);
      classified(ctx, kind, detail);
      store.jobs.moveJob(app.jobId, "released", detail);
    });
    return result(ctx, kind, { next: "next-job", state: "released", detail });
  }
  const detail = `the apply button led to ${what} (${url}): applied to there with the ${system} runbook, counted against ${site}'s nightly cap at ready_to_submit`;
  store.transaction(() => {
    held(store, ctx.agent, app.jobId);
    store.applications.switchApplication(app.jobId, system, applyUrl);
    classified(ctx, kind, detail);
  });
  return result(ctx, kind, { next: "apply", state: "applying", system, applyUrl, runbook, detail });
}

/** The board showed that it is watching (an unusual-activity notice, a security check): it stops for the night, and the job goes to the user. */
function siteWarning(ctx: Ctx, site: Site): LandingResult {
  let detail = `${site} showed an unusual-activity notice or a security check at ${ctx.url}; never solved by the autopilot`;
  if (ctx.deps.sites) {
    const stop = ctx.deps.sites.limits.report(loadPipelineConfig(ctx.deps.sites.configPath), site, "warning", `unusual activity when applying: ${ctx.url}`);
    detail += `; ${site} is stopped for the night of ${stop.site.night}`;
  }
  return flag(ctx, "site-warning", "captcha", detail);
}

/**
 * The job applied to through Easy Apply right now, for the browser proxy's guard (#71):
 * the applying job whose landing classify_landing classified as linkedin-easy-apply, its
 * posting page, its staged files and whether Submit was cleared. Null otherwise.
 */
export function easyApplyHold(store: RunStore, stagingDir: string): EasyApplyHold | null {
  const app = store.applications.applyingNow();
  if (!app || app.system !== EASY_APPLY || app.landing?.status !== "classified" || app.landing.kind !== "linkedin-easy-apply") return null;
  const staging = readStaging({ stagingDir }, app.jobId);
  const uploads = staging ? [...staging.documents.map((d) => d.path), staging.anlagen.path] : [];
  return { postingUrl: app.applyUrl, uploads, submitCleared: app.submitClickedAt !== null };
}

/**
 * The runbook whose hosts cover `url`, or whose configured origin (AUTOPILOT_{SYSTEM}_BOARDS,
 * the mock site in tests) it is under. The board-form runbook covers no host, and a
 * runbook named after a job board is never used: a board's own form gets board-form.
 */
export function runbookForUrl(config: ApplyingConfig, url: string): Runbook | undefined {
  const u = new URL(url);
  let files: string[];
  try {
    files = readdirSync(config.runbooksDir).filter((f) => f.endsWith(".yml")).sort();
  } catch {
    return undefined;
  }
  for (const file of files) {
    const system = file.slice(0, -".yml".length);
    if (system === BOARD_FORM || system === EASY_APPLY || system === GENERIC || (SITES as readonly string[]).includes(system)) continue;
    const runbook = loadRunbook(config.runbooksDir, system);
    if (!runbook) continue;
    if (coversHost(runbook, u.host) || underOrigin(config.origins[system], u)) return runbook;
  }
  return undefined;
}

function underOrigin(origin: string | undefined, u: URL): boolean {
  if (!origin || !URL.canParse(origin)) return false;
  const o = new URL(origin);
  const prefix = o.pathname.replace(/\/+$/, "");
  return u.host === o.host && (prefix === "" || u.pathname === prefix || u.pathname.startsWith(`${prefix}/`));
}

/**
 * Another job of the run that already stands for the application page `url`: one of
 * its postings links there (as #26 merges a posting's company link), or its own landing
 * was switched there. Only a job that is or will be applied to, or was, counts. On a
 * company portal (`portal`) the posting numbers in the query have to match too.
 */
function sameApplication(store: RunStore, deps: ApplyingDeps, jobId: string, url: string, portal = false): Job | undefined {
  const same = (page: string): boolean => samePage(page, url) && (!portal || samePostingIds(page, url));
  const config = deps.applying;
  const origins = deps.sites?.origins ?? {};
  const run = store.lookup.runningIn("applying");
  for (const job of store.jobs.inRun(run.id)) {
    if (job.id === jobId || !TAKEN.has(job.state)) continue;
    const other = store.applications.application(job.id);
    if (other && same(other.applyUrl)) return job;
    for (const s of job.sources) {
      const rb = findRunbook(config.runbooksDir, s.source, s.applyUrl);
      const board = siteOfUrl(s.applyUrl, origins);
      const page = rb ? rewrite(config, rb, s.applyUrl) : board ? withOrigin(board, s.applyUrl, origins) : s.applyUrl;
      if (same(page)) return job;
    }
  }
  return undefined;
}

/** Whether two URLs are the same page: host and path, without query, fragment or trailing slash. */
function samePage(a: string, b: string): boolean {
  if (!URL.canParse(a) || !URL.canParse(b)) return false;
  const key = (s: string): string => {
    const u = new URL(s);
    return `${u.host.toLowerCase()}${u.pathname.replace(/\/+$/, "")}`;
  };
  return key(a) === key(b);
}

