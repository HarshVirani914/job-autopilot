// Human checks (CAPTCHAs, "verify you are human") are the user's: the agent never solves one,
// so the browser proxy lets it neither touch one nor photograph one now that it can see
// screenshots. The rest of the page stays usable, and the agent is told to hand the job over.

import type { Page } from "./page.ts";

export const HAND_OVER =
  "A CAPTCHA or other human check is the user's to solve. On a job board, report it with report_board_block (report_portal blocked while reading a portal). On an application form, leave the tab open, report_task needs_you and go on with your next task. In the way to the form (a posting's apply route, as on Bundesagentur), look for the same job on the employer's own careers site first.";

/** Keys that only move around a page. */
const MOVING_KEYS = new Set(["PageDown", "PageUp", "ArrowDown", "ArrowUp", "ArrowLeft", "ArrowRight", "Home", "End", "Escape", "Tab"]);
const TARGETED = new Set(["browser_click", "browser_type", "browser_select_option", "browser_fill_form"]);

/** Why `tool` may not act on this page's human check, or null. */
export function humanCheckRefusal(tool: string, args: Record<string, unknown>, page: Page): string | null {
  if (!page.humanCheck) return null;
  const refused = (why: string): string => `Refused by the autopilot: ${why} ${HAND_OVER}`;
  if (tool === "browser_take_screenshot") return refused("no screenshot is taken while a human check is on the page.");
  if (tool === "browser_drag") return refused("nothing is dragged while a human check is on the page.");
  if (tool === "browser_press_key") {
    return MOVING_KEYS.has(String(args["key"] ?? "")) ? null : refused("that key could answer the human check on this page.");
  }
  if (!TARGETED.has(tool)) return null;
  const items = tool === "browser_fill_form" && Array.isArray(args["fields"]) ? (args["fields"] as unknown[]) : [args];
  for (const item of items) {
    const target = (item as { target?: unknown; ref?: unknown } | null) ?? {};
    const ref = target.target ?? target.ref;
    const element = typeof ref === "string" ? page.elements.get(ref) : undefined;
    if (!element || element.text === "") {
      return refused("while a human check is on the page, only labelled elements given by their ref from the page are acted on.");
    }
    if (element.humanCheck) return refused("that element is part of a human check.");
  }
  return null;
}

/**
 * Run in the page before a screenshot: whether a check is visible that the snapshot does not
 * name (an image code without alt text, a widget in a closed shadow root). The badge of an
 * invisible reCAPTCHA is not one, nor is a challenge frame that is hidden.
 */
export const CHECK_PROBE = `() => {
  const selectors = [
    'iframe[src*="/recaptcha/"]:not([src*="size=invisible"])',
    'iframe[src*="hcaptcha.com"]:not([src*="size=invisible"]):not([src*="checkbox-invisible"])',
    'iframe[src*="challenges.cloudflare.com"]',
    'iframe[src*="arkoselabs.com"]',
    'iframe[src*="captcha-delivery.com"]',
    '.cf-turnstile',
    '#challenge-form',
    '.geetest_panel',
    'altcha-widget',
    '[data-fake-captcha]',
    ...['img', 'canvas', 'audio', 'input:not([type="hidden"])'].flatMap((tag) =>
      ['id', 'name', 'class', 'alt', 'src', 'title', 'placeholder'].flatMap((attr) =>
        ['captcha', 'sicherheitsabfrage'].map((word) => tag + '[' + attr + '*="' + word + '" i]'))),
  ];
  const visible = (el) => {
    const box = el.getBoundingClientRect();
    if (box.width < 8 || box.height < 8) return false;
    if (typeof getComputedStyle !== "function") return true;
    if (getComputedStyle(el).visibility === "hidden") return false;
    for (let up = el; up && up.nodeType === 1; up = up.parentElement) {
      const style = getComputedStyle(up);
      if (style.display === "none" || Number(style.opacity) === 0) return false;
    }
    return true;
  };
  const found = /captcha/i.test(String(location.href).split("?")[0]) || Array.from(document.querySelectorAll(selectors.join(","))).some(visible);
  return "AUTOPILOT_CHECK_" + (found ? "shown" : "none");
}`;
