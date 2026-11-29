// Handing a released job to an agent: the next application with its staged documents, resolved
// personal fields and runbook, the posting-still-open check, and opening its tab. apply.ts re-exports these.

import { loadApplicationDetails, PERSONAL_FIELDS, personalField, type FormLang, type RoleType } from "../answers/personal.ts";
import { DocumentsError } from "../documents/config.ts";
import { stageDocuments } from "../documents/staging.ts";
import { StateError, type Application, type Job, type RunStore } from "../pipeline/store.ts";
import { applyingUpstreamWait } from "../pipeline/upstream.ts";
import { findJobTab } from "../review/handoff.ts";
import { markNeedsYou } from "./transitions.ts";
import { checkOpen, type OpenCheck } from "./open-check.ts";
import { agentSignsIn, namesPosting, type SignInContext } from "./portal.ts";
import { awaitsLanding, deferral, needsRoute, rewrite, target } from "./routing.ts";
import { findRunbook, GENERIC, loadRunbook } from "./runbook.ts";
import { type ApplyingDeps, type PersonalAnswer, type NextApplication, mustRunbook } from "./apply.ts";

/**
 * What keeps phase applying open: jobs an agent still holds (applying), and released jobs
 * next_application would hand out now, that is all but those waiting for a job board's next
 * night (stopped, or at its cap). Counting the held ones keeps a run from finishing with
 * released jobs never tried behind one the agent left applying.
 */
export function unfinishedApplying(store: RunStore, deps: ApplyingDeps): { applying: string[]; released: string[] } {
  const run = store.latestRun();
  if (!run) return { applying: [], released: [] };
  const jobs = store.jobs.inRun(run.id);
  const released = jobs
    .filter((job) => job.state === "released")
    .filter((job) => deferral(deps, job, store.applications.route(job.id), store.applications.application(job.id)?.landing ?? null).reason === null)
    .map((job) => job.id);
  return { applying: jobs.filter((job) => job.state === "applying").map((job) => job.id), released };
}

/** Hands the agent its next job (or the reason there is none). Reads the profile first so a missing application_details refuses the call before any job is claimed. */
export async function nextApplication(store: RunStore, deps: ApplyingDeps, agent: string): Promise<NextApplication> {
  store.lookup.runningIn("applying");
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
  const userTab = store.applications.heldTab();
  if (userTab) {
    return none({
      reason: "held",
      detail: `The user holds the browser tab of job ${userTab.jobId} since ${userTab.heldSince ?? "now"}; leave the browser alone until they hand it back.`,
      retryAfterSeconds: 120,
    });
  }

  const held = store.applications.heldApplication(agent);
  if (held) {
    const app = held.handoff?.mode === "refill" ? await takeSignIn(store, deps, held) : held;
    return { ...(await handOut(store, deps, details, app, true, setAside)), deferred: deferred() };
  }

  for (;;) {
    const other = store.applications.otherApplication(agent);
    if (other) {
      return none({
        reason: "busy",
        detail: `Agent ${other.agent} is applying to job ${other.jobId}; applications run one at a time in the one browser.`,
        retryAfterSeconds: 60,
      });
    }
    const claimed = store.applications.claimApplication(agent, (job) => {
      const { target: t, reason } = deferral(deps, job, store.applications.route(job.id), store.applications.application(job.id)?.landing ?? null);
      if (reason === null) return t;
      deferredById.set(job.id, { id: job.id, site: reason.site, reason: reason.reason });
      return null;
    });
    if (!claimed) return none(applyingUpstreamWait(store));
    const app = await takeSignIn(store, deps, claimed);

    let runbook = awaitsLanding(app) ? undefined : loadRunbook(deps.applying.runbooksDir, app.system);
    if (!runbook && !awaitsLanding(app)) {
      // A system no runbook covers yet: applied to with the generic runbook.
      runbook = loadRunbook(deps.applying.runbooksDir, GENERIC);
      if (runbook) store.applications.switchApplication(app.jobId, GENERIC, app.applyUrl);
    }
    if (runbook) {
      const check = await checkOpen(app.applyUrl, runbook);
      store.applications.setOpenCheck(app.jobId, check);
      if (check.status === "closed") {
        const reason = `posting closed: ${check.detail}`;
        store.jobs.moveJob(app.jobId, "skipped", reason);
        setAside.push({ id: app.jobId, state: "skipped", reason });
        continue;
      }
    } else if (awaitsLanding(app)) {
      // A job-board posting without a known target: where it is applied to is decided by what
      // its apply button opens, at classify_landing. No open check: a request from the pipeline
      // to a board could look like a bot, and the agent sees a closed posting on screen.
      store.applications.setLanding(app.jobId, { status: "pending", from: app.applyUrl, kind: null, url: null, detail: null, steps: null });
    } else {
      const reason = `no runbook for ${app.system} yet; apply by hand`;
      markNeedsYou(store, deps, app.jobId, { kind: "unknown-page", detail: reason, url: app.applyUrl, screenshot: null });
      setAside.push({ id: app.jobId, state: "needs-you", reason });
      continue;
    }
    try {
      return { ...(await handOut(store, deps, details, store.applications.application(app.jobId) ?? app, false, setAside)), deferred: deferred() };
    } catch (error) {
      if (!(error instanceof DocumentsError)) throw error;
      const reason = `staging failed: ${error.message}`;
      store.jobs.moveJob(app.jobId, "failed", reason);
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
    if (handoff.mode === "refill") store.applications.setHandoff(app.jobId, null);
    if (namesPosting(page)) {
      const system = findRunbook(deps.applying.runbooksDir, "", page)?.system ?? GENERIC;
      store.applications.switchApplication(app.jobId, system, page);
      store.applications.setLanding(app.jobId, {
        status: "classified",
        from: app.applyUrl,
        kind: "runbook",
        url: page,
        detail: `handed back at a company portal's sign-in (${page}): the agent signs in with the ${system} runbook`,
        steps: 0,
      });
    }
    return store.applications.application(app.jobId) ?? app;
  });
}

/** What the portal sign-in rules need from the deps. */
export function signInContext(deps: ApplyingDeps): SignInContext {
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
  const fm = store.drafts.draft(app.jobId)?.frontMatter ?? {};
  const roleType = typeof fm["role_type"] === "string" ? fm["role_type"] : null;
  const language = typeof fm["posting_language"] === "string" ? fm["posting_language"] : null;
  const runbook = app.landing?.status === "pending" ? null : mustRunbook(deps, app);
  const staging = await stageDocuments(store, deps.staging, app.jobId);
  // A curated document missing from the documents folder is a warning on the job, not a failure.
  store.applications.setDocumentWarnings(app.jobId, staging.warnings ?? []);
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
      folder: store.drafts.draft(app.jobId)?.app ?? null,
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
    tab: await openTab(deps, store.applications.application(app.jobId) ?? app),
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


export { needsRoute, rewrite, target };


function jobOf(store: RunStore, jobId: string): Job {
  const run = store.lookup.runningIn("applying");
  const job = store.jobs.inRun(run.id).find((j) => j.id === jobId);
  if (!job) throw new StateError(`Job ${jobId} is not in run ${run.id}.`);
  return job;
}
