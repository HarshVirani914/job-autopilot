// The Submit gate: clearing a job to click Submit once, and recording the proof of a submission.
// apply.ts re-exports these.

import { AccountsError } from "../accounts/vault.ts";
import { onPosting } from "../boards/guard.ts";
import { readStaging } from "../documents/staging.ts";
import { loadPipelineConfig } from "../pacing/config.ts";
import { type Application, type RunStore } from "../pipeline/store.ts";
import { decodePng, held, markSubmitted, type SubmissionInput, type SubmissionResult } from "./transitions.ts";
import { boardOf } from "./routing.ts";
import { ApplyingError, coversHost, describeSuccess, isSuccess, type Runbook, type SuccessBy } from "./runbook.ts";
import { escapeHtml } from "../util/html.ts";
import { type ApplyingDeps, mustRunbook } from "./apply.ts";

/** The decision to click Submit: whether to click, and whether this is a dry run. */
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
  // Easy Apply: the review step must show the job's own tailored CV, never one
  // LinkedIn keeps from an earlier application. Checked before anything is counted.
  if (runbook.system === EASY_APPLY_SYSTEM && !before.submitClickedAt) await checkEasyApplyReview(deps, before);
  const run = store.lookup.runningIn("applying");
  const site = boardOf(deps, before);
  if (site !== null && !before.submitClickedAt && !run.dryRun) {
    if (!deps.sites) throw new ApplyingError(`The board caps are not configured, so nothing is applied to on ${site}.`);
    deps.sites.limits.use(loadPipelineConfig(deps.sites.configPath), site, "apply");
  }
  return store.transaction(() => {
    const app = held(store, agent, jobId);
    const run = store.lookup.runningIn("applying");
    if (app.submitClickedAt) {
      throw new ApplyingError(
        `Submit was already clicked for job ${jobId} at ${app.submitClickedAt}; never click it again. Check whether the page is the confirmation (record_submission) or flag the job for the user.`,
      );
    }
    if (run.dryRun) {
      store.jobs.moveJob(jobId, "skipped", "dry run: stopped before Submit");
      return { submit: false, dryRun: true, state: "skipped", submitClickedAt: null };
    }
    store.applications.markSubmitClicked(jobId);
    return { submit: true, dryRun: false, state: "applying", submitClickedAt: store.applications.application(jobId)?.submitClickedAt ?? null };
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
  const run = store.lookup.runningIn("applying");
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
    return markSubmitted(store, deps, input, run.id, page, decodePng(data), by, mail);
  } catch (error) {
    if (error instanceof AccountsError) throw new ApplyingError(error.message);
    throw error;
  }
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

