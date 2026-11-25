// The job-board rules the browser proxy enforces on the agent's own browser calls
// (issue #26, spec 47a, 49 and 50, and issue #71), so they hold whatever the agent is told
// by a page:
//
// - LinkedIn is for reading, with one exception: the Easy Apply modal of the job being
//   applied to, while classify_landing has classified that job's landing as
//   linkedin-easy-apply (#71). There, on that posting's own page only, the agent may open
//   the modal with the Easy Apply button, type, fill, select and click inside the modal,
//   and upload the job's own staged files; its Submit button only after ready_to_submit
//   cleared it. Everything else on LinkedIn stays refused: other postings, the search box,
//   messaging, connection requests, profile edits, any form outside the modal, and any
//   apply button but a link to the company's own page.
// - A board stopped for the night (report_site_warning) is not opened or used again.
// - A board page is opened only with a permit: use_site counts the page against the board's
//   caps and pacing and gives one permit for one search page or one job page, which the
//   proxy takes when the agent navigates (a page reached by a click inside the page is not
//   counted: only opening by address is). Without one the navigation is refused, so the
//   views cap and the pacing hold whatever the agent does or forgets.
// - No board's login, checkpoint or verification page is typed into: logging in and
//   CAPTCHAs are always left to the user.
//
// The proxy reads the page afresh just before each acting call (src/accounts/page.ts), so
// a click is judged by what the element says on the page now. It fails closed: on LinkedIn
// an element the page does not show by that ref (a selector, a stale ref), or one with no
// label, is not clicked. The agent's own description of an element can only get a call
// refused, never allowed.

import { realpathSync } from "node:fs";
import { dirname, isAbsolute, relative, resolve, sep } from "node:path";

import type { Page, PageElement } from "../accounts/page.ts";
import { loadPipelineConfig } from "../pacing/config.ts";
import type { SiteLimits } from "../pacing/limits.ts";
import { pageKind, siteOfUrl, type Site, type SiteOrigins } from "./sites.ts";

/** Decides a browser tool call: a refusal to give the agent instead of calling the browser, or null to pass it on. */
export type BrowserGuard = (tool: string, args: Record<string, unknown>, page: Page) => string | null;

/** The job being applied to through LinkedIn's Easy Apply (#71), as the guard needs it. */
export interface EasyApplyHold {
  /** The job's LinkedIn posting page (its apply URL since classify_landing). */
  postingUrl: string;
  /** The job's staged files: the only files that may be uploaded in the modal. */
  uploads: string[];
  /** Whether ready_to_submit cleared Submit for the job. */
  submitCleared: boolean;
}

export interface BoardGuardOptions {
  limits: SiteLimits;
  /** pipeline.yml, read on every call. */
  configPath: string;
  origins: SiteOrigins;
  /** Whether opening a board page needs a permit from use_site (default true; tests may turn it off). */
  requirePermits?: boolean;
  /** The job applied to through Easy Apply right now, or null; read on every LinkedIn call. */
  easyApply?: () => EasyApplyHold | null;
}

/** Tools that change a page: clicks, typing, keys, uploads, scripts. */
const ACTING = new Set([
  "browser_click",
  "browser_type",
  "browser_fill_form",
  "browser_press_key",
  "browser_select_option",
  "browser_file_upload",
  "browser_drag",
  "browser_hover",
  "browser_evaluate",
  "browser_run_code",
  "browser_run_code_unsafe",
  "browser_drop",
  "browser_handle_dialog",
  "browser_mouse_click_xy",
  "browser_mouse_drag_xy",
]);

/** Tools that write into a page. */
const WRITING = new Set(["browser_type", "browser_fill_form", "browser_select_option", "browser_file_upload"]);

