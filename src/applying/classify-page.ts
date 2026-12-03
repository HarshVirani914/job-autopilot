// What a page is, going by its URL and HTML: a system with a runbook, a job board's own form,
// LinkedIn's Easy Apply, a login wall or no application form yet, and whether an Easy Apply
// review step shows the job's own CV. Owns those rules; what becomes of a job is the caller's.

import { readdirSync } from "node:fs";

import { onPosting } from "../boards/guard.ts";
import { siteOfUrl, SITES, type SiteOrigins } from "../boards/sites.ts";
import { readStaging } from "../documents/stage-files.ts";
import { escapeHtml } from "../util/html.ts";
import { capturePage, type PageBrowser } from "./page.ts";
import { ApplyingError, coversHost, GENERIC, loadRunbook, type Runbook } from "./runbook.ts";

/** Where the runbooks are, and the origins that stand in for a system's hosts. */
export interface PageRules {
  runbooksDir: string;
  origins: Partial<Record<string, string>>;
}

/** The runbook for a job-board posting applied to on the board's own form. */
export const BOARD_FORM = "board-form";

/** The runbook (and system) for a LinkedIn posting applied to through Easy Apply. */
export const EASY_APPLY = "linkedin-easy-apply";

/** A login, sign-in or checkpoint page, by URL. */
export const LOGIN_URL = /\/(login|signin|sign-in|uas|checkpoint|challenge|auth|authwall|account\/login)\b|^https?:\/\/(login|secure|auth)\./i;
/** A password field: a login wall wherever it is. */
export const PASSWORD_FIELD = /<input\b[^>]*\btype\s*=\s*["']?password\b/i;
/** An application form: a form with a file upload, or a form on an apply page. */
export const FILE_FIELD = /<input\b[^>]*\btype\s*=\s*["']?file\b/i;
export const APPLY_PATH = /\/(apply|bewerb|bewerbung|application)\b/i;
/** LinkedIn's link to the company's own application page, by its label. */
export const COMPANY_LINK = /apply[^<>"]{0,60}(on\s+)?company('s)?\s+(web)?site|unternehmenswebsite|website\s+des\s+unternehmens/i;
/** LinkedIn's Easy Apply button, by its label. */
export const EASY_APPLY_BUTTON = /easy\s*apply|einfach\s+bewerben/i;
/** A LinkedIn posting's own page, /jobs/view/{id}/ (under a configured origin's prefix in tests). */
export const LINKEDIN_POSTING_PATH = /^(.*\/jobs\/view\/[^/]+)(\/|$)/;
/** The Easy Apply flow or its success page under a posting. */
export const LINKEDIN_APPLY_PATH = /\/jobs\/view\/[^/]+\/(apply|post-apply)(\/|$)/;
/** LinkedIn telling the browser it looks automated: an unusual-activity notice or a security check. */
export const LINKEDIN_WARNING = /unusual\s+activity|ungewöhnliche\s+aktivität|quick\s+security\s+check|kurze\s+sicherheitsüberprüfung/i;

/**
 * What an application page found in selection is, from its URL and HTML, by the
 * same rules classify_landing uses; null when the page has no application form yet. A
 * login wall counts as found: it is where the job is applied to, and applying flags it.
 */
export function applicationPageKind(rules: PageRules, boardOrigins: SiteOrigins | undefined, url: string, html: string): "runbook" | "board-form" | "linkedin-easy-apply" | "form" | "login-wall" | null {
  const site = siteOfUrl(url, boardOrigins);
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
  if (runbookForUrl(rules, url)) return "runbook";
  // A company portal's sign-in is applied to with the generic runbook, which makes the account.
  if (login) return site !== null ? "login-wall" : "form";
  const form = /<form\b/i.test(html) && (FILE_FIELD.test(html) || APPLY_PATH.test(new URL(url).pathname));
  if (!form) return null;
  return site !== null ? "board-form" : "form";
}

/** What the agent does on a page that has no application form yet. */
export function noFormYet(url: string, again: string, giveUp: string): string {
  return (
    `${url} has no application form yet. Look for the way on and follow it: an apply or "Bewerben" button or link, a ` +
    `"continue to the company website" link, or this job in a careers portal's list (search it by title). Then call ` +
    `${again} on the page it opens. If a CAPTCHA or security check hides the way on, never solve it: search the ` +
    `employer's own careers site for the same job title instead. Only when the page offers no way to apply (an e-mail ` +
    `address only, or the job is gone) ${giveUp} and say what the page offers.`
  );
}

/**
 * The runbook whose hosts cover `url`, or whose configured origin (the mock site in tests)
 * it is under. The board-form runbook covers no host, and a runbook named after a job board
 * is never used: a board's own form gets board-form.
 */
export function runbookForUrl(config: PageRules, url: string): Runbook | undefined {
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
 * Reads the Easy Apply review step open in the agent's tab: it must be the job's own
 * posting, and show the file name of the job's staged CV. A CV LinkedIn has stored shows
 * under its own name, so the check refuses it.
 */
export async function checkEasyApplyReview(browser: PageBrowser | null | undefined, stagingDir: string, app: { jobId: string; applyUrl: string }): Promise<void> {
  if (!browser) throw new ApplyingError("The browser proxy is not configured (AUTOPILOT_BROWSER_UPSTREAM), so the Easy Apply review step cannot be checked.");
  const cv = readStaging({ stagingDir }, app.jobId)?.documents.find((d) => d.id === "cv");
  if (!cv) throw new ApplyingError(`Job ${app.jobId} has no staged CV, so nothing is submitted through Easy Apply.`);
  const page = await capturePage(browser);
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

/** Whether two URLs are the same page: host and path, without query, fragment or trailing slash. */
export function samePage(a: string, b: string): boolean {
  if (!URL.canParse(a) || !URL.canParse(b)) return false;
  const key = (s: string): string => {
    const u = new URL(s);
    return `${u.host.toLowerCase()}${u.pathname.replace(/\/+$/, "")}`;
  };
  return key(a) === key(b);
}

