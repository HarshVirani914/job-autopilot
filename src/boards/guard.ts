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
// - No board's login, checkpoint or verification page is typed into: logging in and
//   CAPTCHAs are always left to Harsh.
//
// The proxy learns the current page from the answers it passes on (the "Page URL" line
// and the snapshot's element refs, with the dialog each ref sits in), so a click is
// judged by the element's own label as the agent saw it, not only by the agent's
// description of it.

import { realpathSync } from "node:fs";
import { dirname, isAbsolute, relative, resolve, sep } from "node:path";

import { loadPipelineConfig } from "../pacing/config.ts";
import type { SiteLimits } from "../pacing/limits.ts";
import { siteOfUrl, type Site, type SiteOrigins } from "./sites.ts";

/** What the proxy knows of the agent's current page. */
export interface PageState {
  url: string | null;
  /** Snapshot element refs to their role and name, from the latest snapshot of the page. */
  refs: Map<string, string>;
  /** Snapshot element refs to the label of the dialog they sit in (the nearest one), from the same snapshot. */
  dialogs: Map<string, string>;
}

/** Decides a browser tool call: a refusal to give the agent instead of calling the browser, or null to pass it on. */
export type BrowserGuard = (tool: string, args: Record<string, unknown>, page: PageState) => string | null;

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
const SUBMIT_LABEL = /submit|absenden|bewerbung\s+senden|send\s+application/i;
/** The only apply control that may be followed on LinkedIn: a link to the company's own page. */
const COMPANY_LINK = /company('s)?\s+(web)?site|on\s+company|unternehmenswebsite|website\s+des\s+unternehmens|arbeitgeberwebsite/i;
/** Controls that reach out to people or change the profile: never clicked on LinkedIn. */
const SOCIAL_LABEL = /\bconnect\b|vernetzen|\bmessage\b|nachricht|\binvite\b|einladen|\bfollow\b|\bfolgen\b|edit\s+profile|profil\s+bearbeiten|\bendorse|\brepost\b|\bcomment\b|kommentieren|\blike\b|gefällt\s+mir|start\s+a\s+post|beitrag\s+beginnen|open\s+to\b/i;
/** The Easy Apply modal, by its dialog's label ("Apply to {company}"). */
const EASY_APPLY_DIALOG = /easy\s*apply|\bapply\s+to\b|bewerbung\s+bei|einfach\s+bewerben/i;
/** LinkedIn's apply flow, by URL. */
const LINKEDIN_APPLY_URL = /\/apply\b|easy-?apply|openSDUIApplyFlow|SDUIApply/i;
/** LinkedIn pages that are about people or the profile, not postings: never opened. */
const LINKEDIN_OFF_LIMITS_URL = /\/(messaging|mynetwork|psettings|mypreferences)(\/|$|\?)|\/in\/[^/]+\/(edit|details|add-edit)\b|\/post\/new\b|\/feed\/update\b/i;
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
        // Only the held job's own Easy Apply flow, as clicking its Easy Apply button would open it.
        const hold = opts.easyApply?.() ?? null;
        if (hold !== null && onPosting(url, hold.postingUrl)) return null;
        return "Refused by the autopilot: LinkedIn's apply flow is opened only for the job you hold, once classify_landing classified its posting linkedin-easy-apply, and only on that posting.";
      }
      if (site === "linkedin" && LINKEDIN_OFF_LIMITS_URL.test(url)) {
        return "Refused by the autopilot: messaging, the network and profile pages on LinkedIn are never opened; only search and job pages are.";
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
function readOnlyRule(tool: string, args: Record<string, unknown>, page: PageState): string | null {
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
    const label = labelOf(args, page);
    if (SOCIAL_LABEL.test(label) && !COMPANY_LINK.test(label)) {
      return "Refused by the autopilot: connecting, messaging, following and profile edits are never done on LinkedIn.";
    }
    if (APPLY_LABEL.test(label) && !COMPANY_LINK.test(label)) {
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
function easyApplyRule(tool: string, args: Record<string, unknown>, page: PageState, hold: EasyApplyHold): string | null {
  const inModal = (ref: unknown): boolean => typeof ref === "string" && EASY_APPLY_DIALOG.test(page.dialogs.get(ref) ?? "");
  const outside = `Refused by the autopilot: ${tool} outside the Easy Apply modal. On LinkedIn only the Easy Apply modal of the job you hold is filled in: take a browser_snapshot and use the refs inside the dialog "Apply to …".`;
  switch (tool) {
    case "browser_click": {
      const label = labelOf(args, page);
      if (inModal(targetOf(args))) {
        if (SUBMIT_LABEL.test(label) && !hold.submitCleared) {
          return "Refused by the autopilot: the Easy Apply Submit button is clicked only after ready_to_submit cleared it. Check the review step, then call ready_to_submit.";
        }
        return null;
      }
      if (EASY_APPLY_LABEL.test(label)) return null;
      return readOnlyRule(tool, args, page);
    }
    case "browser_hover":
      return null;
    case "browser_type":
    case "browser_select_option":
      return inModal(targetOf(args)) ? null : outside;
    case "browser_fill_form": {
      const fields = Array.isArray(args["fields"]) ? (args["fields"] as unknown[]) : [];
      const all = fields.length > 0 && fields.every((f) => typeof f === "object" && f !== null && inModal(targetOf(f as Record<string, unknown>)));
      return all ? null : outside;
    }
    case "browser_file_upload": {
      const paths = Array.isArray(args["paths"]) ? (args["paths"] as unknown[]) : [];
      if (![...page.dialogs.values()].some((d) => EASY_APPLY_DIALOG.test(d))) return outside;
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

/** The element's label: its role and name in the snapshot, and the agent's description of it. */
function labelOf(args: Record<string, unknown>, page: PageState): string {
  const ref = targetOf(args) ?? "";
  return `${page.refs.get(ref) ?? ""} ${typeof args["element"] === "string" ? args["element"] : ""}`;
}

/**
 * The snapshot ref an action is on. Playwright MCP 0.0.84 names it `target` (a ref, or a
 * selector, which matches no ref and so is never judged inside the modal); earlier
 * versions named it `ref`.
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