/** An apply control on LinkedIn: Easy Apply and anything else that says apply. */
const APPLY_LABEL = /easy\s*apply|einfach\s+bewerben|\bapply\b|bewerb|submit|absenden|senden/i;
/** LinkedIn's Easy Apply button. */
const EASY_APPLY_LABEL = /easy\s*apply|einfach\s+bewerben/i;
/** A control that sends the application. */
const SUBMIT_LABEL = /submit|absenden|abschicken|einreichen|\bsenden\b|\bsend\b/i;
/** The only apply control that may be followed on LinkedIn: a link to the company's own page. */
const COMPANY_LINK = /company('s)?\s+(web)?site|on\s+company|unternehmenswebsite|website\s+des\s+unternehmens|arbeitgeberwebsite/i;
/** Controls that reach out to people or change the profile: never clicked on LinkedIn. */
const SOCIAL_LABEL = /\bconnect\b|vernetzen|\bmessage\b|nachricht|\binvite\b|einladen|\bfollow\b|\bfolgen\b|edit\s+profile|profil\s+bearbeiten|\bendorse|\brepost\b|\bcomment\b|kommentieren|\blike\b|gefällt\s+mir|start\s+a\s+post|beitrag\s+beginnen|open\s+to\b/i;
const UNKNOWN_ELEMENT =
  "Refused by the autopilot: on LinkedIn only an element with a label is clicked, given by its ref from the page shown to you now (never a selector, a locator or an old ref), so the autopilot can tell Submit, apply and connect buttons from the rest. Take a browser_snapshot and use the ref.";
/** The Easy Apply modal, by its dialog's label ("Apply to {company}"). */
const EASY_APPLY_DIALOG = /easy\s*apply|\bapply\s+to\b|bewerbung\s+bei|einfach\s+bewerben/i;
/** LinkedIn's apply flow, by URL. */
const LINKEDIN_APPLY_URL = /\/apply\b|easy-?apply|openSDUIApplyFlow|SDUIApply/i;
/** LinkedIn pages that are about people or the profile, not postings: never opened. */
const LINKEDIN_OFF_LIMITS_URL = /\/(messaging|mynetwork|psettings|mypreferences)(\/|$|\?)|\/in\/[^/]+\/(edit|details|add-edit)\b|\/post\/new\b|\/feed\/update\b/i;
/** A login, checkpoint or verification page on any board, by URL. */
const LOGIN_URL = /\/(login|signin|sign-in|uas|checkpoint|challenge|auth|authwall|account\/login)\b|^https?:\/\/(login|secure|auth)\./i;
/** What is written into in the Easy Apply modal. Typing on a button or link presses it (Space, Enter). */
const FIELD_ROLES = new Set(["textbox", "searchbox", "combobox", "checkbox", "radio", "switch", "slider", "spinbutton", "listbox"]);
/** Keys that only move around a page. */
const MOVING_KEYS = new Set(["PageDown", "PageUp", "ArrowDown", "ArrowUp", "ArrowLeft", "ArrowRight", "Home", "End", "Escape", "Tab"]);
/** Scripts that act on a page rather than read it. */
const ACTING_SCRIPT = /\.click\s*\(|\.submit\s*\(|requestSubmit|dispatchEvent|\.value\s*=|\bfetch\s*\(|XMLHttpRequest|location\s*(\.href\s*)?=/;

export function boardGuard(opts: BoardGuardOptions): BrowserGuard {
  const stopped = (site: Site): string | null => {
    const view = opts.limits.view(loadPipelineConfig(opts.configPath), site);
    return view.stopped ? `${site} is stopped for the night of ${view.night} after a ${view.stopped.kind} (${view.stopped.detail}); leave it until the next night.` : null;
  };

  return (tool, args, page) => {
    if (tool === "browser_navigate" || (tool === "browser_tabs" && args["action"] === "new" && args["url"] !== undefined)) {
      const url = typeof args["url"] === "string" ? args["url"] : "";
      const site = siteOfUrl(url, opts.origins);
      if (site === null) return null;
      const stop = stopped(site);
      if (stop) return `Refused by the autopilot: ${stop}`;
      if (site === "linkedin" && LINKEDIN_APPLY_URL.test(url)) {
        // Only the held job's own Easy Apply flow, as clicking its Easy Apply button would open it.
        const hold = opts.easyApply?.() ?? null;
        if (hold !== null && onPosting(url, hold.postingUrl)) return null;
        return "Refused by the autopilot: LinkedIn's apply flow is opened only for the job you hold, once classify_landing classified its posting linkedin-easy-apply, and only on that posting.";
      }
      if (site === "linkedin" && LINKEDIN_OFF_LIMITS_URL.test(url)) {
        return "Refused by the autopilot: messaging, the network and profile pages on LinkedIn are never opened; only search and job pages are.";
      }
      const kind = pageKind(site, url);
      if (opts.requirePermits !== false && !opts.limits.takePermit(site, kind)) {
        return `Refused by the autopilot: ${url} is ${kind === "search" ? "a search results page" : "a job page"} on ${site}, opened only after use_site with action ${kind} for ${site} succeeded (it counts the page against tonight's ${kind === "search" ? "search-page" : "job-page"} budget and pacing, and gives one permit for one page). Call use_site first, then open the page.`;
      }
      return null;
    }

    if (!ACTING.has(tool) || page.url === null) return null;
    const site = siteOfUrl(page.url, opts.origins);
    if (site === null) return null;
    const stop = stopped(site);
    if (stop) return `Refused by the autopilot: ${stop}`;

    const typing = WRITING.has(tool) || (tool === "browser_press_key" && !MOVING_KEYS.has(String(args["key"] ?? "")));
    if (typing && LOGIN_URL.test(page.url)) {
      return `Refused by the autopilot: ${page.url} is a login or verification page, and logging in is never automated. Call report_site_warning with kind login (or checkpoint, verification) and leave ${site} for the night.`;
    }
    if (site !== "linkedin") return null;

    // The held job's Easy Apply modal, on its own posting page (#71).
    const hold = opts.easyApply?.() ?? null;
    if (hold !== null && onPosting(page.url, hold.postingUrl)) return easyApplyRule(tool, args, page, hold);

    // LinkedIn: reading only.
    if (LINKEDIN_APPLY_URL.test(page.url)) {
      return "Refused by the autopilot: this is LinkedIn's apply flow of a posting that is not the job being applied to through Easy Apply. Leave the page.";
    }
    return readOnlyRule(tool, args, page);
  };
}

/** LinkedIn outside the held job's Easy Apply modal: open pages and read them, follow a company link. */
function readOnlyRule(tool: string, args: Record<string, unknown>, page: Page): string | null {
  if (WRITING.has(tool) || tool === "browser_drag" || tool === "browser_mouse_drag_xy" || tool === "browser_handle_dialog") {
    return `Refused by the autopilot: ${tool} on LinkedIn. LinkedIn is read only outside the Easy Apply modal of the job being applied to: nothing is typed, uploaded or filled anywhere else there (not the search box, messaging or the profile).`;
  }
  if (tool === "browser_mouse_click_xy") {
    return "Refused by the autopilot: clicks by coordinates on LinkedIn; click elements from the snapshot by ref, so the autopilot can tell an apply button from the rest.";
  }
  if (tool === "browser_press_key") {
    const key = typeof args["key"] === "string" ? args["key"] : "";
    return MOVING_KEYS.has(key) ? null : `Refused by the autopilot: key ${key} on LinkedIn. Only keys that move around the page are pressed there.`;
  }
  if (tool === "browser_evaluate") {
    const fn = typeof args["function"] === "string" ? args["function"] : "";
    return ACTING_SCRIPT.test(fn) ? "Refused by the autopilot: a script that acts on a LinkedIn page. Scripts there may only read the page." : null;
  }
  if (tool === "browser_click") {
    const element = elementOf(args, page);
    if (!element || element.text === "") return UNKNOWN_ELEMENT;
    const label = labelOf(args, element);
    const company = isCompanyLink(element);
    if (SOCIAL_LABEL.test(label) && !company) {
      return "Refused by the autopilot: connecting, messaging, following and profile edits are never done on LinkedIn.";
    }
    if (APPLY_LABEL.test(label) && !company) {
      return "Refused by the autopilot: an apply button on LinkedIn. Easy Apply is clicked only on the posting of the job you hold, after classify_landing classified it linkedin-easy-apply. If the posting links to the company's own page, follow that link instead (or, in discovery, give its URL to record_board_postings as company_apply_url).";
    }
  }
  return null;
}

/**
 * On the held job's own posting while its landing is linkedin-easy-apply: the Easy Apply
 * button opens the modal; inside the modal the agent types, fills, selects and clicks,
 * and uploads only the job's staged files; Submit only after ready_to_submit.
 */
function easyApplyRule(tool: string, args: Record<string, unknown>, page: Page, hold: EasyApplyHold): string | null {
  const inModal = (element: PageElement | undefined): boolean => EASY_APPLY_DIALOG.test(element?.dialog ?? "");
  const inModalField = (element: PageElement | undefined): boolean => inModal(element) && FIELD_ROLES.has(element?.role ?? "");
  const outside = `Refused by the autopilot: ${tool} outside the Easy Apply modal. On LinkedIn only the Easy Apply modal of the job you hold is filled in: take a browser_snapshot and use the refs inside the dialog "Apply to …".`;
  switch (tool) {
    case "browser_click": {
      const element = elementOf(args, page);
      if (!element) return UNKNOWN_ELEMENT;
      if (args["doubleClick"] === true) return "Refused by the autopilot: no double click in Easy Apply: the second click would land on the next step, Submit included.";
      const label = labelOf(args, element);
      // The dialog itself holds its Submit, so it counts as inside.
      if (inModal(element) || (element.role === "dialog" && EASY_APPLY_DIALOG.test(element.name))) {
        if (element.text === "" && !hold.submitCleared) return UNKNOWN_ELEMENT;
        if (SUBMIT_LABEL.test(label) && !hold.submitCleared) {
          return "Refused by the autopilot: the Easy Apply Submit button is clicked only after ready_to_submit cleared it. Check the review step, then call ready_to_submit.";
        }
        return null;
      }
      // What opens the modal is the page's own Easy Apply button, by the page's label alone.
      if ((element.role === "button" || element.role === "link") && EASY_APPLY_LABEL.test(element.text) && !SOCIAL_LABEL.test(element.text)) return null;
      return readOnlyRule(tool, args, page);
    }
    case "browser_hover":
      return null;
    case "browser_type":
      if (!inModalField(elementOf(args, page))) return outside;
      // Enter in a modal field presses its primary button, which is Submit on the last step.
      if (args["submit"] === true || (args["slowly"] === true && /[\r\n\t]/.test(String(args["text"] ?? "")))) {
        return "Refused by the autopilot: Enter is never pressed in the Easy Apply modal (browser_type with submit, or a line break or tab typed slowly): it can send the application. Type the text, then click the button.";
      }
      return null;
    case "browser_select_option":
      return inModalField(elementOf(args, page)) ? null : outside;
    case "browser_fill_form": {
      const fields = Array.isArray(args["fields"]) ? (args["fields"] as unknown[]) : [];
      const all = fields.length > 0 && fields.every((f) => typeof f === "object" && f !== null && inModalField(elementOf(f as Record<string, unknown>, page)));
      return all ? null : outside;
    }
    case "browser_file_upload": {
      const paths = Array.isArray(args["paths"]) ? (args["paths"] as unknown[]) : [];
      if (![...page.elements.values()].some(inModal)) return outside;
      const foreign = paths.filter((p) => typeof p !== "string" || !hold.uploads.includes(p));
      if (foreign.length > 0) {
        return "Refused by the autopilot: only the job's own staged files (staging.documents from next_application) are uploaded in Easy Apply, never another file and never a CV LinkedIn has stored.";
      }
      return null;
    }
    default:
      return readOnlyRule(tool, args, page);
  }
}

/** The element an action is on, as the page shows it now; none for a selector or a ref it does not show. */
function elementOf(args: Record<string, unknown>, page: Page): PageElement | undefined {
  const ref = targetOf(args);
  return ref === undefined ? undefined : page.elements.get(ref);
}

/** What a refusal is judged on: the page's label, and the agent's description too. */
function labelOf(args: Record<string, unknown>, element: PageElement): string {
  return `${element.text} ${typeof args["element"] === "string" ? args["element"] : ""}`;
}

/** The one apply control that is followed on LinkedIn, by the page's own label alone. */
function isCompanyLink(element: PageElement): boolean {
  return (element.role === "link" || element.role === "button") && COMPANY_LINK.test(element.text) && !EASY_APPLY_LABEL.test(element.text);
}

/**
 * The snapshot ref an action is on. Playwright MCP names it `target` (a ref, or a
 * selector, which matches no element and so is refused on LinkedIn); versions before
 * 0.0.84 named it `ref`. `target` wins, as it is the one Playwright acts on.
 */
function targetOf(args: Record<string, unknown>): string | undefined {
  const target = args["target"] ?? args["ref"];
  return typeof target === "string" ? target : undefined;
}

/**
 * Whether `url` is the posting page `posting` itself, or its apply flow (LinkedIn keeps
 * the modal on the posting's URL, or on its /apply/ path): same host, and the path is the
 * posting's or under its /apply.
 */
export function onPosting(url: string, posting: string): boolean {
  if (!URL.canParse(url) || !URL.canParse(posting)) return false;
  const u = new URL(url);
  const p = new URL(posting);
  if (u.host.toLowerCase() !== p.host.toLowerCase()) return false;
  const base = p.pathname.replace(/\/+$/, "");
  const path = u.pathname.replace(/\/+$/, "");
  return path === base || path === `${base}/apply` || path.startsWith(`${base}/apply/`);
}

/**
 * Keeps the agent's browser off the Mac's own files, on every site: Chrome runs on the Mac
 * with the whole disk behind it, and Playwright MCP's own workspace check is no security
 * boundary. Pages are opened only over http(s) (no file:, chrome:, view-source: or other
 * scheme; about:blank is fine), and uploads come only from the staging folder. An upload
 * path counts by where it really is (links followed), so `..` and a link out of the folder
 * are refused too. `next` (the job-board rules) decides first.
 */
export function noLocalFiles(stagingDir: string, next: BrowserGuard): BrowserGuard {
  return (tool, args, page) => {
    const refusal = next(tool, args, page);
    if (refusal !== null) return refusal;
    const url = args["url"];
    if (typeof url === "string" && url !== "about:blank" && !/^https?:\/\//i.test(url.trim())) {
      return `Refused by the autopilot: ${tool} to ${url}. Only http and https pages are opened.`;
    }
    if (tool === "browser_file_upload") {
      const root = realOrResolved(stagingDir);
      const paths = Array.isArray(args["paths"]) ? (args["paths"] as unknown[]) : [];
      const outside = paths.filter((p) => typeof p !== "string" || !isAbsolute(p) || !inside(root, realOrResolved(p)));
      if (outside.length > 0) {
        return `Refused by the autopilot: browser_file_upload of ${outside.map(String).join(", ")}. Only the job's own staged files (staging.documents from next_application, under ${stagingDir}) are ever uploaded.`;
      }
    }
    return null;
  };
}

/**
 * Keeps the agent's browser off the review UI (2026-11-24: its Vault page shows portal
 * passwords on request). A page on a loopback host at one of the review UI's ports is
 * never opened, and when the agent's tab shows it anyway (reached by a link, a redirect
 * or a script), no call acts on it: no click on Show or Copy, no typing, no script.
 * The proxy reads the page before every acting call, so `page.url` is where the tab is
 * now. `next` decides first.
 */
export function notTheReviewUi(ports: number[], next: BrowserGuard): BrowserGuard {
  const blocked = new Set(ports.filter((p) => Number.isInteger(p) && p > 0));
  const isReviewUi = (raw: unknown): boolean => {
    if (typeof raw !== "string" || blocked.size === 0) return false;
    let u: URL;
    try {
      u = new URL(raw.trim());
    } catch {
      return false;
    }
    const port = Number(u.port || (u.protocol === "https:" ? 443 : 80));
    return blocked.has(port) && isLoopback(u.hostname);
  };
  return (tool, args, page) => {
    const refusal = next(tool, args, page);
    if (refusal !== null) return refusal;
    if (isReviewUi(args["url"])) return `Refused by the autopilot: ${tool} to ${String(args["url"])}. The review UI is the user's, never opened in the agent's browser.`;
    if (ACTING.has(tool) && isReviewUi(page.url)) {
      return "Refused by the autopilot: this tab shows the review UI, which is the user's; nothing is done on it. Close the tab (browser_tabs close) and go on in the job's own tab.";
    }
    return null;
  };
}

/** Whether a URL's host name is this machine: localhost, 127/8, ::1, ::, 0.0.0.0, or IPv4-mapped forms of them. */
export function isLoopback(hostname: string): boolean {
  let host = hostname.replace(/^\[|\]$/g, "").toLowerCase();
  if (host === "localhost" || host.endsWith(".localhost") || host === "0.0.0.0" || host === "::" || host === "::1") return true;
  if (/^127\./.test(host)) return true;
  const mapped = /^(?:0*:)*:?ffff:(.+)$/.exec(host);
  if (mapped?.[1]) {
    host = mapped[1];
    if (/^127\./.test(host) || host === "0.0.0.0") return true;
    // ::ffff:7f00:1 is 127.0.0.1 written in hex.
    const hex = /^([0-9a-f]{1,4}):([0-9a-f]{1,4})$/.exec(host);
    if (hex?.[1] && (parseInt(hex[1], 16) >> 8 === 127 || parseInt(hex[1], 16) === 0)) return true;
  }
  return false;
}

/** The real path of `p`, or of its nearest existing parent with the rest appended. */
function realOrResolved(p: string): string {
  const full = resolve(p);
  try {
    return realpathSync(full);
  } catch {
    const parent = dirname(full);
    return parent === full ? full : resolve(realOrResolved(parent), relative(parent, full));
  }
}

function inside(root: string, p: string): boolean {
  const rel = relative(root, p);
  return rel !== "" && !rel.startsWith(`..${sep}`) && rel !== ".." && !isAbsolute(rel);
}
