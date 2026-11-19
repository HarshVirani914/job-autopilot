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
// - LinkedIn: nothing is applied to there, so a posting that can only be applied to with
//   Easy Apply goes to Harsh (apply-by-hand).
// - a login wall: the job goes to Harsh; on a board, the board also stops for the night.
// - anything else: the job goes to Harsh with the URL.

import { readdirSync } from "node:fs";

import { AccountsError } from "../accounts/vault.ts";
import { siteOfUrl, SITES, type Site } from "../boards/sites.ts";
import { loadPipelineConfig } from "../pacing/config.ts";
import type { Application, Job, RunStore } from "../pipeline/store.ts";
import { capturePage, flagInStore, held, LANDING_STEP_CAP, rewrite, type ApplyingConfig, type ApplyingDeps, type FlagKind } from "./apply.ts";
import { ApplyingError, coversHost, findRunbook, loadRunbook, type Runbook } from "./runbook.ts";

/** The runbook for a job-board posting applied to on the board's own form. */
export const BOARD_FORM = "board-form";

export const LANDING_KINDS = ["runbook", "board-form", "linkedin-easy-apply-only", "login-wall", "unknown", "step-cap"] as const;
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
    return store.addStep(jobId, url, "landing (classify_landing)").steps.length;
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
    if (COMPANY_LINK.test(html)) {
      throw new ApplyingError(
        "This LinkedIn page links to the company's own application page: click that link (Apply on company website), then call classify_landing on the page it opens. Easy Apply is never clicked.",
      );
    }
    return flag(ctx, "linkedin-easy-apply-only", "apply-by-hand", `the only way to apply is on LinkedIn (Easy Apply) at ${url}; the autopilot never applies there, apply by hand`);
  }

  const runbook = runbookForUrl(deps.applying, url);
  if (runbook) return onRunbook(ctx, runbook);

  if (login) return loginWall(ctx);
  if (onPosting) {
    throw new ApplyingError(
      `The browser still shows the posting (${url}): click its apply button, follow it to the page it opens (a company page, an ATS or the board's own form), then call classify_landing again. If it has no apply button, flag the job.`,
    );
  }
  if (site !== null && form) return boardForm(ctx, site);
  return flag(ctx, "unknown", "unknown-page", `the apply button led to ${url}, a page the autopilot has no runbook for; apply by hand`);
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
  ctx.store.setLanding(ctx.app.jobId, {
    status: "classified",
    from: ctx.app.landing?.from ?? ctx.app.applyUrl,
    kind,
    url: ctx.url,
    detail,
    steps: ctx.stepsBefore,
  });
}

/** The job goes to Harsh with the page's URL. */
function flag(ctx: Ctx, kind: LandingKind, flagKind: FlagKind, detail: string): LandingResult {
  ctx.store.transaction(() => {
    held(ctx.store, ctx.agent, ctx.app.jobId);
    classified(ctx, kind, detail);
    flagInStore(ctx.store, ctx.deps, ctx.app.jobId, { kind: flagKind, detail, url: ctx.url, screenshot: null });
  });
  return result(ctx, kind, { next: "next-job", state: "needs-you", detail });
}

/** A login wall: never logged into. On a job board it also stops the board for the night (#26). */
function loginWall(ctx: Ctx): LandingResult {
  let detail = `the apply button led to a login page (${ctx.url}); logging in is never automated, apply by hand`;
  if (ctx.site !== null && ctx.deps.sites) {
    const stop = ctx.deps.sites.limits.report(loadPipelineConfig(ctx.deps.sites.configPath), ctx.site, "login", `login wall when applying: ${ctx.url}`);
    detail += `; ${ctx.site} is stopped for the night of ${stop.site.night}`;
  }
  return flag(ctx, "login-wall", "login", detail);
}

