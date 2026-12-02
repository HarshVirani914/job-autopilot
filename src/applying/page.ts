// What is read of the page open in the agent's browser, and whether it belongs to a job. Owns
// the capture script and the host rule; it knows nothing of runs or job states.

import { ApplyingError, coversHost, type Runbook } from "./runbook.ts";

/** The browser as the proof of a submission needs it. */
export interface PageBrowser {
  callTool(name: string, args: Record<string, unknown>, options?: { redact?: boolean }): Promise<{ isError: boolean; text: string; images: string[] }>;
  scrub(text: string): Promise<string>;
}

const PNG_MAGIC = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

/** Decodes a base64 PNG (a data URL is fine); throws ApplyingError when it is not a PNG. */
export function decodePng(base64: string): Buffer {
  const data = Buffer.from(base64.replace(/^data:image\/png;base64,/, ""), "base64");
  if (data.length < PNG_MAGIC.length || !data.subarray(0, PNG_MAGIC.length).equals(PNG_MAGIC)) {
    throw new ApplyingError("The screenshot is not a base64 PNG.");
  }
  return data;
}

// Run in the page: its URL and HTML. The answer is base64 so no JSON escaping can break
// it on the way back; it is decoded and redacted here, not in the proxy.
const CAPTURE = `() => {
  const info = { url: String(location.href), html: document.documentElement.outerHTML };
  return "AUTOPILOT_PAGE_" + btoa(unescape(encodeURIComponent(JSON.stringify(info))));
}`;

/** The URL and HTML of the page open in the agent's browser, with the vault's passwords replaced. */
export async function capturePage(browser: PageBrowser): Promise<{ url: string; html: string }> {
  const res = await browser.callTool("browser_evaluate", { function: CAPTURE }, { redact: false });
  const encoded = /AUTOPILOT_PAGE_([A-Za-z0-9+/=]+)/.exec(res.text)?.[1];
  if (res.isError || !encoded) throw new ApplyingError("Cannot read the page open in the browser.");
  const info = JSON.parse(Buffer.from(encoded, "base64").toString("utf8")) as { url: string; html: string };
  return { url: await browser.scrub(info.url), html: await browser.scrub(info.html) };
}

/** Whether `host` is the job's apply host or one of its runbook's hosts. */
export function belongs(app: { applyUrl: string }, runbook: Runbook, host: string): boolean {
  if (host === "") return false;
  try {
    if (new URL(app.applyUrl).host.toLowerCase() === host) return true;
  } catch {
    // No usable apply URL: only the runbook's hosts.
  }
  return coversHost(runbook, host);
}

