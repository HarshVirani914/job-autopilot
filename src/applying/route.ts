// Routes (#108): before a job found on a job board is tailored, the browser agent follows
// it to the employer's application form. On the way it may read the employer's own job
// description, which then replaces the board's text for tailoring. A job without a way to
// apply the autopilot can use is skipped and the next best job takes its place, so the
// batch is made of jobs that can be applied to, and the user gets flags only for real
// blockers (a CAPTCHA, a login, a question without an answer).
//
// select_jobs puts the top jobs that need a route in pending; next_route hands them out
// best first and tops the batch up from the spares; record_route records the page on
// screen (read by the pipeline through the agent's browser session, as classify_landing
// does): a job description, the application page, or none.

import { htmlToText } from "../discovery/text.ts";
import { rankJobs, selectJobs } from "../discovery/selection.ts";
import { AccountsError } from "../accounts/vault.ts";
import { StateError, type Job, type Route, type RunStore } from "../pipeline/store.ts";
import { capturePage, needsRoute, target, type ApplyingDeps } from "./apply.ts";
import { applicationPageKind, noFormYet } from "./landing.ts";
import { ApplyingError } from "./runbook.ts";

/** The shortest page text taken for a job description; anything shorter is a teaser or a menu. */
const MIN_DESCRIPTION = 400;
/** The longest job description stored; the rest of a page is navigation and footer. */
const MAX_DESCRIPTION = 30_000;

export interface NextRoute {
  /** The job to follow to its application page; null when selection has none left. */
  job: { id: string; title: string | null; company: string | null; location: string | null; score: number | null; postingUrl: string; description: "read" | null } | null;
  /** True when the batch is complete: call complete_phase selection. */
  done: boolean;
  selected: number;
  limit: number;
  pending: number;
  detail: string;
}

/** The selection limit's predicate: whether a job has to be routed first. */
export function routeNeeded(deps: ApplyingDeps): (job: Job) => boolean {
  return (job) => needsRoute(deps, job);
}

/** The jobs of the open run whose route is pending, best first. */
function pendingJobs(store: RunStore): Job[] {
  const run = store.lookup.runningIn("selection");
  return rankJobs(store.jobs.inRun(run.id).filter((j) => j.state === "discovered" && store.applications.route(j.id)?.status === "pending"));
}

/** How many routes of the open run are still pending. */
export function routesPending(store: RunStore): number {
  return pendingJobs(store).length;
}

/**
 * The next job to route: the best pending one, after topping the batch up (a job routed
 * to none left room). With none pending the batch is complete.
 */
export function nextRoute(store: RunStore, deps: ApplyingDeps, limit: number, routing: boolean): NextRoute {
  store.lookup.runningIn("selection");
  selectJobs(store, limit, routing ? routeNeeded(deps) : undefined);
  const pending = pendingJobs(store);
  const selected = store.jobs.selectedCount();
  const job = pending[0];
  if (!job) {
    return {
      job: null,
      done: true,
      selected,
      limit,
      pending: 0,
      detail: `Selection is complete: ${selected} of ${limit} jobs selected. Call complete_phase selection.`,
    };
  }
  const posting = store.postings.posting(job.id);
  return {
    job: {
      id: job.id,
      title: job.title,
      company: job.company,
      location: job.location,
      score: job.score,
      postingUrl: target(deps, job).applyUrl || (posting?.applyUrl ?? ""),
      description: store.applications.route(job.id)?.description ? "read" : null,
    },
    done: false,
    selected,
    limit,
    pending: pending.length,
    detail:
      "Open postingUrl in a new tab and follow it to the application form: the apply button, the employer's own job page, a careers portal (search the title), until a form or the start of one (an ATS's Apply page) is on screen. Call record_route with outcome page on the employer's job description, found on the application page, none when there is no way to apply.",
  };
}

export interface RouteRecord {
  jobId: string;
  status: Route["status"];
  url: string | null;
  kind: string | null;
  descriptionChars: number | null;
  detail: string;
}

/**
 * Records what the agent's tab shows for a pending route.
 * - page: the employer's job description; kept for tailoring.
 * - found: the application page; the job is selected and applied to there.
 * - none: no way to apply the autopilot can use (`detail` says why); the job is skipped.
 */
export async function recordRoute(
  store: RunStore,
  deps: ApplyingDeps,
  input: { jobId: string; outcome: "page" | "found" | "none"; detail?: string | undefined },
): Promise<RouteRecord> {
  store.lookup.runningIn("selection");
  const route = store.applications.route(input.jobId);
  if (store.jobs.jobState(input.jobId) !== "discovered" || route?.status !== "pending") {
    throw new StateError(`Job ${input.jobId} has no pending route${route ? ` (it is ${route.status})` : ""}; ask next_route for the job to follow.`);
  }
  if (input.outcome === "none") {
    const detail = input.detail?.trim();
    if (!detail) throw new ApplyingError("Say in detail why there is no way to apply (what the pages offered).");
    store.transaction(() => {
      store.applications.setRoute(input.jobId, { status: "none", detail });
      store.jobs.moveJob(input.jobId, "skipped", `no application found: ${detail}`);
    });
    return { jobId: input.jobId, status: "none", url: null, kind: null, descriptionChars: null, detail: "Skipped; ask next_route for the next job." };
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
    throw new ApplyingError(`The browser shows ${page.url}, not a web page: open the job's posting first.`);
  }
  if (input.outcome === "page") {
    const text = htmlToText(page.html);
    if (text.length < MIN_DESCRIPTION) {
      throw new ApplyingError(`${page.url} shows only ${text.length} characters of text, not a job description; record the page that describes the job.`);
    }
    const description = text.slice(0, MAX_DESCRIPTION);
    store.applications.setRoute(input.jobId, { status: "pending", description });
    return {
      jobId: input.jobId,
      status: "pending",
      url: page.url,
      kind: null,
      descriptionChars: description.length,
      detail: "Job description kept for tailoring. Go on to the application form and record it with outcome found.",
    };
  }
  const kind = applicationPageKind(deps, page.url, page.html);
  if (kind === null) throw new ApplyingError(noFormYet(page.url, "record_route with outcome found", "call record_route with outcome none"));
  store.transaction(() => {
    store.applications.setRoute(input.jobId, { status: "found", url: page.url, kind });
    store.jobs.moveJob(input.jobId, "selected", `selection: application page found at ${page.url} (${kind})`);
  });
  return {
    jobId: input.jobId,
    status: "found",
    url: page.url,
    kind,
    descriptionChars: store.applications.route(input.jobId)?.description?.length ?? null,
    detail: "Selected; it is applied to on this page. Ask next_route for the next job.",
  };
}
