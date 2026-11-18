// The job-board rules the browser proxy enforces on the agent's own browser calls
// (issue #26, spec 47a, 49 and 50), so they hold whatever the agent is told by a page:
//
// - LinkedIn is for reading only. No click on an apply button there except a link to
//   the company's own page, no typing, no uploads, no form fills, no Enter key, no
//   script that clicks or submits, and no navigation into LinkedIn's apply flow.
// - A board stopped for the night (report_site_warning) is not opened or used again.
// - No board's login, checkpoint or verification page is typed into: logging in and
//   CAPTCHAs are always left to Harsh.
//
// The proxy learns the current page from the answers it passes on (the "Page URL" line
// and the snapshot's element refs), so a click is judged by the element's own label as
// the agent saw it, not only by the agent's description of it.

import { loadPipelineConfig } from "../pacing/config.ts";
import type { SiteLimits } from "../pacing/limits.ts";
import { siteOfUrl, type Site, type SiteOrigins } from "./sites.ts";

/** What the proxy knows of the agent's current page. */
export interface PageState {
  url: string | null;
  /** Snapshot element refs to their role and name, from the latest snapshot of the page. */
  refs: Map<string, string>;
}

/** Decides a browser tool call: a refusal to give the agent instead of calling the browser, or null to pass it on. */
export type BrowserGuard = (tool: string, args: Record<string, unknown>, page: PageState) => string | null;

export interface BoardGuardOptions {
  limits: SiteLimits;
  /** pipeline.yml, read on every call. */
  configPath: string;
  origins: SiteOrigins;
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
  "browser_handle_dialog",
  "browser_mouse_click_xy",
  "browser_mouse_drag_xy",
]);

/** Tools that write into a page. */
const WRITING = new Set(["browser_type", "browser_fill_form", "browser_select_option", "browser_file_upload"]);

/** An apply control on LinkedIn: Easy Apply and anything else that says apply. */
const APPLY_LABEL = /easy\s*apply|einfach\s+bewerben|\bapply\b|bewerb|submit|absenden|senden/i;
/** The only apply control that may be followed on LinkedIn: a link to the company's own page. */
const COMPANY_LINK = /company('s)?\s+(web)?site|on\s+company|unternehmenswebsite|website\s+des\s+unternehmens|arbeitgeberwebsite/i;
/** LinkedIn's apply flow, by URL. */
const LINKEDIN_APPLY_URL = /\/apply\b|easy-?apply|openSDUIApplyFlow|SDUIApply/i;
/** A login, checkpoint or verification page on any board, by URL. */
const LOGIN_URL = /\/(login|signin|sign-in|uas|checkpoint|challenge|auth|authwall|account\/login)\b|^https?:\/\/(login|secure|auth)\./i;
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
    if (tool === "browser_navigate") {
      const url = typeof args["url"] === "string" ? args["url"] : "";
      const site = siteOfUrl(url, opts.origins);
      if (site === null) return null;
      const stop = stopped(site);
      if (stop) return `Refused by the autopilot: ${stop}`;
      if (site === "linkedin" && LINKEDIN_APPLY_URL.test(url)) {
        return "Refused by the autopilot: LinkedIn's apply flow is never opened. Nothing is applied to on LinkedIn; record the posting with record_board_postings, with company_apply_url when it links to the company's own page.";
      }
      return null;
    }

    if (!ACTING.has(tool) || page.url === null) return null;
    const site = siteOfUrl(page.url, opts.origins);
    if (site === null) return null;
    const stop = stopped(site);
    if (stop) return `Refused by the autopilot: ${stop}`;

    if (WRITING.has(tool) && LOGIN_URL.test(page.url)) {
      return `Refused by the autopilot: ${page.url} is a login or verification page, and logging in is never automated. Call report_site_warning with kind login (or checkpoint, verification) and leave ${site} for the night.`;
    }
    if (site !== "linkedin") return null;

    // LinkedIn: reading only.
    if (LINKEDIN_APPLY_URL.test(page.url)) {
      return "Refused by the autopilot: this is LinkedIn's apply flow, and nothing is applied to on LinkedIn. Leave the page.";
    }
    if (WRITING.has(tool) || tool === "browser_drag" || tool === "browser_mouse_drag_xy" || tool === "browser_handle_dialog") {
      return `Refused by the autopilot: ${tool} on LinkedIn. LinkedIn is read only: open pages and read them, nothing is typed, uploaded or applied to there.`;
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
    if (tool === "browser_click" || tool === "browser_hover") {
      const ref = typeof args["ref"] === "string" ? args["ref"] : "";
      const label = `${page.refs.get(ref) ?? ""} ${typeof args["element"] === "string" ? args["element"] : ""}`;
      if (tool === "browser_click" && APPLY_LABEL.test(label) && !COMPANY_LINK.test(label)) {
        return "Refused by the autopilot: an apply button on LinkedIn (Easy Apply is never clicked, and nothing is applied to on LinkedIn). If the posting links to the company's own page, read that link's URL from the snapshot and give it to record_board_postings as company_apply_url; otherwise record it without one and Harsh applies by hand.";
      }
    }
    return null;
  };
}
