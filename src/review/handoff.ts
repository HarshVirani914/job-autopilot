// The needs-you handoff: the queue of jobs that need the user, Resolve (take the job's tab over in
// Chrome), Done (hand it back so the agent finishes from the current page), remove and Stop. The review
// UI calls these; the browser proxy and next_application honour the hold they leave in the state database.

import { StateError, type Application, type Job, type Run, type RunStore } from "../pipeline/store.ts";
import { BANNER_CLEAR, BANNER_POLL, bannerScript } from "./banner.ts";
import type { Tab, TabControl } from "./tabs.ts";

export interface QueueItem {
  id: string;
  title: string | null;
  company: string | null;
  location: string | null;
  /** needs-you: waiting for the user. refilling: Resolve asked the agent to refill the form first. */
  status: "needs-you" | "refilling";
  reason: string | null;
  flag: {
    kind: string | null;
    detail: string | null;
    questions: string[];
    url: string | null;
    at: string | null;
    hasScreenshot: boolean;
  } | null;
  applyUrl: string | null;
  /** Since when the user holds the job's tab; null when they do not. */
  heldSince: string | null;
  updatedAt: string;
}

export interface Queue {
  run: Run | null;
  /** The job whose tab the user holds, if any. */
  held: string | null;
  items: QueueItem[];
}

/** A run of the new core, as far as the browser's guard needs it. */
export interface CoreRun {
  id: string;
  status: string;
  updatedAt: string;
}

/**
 * Why agents may not use the browser now, or null: the browser proxy's guard. Both pipelines
 * share the browser, so of their latest runs the one changed last says whether it is stopped:
 * otherwise a run one of them left stopped would keep the other's agent out for good.
 */
export function browserGuard(store: RunStore, coreRun: () => CoreRun | null = () => null): () => string | null {
  return () => {
    const held = store.applications.heldTab();
    if (held) {
      return `The user holds the browser (job ${held.jobId}, since ${held.heldSince ?? "now"}): do not use the browser until they hand it back; ask next_application again later.`;
    }
    const run = store.latestRun();
    const core = coreRun();
    if (core && (!run || core.updatedAt > run.updatedAt)) return core.status === "stopped" ? `Run ${core.id} is stopped: do not use the browser.` : null;
    if (run?.status === "stopped") return `Run ${run.id} is stopped${run.stopReason ? ` (${run.stopReason})` : ""}: do not use the browser.`;
    return null;
  };
}

export function queue(store: RunStore): Queue {
  const run = store.latestRun() ?? null;
  if (!run) return { run: null, held: null, items: [] };
  // First, so a hold that lapsed is cleared before the items show it.
  const held = store.applications.heldTab()?.jobId ?? null;
  const items: QueueItem[] = [];
  for (const job of store.jobs.inRun(run.id)) {
    const app = store.applications.application(job.id);
    const refilling = job.state === "released" && app?.handoff?.mode === "refill";
    if (job.state !== "needs-you" && !refilling) continue;
    items.push(item(job, app, refilling));
  }
  items.sort((a, b) => (a.updatedAt < b.updatedAt ? 1 : a.updatedAt > b.updatedAt ? -1 : 0));
  return { run, held, items };
}

function item(job: Job, app: Application | undefined, refilling: boolean): QueueItem {
  const flag = refilling ? (app?.handoff?.flag ?? null) : (app?.flag ?? null);
  const str = (v: unknown): string | null => (typeof v === "string" ? v : null);
  return {
    id: job.id,
    title: job.title,
    company: job.company,
    location: job.location,
    status: refilling ? "refilling" : "needs-you",
    reason: job.reason,
    flag: flag
      ? {
          kind: str(flag["kind"]),
          detail: str(flag["detail"]),
          questions: Array.isArray(flag["questions"]) ? flag["questions"].filter((q): q is string => typeof q === "string") : [],
          url: str(flag["url"]),
          at: str(flag["at"]),
          hasScreenshot: typeof flag["screenshot"] === "string",
        }
      : null,
    applyUrl: app?.applyUrl ?? null,
    heldSince: app?.heldSince ?? null,
    updatedAt: job.updatedAt,
  };
}

/** The saved screenshot of a job's flag, as a file path, or null. */
export function screenshotPath(store: RunStore, jobId: string): string | null {
  const flag = store.applications.application(jobId)?.flag;
  const path = flag?.["screenshot"];
  return typeof path === "string" ? path : null;
}

