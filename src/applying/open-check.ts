// The open check: right before a job enters the applying phase, a deterministic request
// checks its posting is still open, by status code and by the system's known closed-posting
// redirects (Greenhouse sends a closed posting to the board with ?error=true). It does not
// read the page.

import type { Runbook } from "./runbook.ts";
import { errorMessage } from "../util/error.ts";

/** The outcome of the check; unknown never blocks applying. */
export interface OpenCheck {
  /** open: apply. closed: the posting is gone. unknown: the check could not tell (network error, bot wall, 5xx). */
  status: "open" | "closed" | "unknown";
  /** The URL the check ended on. */
  url: string;
  httpStatus: number | null;
  detail: string;
}

const MAX_REDIRECTS = 5;
const TIMEOUT_MS = 20_000;

/** Requests `url` without following redirects blindly (at most five, 20 s each); never throws, a network failure is reported as unknown. */
export async function checkOpen(url: string, runbook: Runbook): Promise<OpenCheck> {
  let at = url;
  try {
    for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
      const res = await fetch(at, { redirect: "manual", signal: AbortSignal.timeout(TIMEOUT_MS) });
      await res.body?.cancel();
      if (runbook.closed.statuses.includes(res.status)) {
        return { status: "closed", url: at, httpStatus: res.status, detail: `the posting answers HTTP ${res.status}` };
      }
      const location = res.headers.get("location");
      if (res.status >= 300 && res.status < 400 && location) {
        const next = new URL(location, at);
        const marker = Object.entries(runbook.closed.redirectQuery).find(([k, v]) => next.searchParams.get(k) === v);
        if (marker) {
          return {
            status: "closed",
            url: next.toString(),
            httpStatus: res.status,
            detail: `the posting redirects to ${next.pathname}?${marker[0]}=${marker[1]}, ${runbook.system}'s closed-posting page`,
          };
        }
        at = next.toString();
        continue;
      }
      if (res.ok) return { status: "open", url: at, httpStatus: res.status, detail: `the posting answers HTTP ${res.status}` };
      return { status: "unknown", url: at, httpStatus: res.status, detail: `the posting answers HTTP ${res.status}` };
    }
    return { status: "unknown", url: at, httpStatus: null, detail: `more than ${MAX_REDIRECTS} redirects` };
  } catch (error) {
    return { status: "unknown", url: at, httpStatus: null, detail: errorMessage(error) };
  }
}
