// The "your turn" banner (issue #24): a fixed bar at the top of the page the job is
// blocked on, put up when the user takes the tab over and taken down when they hand it back.
// All three are Playwright MCP browser_evaluate functions. A navigation removes the banner
// with the page; while the user holds the tab the review UI puts it back (BANNER_POLL). It is
// a hint for the user, not the hold itself (the hold is in the state database, and the browser
// proxy enforces it).
//
// Its Continue button (#102) hands the job back from the tab itself: the click leaves a
// flag in a data attribute of the page, which the review UI's poll reads and acts on as
// Done. A page script could set the flag too; the worst it can do is hand the job back
// early, which the agent then finishes or flags again. So the flag carries nothing else:
// no note, since text a page can write must never reach the agent as the user's words. Notes
// come only from the review UI.

export const BANNER_ID = "autopilot-your-turn";

const TEXT = "Your turn. The autopilot leaves this tab alone until you press Continue (or Done in the review UI, with a note).";

/** The banner's DOM code, shared by the functions below: defines `show()`, which puts it up once. */
function showCode(text: string): string {
  return `const show = () => {
    if (!document.body) return "no-page";
    if (document.getElementById(${JSON.stringify(BANNER_ID)})) return "shown";
    const bar = document.createElement("div");
    bar.id = ${JSON.stringify(BANNER_ID)};
    bar.setAttribute("role", "status");
    bar.style.cssText = "position:fixed;top:0;left:0;right:0;z-index:2147483647;display:flex;flex-wrap:wrap;gap:8px;align-items:center;justify-content:center;padding:8px 16px;font:500 14px/1.4 system-ui,sans-serif;background:#18181b;color:#fafafa";
    const label = document.createElement("span");
    label.textContent = ${JSON.stringify(text)};
    const button = document.createElement("button");
    button.type = "button";
    button.textContent = "Continue";
    button.style.cssText = "all:revert;padding:4px 12px;border-radius:6px;border:0;background:#fafafa;color:#18181b;font:600 13px/1.4 system-ui,sans-serif;cursor:pointer";
    button.addEventListener("click", (event) => {
      event.preventDefault();
      event.stopPropagation();
      document.documentElement.dataset.autopilotContinue = "1";
      button.disabled = true;
      button.textContent = "Handing back…";
    });
    bar.append(label, button);
    document.body.appendChild(bar);
    return "shown";
  };`;
}

/** A browser_evaluate function that shows the banner once; returns "shown" or "no-page". */
export function bannerScript(text: string = TEXT): string {
  return `() => {
  ${showCode(text)}
  return show();
}`;
}

/**
 * The review UI's poll while the user holds the tab: puts the banner back after a navigation,
 * and returns "continue" once after a Continue click, or "" while there was none.
 */
export const BANNER_POLL = `() => {
  ${showCode(TEXT)}
  const root = document.documentElement;
  if (root && root.dataset.autopilotContinue) {
    delete root.dataset.autopilotContinue;
    return "continue";
  }
  show();
  return "";
}`;

/** A browser_evaluate function that removes the banner if it is there; returns the page URL. */
export const BANNER_CLEAR = `() => {
  const bar = document.getElementById(${JSON.stringify(BANNER_ID)});
  if (bar) bar.remove();
  if (document.documentElement) delete document.documentElement.dataset.autopilotContinue;
  return location.href;
}`;