/** An ATS or company page with a runbook: the job moves to that system, unless the page is closed or another job applies there. */
function onRunbook(ctx: Ctx, runbook: Runbook): LandingResult {
  const { store, app, url } = ctx;
  const query = new URL(url).searchParams;
  const marker = Object.entries(runbook.closed.redirectQuery).find(([k, v]) => query.get(k) === v);
  if (marker) {
    const detail = `posting closed: the apply button led to ${runbook.system}'s closed-posting page (${marker[0]}=${marker[1]})`;
    return skip(ctx, runbook, detail);
  }
  const twin = sameApplication(store, ctx.deps.applying, app.jobId, url);
  if (twin) {
    const detail = `the apply button led to ${url}, the application page of job ${twin.id} (${twin.state}); one application per posting`;
    return skip(ctx, runbook, detail);
  }
  const detail = `the apply button led to ${url}, a ${runbook.system} page: applied to there with the ${runbook.system} runbook`;
  store.transaction(() => {
    held(store, ctx.agent, app.jobId);
    store.switchApplication(app.jobId, runbook.system, url);
    classified(ctx, "runbook", detail);
  });
  return result(ctx, "runbook", { next: "apply", state: "applying", system: runbook.system, applyUrl: url, runbook, detail });
}

function skip(ctx: Ctx, runbook: Runbook, detail: string): LandingResult {
  ctx.store.transaction(() => {
    held(ctx.store, ctx.agent, ctx.app.jobId);
    classified(ctx, "runbook", detail);
    ctx.store.moveJob(ctx.app.jobId, "skipped", detail);
  });
  return result(ctx, "runbook", { next: "next-job", state: "skipped", system: runbook.system, detail });
}

/**
 * The board's own application form: applied to with the generic board-form runbook,
 * under the board's cap. While the board is stopped or its cap is used up, the job goes
 * back to released and waits for the next night (next_application lists it as deferred).
 */
function boardForm(ctx: Ctx, site: Site): LandingResult {
  const { store, deps, app, url } = ctx;
  const runbook = loadRunbook(deps.applying.runbooksDir, BOARD_FORM);
  if (!runbook) return flag(ctx, "board-form", "unknown-page", `the apply button led to ${site}'s own form at ${url}, and there is no ${BOARD_FORM} runbook; apply by hand`);
  let heldBack: string | null = deps.sites ? null : `the board caps are not configured, so nothing is applied to on ${site}`;
  if (deps.sites) {
    const view = deps.sites.limits.view(loadPipelineConfig(deps.sites.configPath), site);
    if (view.stopped) heldBack = `${site} is stopped for the night of ${view.night} after a ${view.stopped.kind}`;
    else if (view.applications.remaining !== null && view.applications.remaining <= 0) {
      heldBack = `${site} application cap reached: ${view.applications.used} of ${view.applications.cap ?? 0} on the night of ${view.night}`;
    }
  }
  if (heldBack !== null) {
    const detail = `the apply button led to ${site}'s own form (${url}), but ${heldBack}; the job waits, released, for the next night`;
    store.transaction(() => {
      held(store, ctx.agent, app.jobId);
      classified(ctx, "board-form", detail);
      store.moveJob(app.jobId, "released", detail);
    });
    return result(ctx, "board-form", { next: "next-job", state: "released", detail });
  }
  const detail = `the apply button led to ${site}'s own form (${url}): applied to there with the ${BOARD_FORM} runbook, counted against ${site}'s nightly cap at ready_to_submit`;
  store.transaction(() => {
    held(store, ctx.agent, app.jobId);
    store.switchApplication(app.jobId, BOARD_FORM, url);
    classified(ctx, "board-form", detail);
  });
  return result(ctx, "board-form", { next: "apply", state: "applying", system: BOARD_FORM, applyUrl: url, runbook, detail });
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
    if (system === BOARD_FORM || (SITES as readonly string[]).includes(system)) continue;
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
 * was switched there. Only a job that is or will be applied to, or was, counts.
 */
function sameApplication(store: RunStore, config: ApplyingConfig, jobId: string, url: string): Job | undefined {
  const run = store.runningRunIn("applying");
  for (const job of store.jobs(run.id)) {
    if (job.id === jobId || !TAKEN.has(job.state)) continue;
    const other = store.application(job.id);
    if (other && samePage(other.applyUrl, url)) return job;
    for (const s of job.sources) {
      const rb = findRunbook(config.runbooksDir, s.source, s.applyUrl);
      if (samePage(rb ? rewrite(config, rb, s.applyUrl) : s.applyUrl, url)) return job;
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

