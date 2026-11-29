// Where a job is applied to and whether it can start tonight: pure decisions over a job,
// the route and landing recorded for it and the board caps. No store is read here, so the
// routing is tested with plain values (#133).

import { isLinkedInUrl, siteOfUrl, withOrigin } from "../boards/sites.ts";
import { loadPipelineConfig, SITES, type Site } from "../pacing/config.ts";
import type { Application, Job, Landing, Route } from "../pipeline/store.ts";
import type { ApplyingConfig, ApplyingDeps } from "./apply.ts";
import { coversHost, findRunbook, type Runbook } from "./runbook.ts";

/** What routing needs of the applying deps. */
export type RoutingDeps = Pick<ApplyingDeps, "applying" | "sites">;

/** The system a job is applied on and the URL it starts from. */
export interface Target {
  system: string;
  applyUrl: string;
}

/**
 * The system and apply URL of a job: its first source with a runbook (by the source's
 * name, or by its apply URL's host, so a registry posting that applies on Workday gets
 * Workday's, and a job-board posting that links to a company's Greenhouse page gets
 * Greenhouse's), else its first source. A page on LinkedIn is never a target while the
 * job has any other (the employer's channel, or another board, comes first); with none,
 * the job's system is linkedin, and its posting's landing is classified on screen (#71).
 */
export function target(deps: RoutingDeps, job: Job, route?: Route): Target {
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
export function awaitsLanding(app: Application): boolean {
  return app.applyUrl !== "" && (LANDING_SYSTEMS as readonly string[]).includes(app.system);
}

/**
 * Whether a job has to be followed to its application page before it is tailored (#108):
 * its target is a job-board posting whose apply button decides where it is applied to.
 */
export function needsRoute(deps: RoutingDeps, job: Job): boolean {
  const t = target(deps, job);
  return t.applyUrl !== "" && (LANDING_SYSTEMS as readonly string[]).includes(t.system);
}

/** The systems target() gives a job-board posting whose apply button has to be followed. */
const LANDING_SYSTEMS = ["linkedin", "xing", "stepstone", "indeed", "unknown"] as const;

/** The job board a target applies on, when it is one of the boards under nightly caps. */
export function boardOf(deps: RoutingDeps, t: Target): Site | null {
  if ((SITES as readonly string[]).includes(t.system)) return t.system as Site;
  return siteOfUrl(t.applyUrl, deps.sites?.origins);
}

/**
 * Where a released job would be applied to and whether it can start tonight. The one place
 * both questions are asked together: next_application claims by it, and what keeps phase
 * applying open counts by it, so the two cannot disagree on what is waiting.
 */
export function deferral(
  deps: RoutingDeps,
  job: Job,
  route: Route | null | undefined,
  landing: Landing | null,
): { target: Target; reason: { site: Site; reason: string } | null } {
  const t = target(deps, job, route ?? undefined);
  return { target: t, reason: boardUnavailable(deps, t, landing) };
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
  deps: RoutingDeps,
  t: Target,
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
