// What the login preflight (src/cli/login.ts) means for a night: a board whose stored
// session is signed out, or sat at a security check, is stopped for the night when the run
// starts, so the agent leaves it alone, `next_application` passes its postings over and
// get_board_searches lists it as stopped with the reason, instead of the first page ending
// in a login wall. A board never checked, or checked long ago, is left as it is.

import type { PipelineConfig } from "../pacing/config.ts";
import type { SiteLimits } from "../pacing/limits.ts";
import { ago, readSessions, SESSION_FRESH_HOURS, sessionAgeHours } from "./session.ts";

/** Where the stored sessions are, the pacing state to stop boards in, and the clock. */
export interface PreflightOptions {
  /** runs/board-sessions.json. */
  sessionsPath: string;
  limits: SiteLimits;
  config: PipelineConfig;
  now: Date;
}

/** Stops each board the fresh stored result says is signed out; returns the boards stopped. */
export function stopSignedOutBoards(opts: PreflightOptions): string[] {
  const stopped: string[] = [];
  for (const [site, record] of Object.entries(readSessions(opts.sessionsPath))) {
    if (record.status === "logged-in" || sessionAgeHours(record, opts.now) > SESSION_FRESH_HOURS) continue;
    const kind = record.status === "checkpoint" ? "checkpoint" : "login";
    const detail = `${record.status === "checkpoint" ? "a security check" : "signed out"} when checked ${ago(sessionAgeHours(record, opts.now))}; sign in with otium login`;
    const { first } = opts.limits.report(opts.config, site as never, kind, detail);
    if (first) stopped.push(site);
  }
  return stopped;
}