export interface ResolveResult {
  /**
   * live-tab: the job's tab was still open; it is in front with the banner and is the user's now.
   * refill: the tab is gone; the agent refills the form up to the blocking page, then hands it over.
   * held: the tab could not be checked (no browser reachable); the job is the user's, find it in the Chrome window.
   */
  outcome: "live-tab" | "refill" | "held";
  detail: string;
}

export async function resolve(store: RunStore, tabs: TabControl | null, jobId: string): Promise<ResolveResult> {
  // First, so a hold that lapsed is cleared before the job is read.
  const other = store.applications.heldTab();
  const { app } = needsYou(store, jobId);
  if (other && other.jobId !== jobId) throw new StateError(`You already hold the tab of job ${other.jobId}; press Done there first.`);
  if (app.heldSince) return { outcome: "live-tab", detail: "You already hold this job's tab." };
  const target = str(app.flag?.["url"]);

  if (tabs) {
    let found: { index: number } | undefined;
    try {
      found = findJobTab(await tabs.list(), app);
      if (found) {
        await tabs.select(found.index);
        const shown = await tabs.evaluate(bannerScript());
        store.applications.holdTab(jobId);
        return { outcome: "live-tab", detail: shown === "shown" ? "The job's tab is in front with the your-turn banner." : "The job's tab is in front." };
      }
    } catch {
      store.applications.holdTab(jobId);
      return { outcome: "held", detail: "The browser could not be reached to find the tab; it is yours, look for it in the Chrome window." };
    }
    store.applications.handBack(jobId, { mode: "refill", url: target, flag: app.flag, note: null }, "The user asked for a refill: the job's tab was closed");
    return { outcome: "refill", detail: "The tab is gone. The agent refills the form up to where it stopped and hands it to you with the your-turn banner (a company portal's sign-in it does itself)." };
  }
  store.applications.holdTab(jobId);
  return { outcome: "held", detail: "No browser is connected to check the tab; it is yours, look for it in the Chrome window." };
}

export interface DoneResult {
  state: "released";
  /** The page the agent continues from. */
  url: string | null;
  /** The run cannot hand the job out any more (finished, or past applying): it goes out with a later run. */
  waits: boolean;
  /**
   * Who finishes the job: this-run (the open run hands it out next), next-run (the next
   * live run, or the apply-only run Apply now, or the review UI by itself, starts; also for
   * a dry run that is over), or none (kept for older clients; no longer returned).
   */
  next: "this-run" | "next-run" | "none";
}

/** The longest note the user can give the agent with Done. */
export const NOTE_MAX = 500;

/**
 * Hands the job back. `note` is what the user asks the agent to do for it, passed on with the handoff. In a finished run the job waits for the next live run, which Apply
 * now starts.
 */
export async function done(store: RunStore, tabs: TabControl | null, jobId: string, note: string | null = null): Promise<DoneResult> {
  const text = note?.trim() ? note.trim() : null;
  if (text && text.length > NOTE_MAX) throw new StateError(`The note is ${text.length} characters; keep it to ${NOTE_MAX}.`);
  const { app } = needsYou(store, jobId);
  let url = str(app.flag?.["url"]);
  if (tabs && app.heldSince) {
    try {
      const href = (await onJobTab(tabs, app)) ? await tabs.evaluate(BANNER_CLEAR) : null;
      if (typeof href === "string" && /^https?:/.test(href)) url = href;
    } catch {
      // The banner stays up; the agent's next page removes it.
    }
  }
  store.applications.handBack(jobId, { mode: "continue", url, flag: app.flag, note: text }, "handed back by the user: continue from the current page");
  return { state: "released", url, ...afterHandBack(store) };
}

/** How remove sets the tracker row to Skipped: the tracker module (src/tracker/tracker.ts), or null when the server has no user data directory. */
export type SkipTracker = ((folder: string) => string | null) | null;

/**
 * The user removes a job they do not want applied to (the agent cannot find the posting, it
 * is gone, they applied already): a needs-you job, or one they handed back that no agent has
 * picked up yet. It ends skipped for good. In a live run whose tracker row was written,
 * the row is set to Skipped first, so a failed write leaves the job as it was.
 */
