// The "your turn" banner (issue #24): a fixed bar at the top of the page the job is
// blocked on, put up when Harsh takes the tab over and taken down when he hands it back.
// Both are Playwright MCP browser_evaluate functions. A navigation removes the banner
// with the page; it is a hint for Harsh, not the hold itself (the hold is in the state
// database, and the browser proxy enforces it).

export const BANNER_ID = "autopilot-your-turn";

const TEXT = "Your turn. The autopilot has stopped and leaves this tab alone. Press Done on the review page when you are finished.";

/** A browser_evaluate function that shows the banner once; returns "shown" or "no-page". */
export function bannerScript(text: string = TEXT): string {
  return `() => {
  if (!document.body) return "no-page";
  if (document.getElementById(${JSON.stringify(BANNER_ID)})) return "shown";
  const bar = document.createElement("div");
  bar.id = ${JSON.stringify(BANNER_ID)};
  bar.setAttribute("role", "status");
  bar.textContent = ${JSON.stringify(text)};
  bar.style.cssText = "position:fixed;top:0;left:0;right:0;z-index:2147483647;padding:10px 16px;font:500 14px/1.4 system-ui,sans-serif;background:#18181b;color:#fafafa;text-align:center";
  document.body.appendChild(bar);
  return "shown";
}`;
}

/** A browser_evaluate function that removes the banner if it is there; returns the page URL. */
export const BANNER_CLEAR = `() => {
  const bar = document.getElementById(${JSON.stringify(BANNER_ID)});
  if (bar) bar.remove();
  return location.href;
}`;