export function remove(store: RunStore, skipTracker: SkipTracker, jobId: string): { state: "skipped" } {
  const app = store.applications.application(jobId);
  const run = store.latestRun();
  const draft = store.drafts.draft(jobId);
  if (run && !run.dryRun && app?.tracker?.["status"] === "written" && draft) {
    if (!skipTracker) throw new StateError("The review server has no user data directory (AUTOPILOT_RESUMES), so the tracker cannot be set to Skipped.");
    const failure = skipTracker(`applications/${draft.app}`);
    if (failure) throw new StateError(`The job was not removed: the tracker could not be set to Skipped (${failure}).`);
  }
  store.removal.removeJob(jobId, "removed by the user in the review UI");
  return { state: "skipped" };
}

export function stop(store: RunStore): Run {
  return store.lifecycle.stopRun("stopped by the user from the review UI");
}

/** Where a job handed back just now goes: see DoneResult. */
export function afterHandBack(store: RunStore): Pick<DoneResult, "waits" | "next"> {
  const run = store.latestRun();
  const over = !run || run.status === "finished" || run.phase === "reporting";
  if (!over) return { waits: false, next: "this-run" };
  // A job handed back from a dry run that is over goes out with the next live run too
  // because handing it back is the user's go to apply to it for real.
  return { waits: true, next: "next-run" };
}

/** A needs-you job of the latest run, open or finished (a finished run's jobs can be resolved and handed back too). */
function needsYou(store: RunStore, jobId: string): { run: Run; app: Application } {
  const run = store.latestRun();
  if (!run) throw new StateError("There is no run.");
  const state = store.jobs.inRun(run.id).find((j) => j.id === jobId)?.state;
  if (state !== "needs-you") throw new StateError(`Job ${jobId} is ${state ?? "not in this run"}, not waiting for you.`);
  const app = store.applications.application(jobId);
  if (!app) throw new StateError(`Job ${jobId} was never handed out for applying.`);
  return { run, app };
}

function str(v: unknown): string | null {
  return typeof v === "string" && v !== "" ? v : null;
}

/** Whether a tab shows the job: the blocking page itself, or a page of its application. */
function matches(tabUrl: string, flagUrl: string | null, applyUrl: string): boolean {
  const bare = (u: string): string => u.replace(/#.*$/, "");
  if (flagUrl && bare(tabUrl) === bare(flagUrl)) return true;
  const base = applyUrl.replace(/[?#].*$/, "");
  return base !== "" && bare(tabUrl).startsWith(base);
}

/**
 * The tab that shows a job, if one is open: the page it was flagged or handed back on, the
 * last page the agent recorded, or a page of its application.
 */
export function findJobTab(list: readonly Tab[], app: Application): Tab | undefined {
  const bare = (u: string): string => u.replace(/#.*$/, "");
  const pages = [str(app.flag?.["url"]), app.handoff?.url ?? null, app.steps.at(-1)?.url ?? null].filter((u): u is string => !!u).map(bare);
  return (
    list.find((t) => t.current && pages.includes(bare(t.url))) ??
    list.find((t) => pages.includes(bare(t.url))) ??
    list.find((t) => t.current && matches(t.url, null, app.applyUrl)) ??
    list.find((t) => matches(t.url, null, app.applyUrl))
  );
}

/**
 * Makes the job's tab the review session's current tab, so a script runs there and not in a
 * new tab: Playwright MCP opens one for a session that has no current tab. Selects only when
 * it is not current already, so Chrome is not brought forward on every check. False when the
 * job has no open tab.
 */
async function onJobTab(tabs: TabControl, app: Application): Promise<boolean> {
  const tab = findJobTab(await tabs.list(), app);
  if (!tab) return false;
  if (!tab.current) await tabs.select(tab.index);
  return true;
}

/**
 * While the user holds a tab, checks it every `ms`: puts the banner back after a
 * navigation, and when its Continue button was pressed, hands the job back as Done does.
 * The click is read from the page, which a page script can write too, so it carries no
 * note: a note reaches the agent only from the review UI. Returns a function that stops
 * the watch.
 */
export function watchContinue(store: RunStore, tabs: TabControl, ms: number): () => void {
  let busy = false;
  const tick = async (): Promise<void> => {
    if (busy) return;
    const held = store.applications.heldTab();
    if (!held) return;
    busy = true;
    try {
      // No open tab for the job: nothing to look at (evaluating anyway would open a new tab).
      if (!(await onJobTab(tabs, held))) return;
      if ((await tabs.evaluate(BANNER_POLL)) === "continue") await done(store, tabs, held.jobId, null);
    } catch {
      // The browser is busy or gone, or the job moved on: the next tick looks again.
    } finally {
      busy = false;
    }
  };
  const timer = setInterval(() => void tick(), ms);
  timer.unref();
  return () => clearInterval(timer);
}
