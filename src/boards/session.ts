// Whether each job board's session in the agent's Chrome profile is still signed in, checked
// before a night by `otium login` and stored in runs/board-sessions.json. The agent never logs
// in, so a signed-out board gives a night nothing but a login wall.
// The check opens one page only a signed-in user sees (ACCOUNT_URL): staying on it means signed
// in, a login or authwall page or a password field means signed out, a security check means
// the board wants a human. The markers were checked by hand only and can drift.

import { existsSync, readFileSync } from "node:fs";

import { writeJsonAtomic } from "../files/atomic.ts";
import { SITES, type Site } from "./sites.ts";

/** A page only a signed-in user sees, per board. A signed-out browser is sent to a login page instead. */
export const ACCOUNT_URL: Record<Site, string> = {
  linkedin: "https://www.linkedin.com/feed/",
  xing: "https://www.xing.com/settings/account",
  stepstone: "https://www.stepstone.de/candidate/home",
  indeed: "https://de.indeed.com/account/view",
};

/** Signed in, signed out, or stopped at a security check. */
export type SessionStatus = "logged-in" | "logged-out" | "checkpoint";

/** What the browser shows after opening ACCOUNT_URL. */
export interface PageSnapshot {
  url: string;
  /** The visible text, enough to see a security check. */
  text: string;
  hasPasswordField: boolean;
}

/** A login, checkpoint or authwall page, by URL (the same shapes the browser proxy refuses typing on). */
const LOGIN_PATH = /\/(login|signin|sign-in|uas|checkpoint|challenge|auth|authwall|account\/login)(\/|\?|$)|^https?:\/\/(login|secure|auth)\./i;
/** A page that asks for a human, whatever its URL. */
const HUMAN_CHECK = /captcha|are you a human|additional verification required|verify you are (a )?human|security check|unusual activity|sicherheitsüberprüfung|sicherheitsabfrage|bestätigen sie, dass sie kein roboter/i;

/** Judges where the browser ended up after opening the board's ACCOUNT_URL. */
export function classifySession(site: Site, page: PageSnapshot): SessionStatus {
  if (HUMAN_CHECK.test(page.text) && !page.hasPasswordField) return "checkpoint";
  // Indeed sends a signed-in browser from /account/view on to its settings pages on secure.indeed.com,
  // a host the login rule below would otherwise read as a login page.
  if (site === "indeed" && !page.hasPasswordField && /^https:\/\/secure\.indeed\.com\/settings(\/|\?|$)/.test(page.url)) return "logged-in";
  if (page.hasPasswordField || LOGIN_PATH.test(page.url)) return "logged-out";
  // Stayed on the board's account page: signed in. Anywhere else on the board (its
  // landing page, a cookie wall) is not proof.
  const account = new URL(ACCOUNT_URL[site]);
  const at = URL.canParse(page.url) ? new URL(page.url) : null;
  return at !== null && at.hostname.replace(/^www\./, "") === account.hostname.replace(/^www\./, "") && at.pathname.startsWith(account.pathname.replace(/\/+$/, "")) ? "logged-in" : "logged-out";
}

/** One board's stored check: its status and when it was made. */
export interface SessionRecord {
  status: SessionStatus;
  /** ISO time of the check. */
  checkedAt: string;
}

/** Stored results by board; a board never checked is absent. */
export type Sessions = Partial<Record<Site, SessionRecord>>;

/** The stored result; a missing or unreadable file is no result. */
export function readSessions(path: string): Sessions {
  if (!existsSync(path)) return {};
  try {
    const doc = JSON.parse(readFileSync(path, "utf8")) as Record<string, unknown>;
    const out: Sessions = {};
    for (const site of SITES) {
      const r = doc[site] as { status?: unknown; checkedAt?: unknown } | undefined;
      if (r && (r.status === "logged-in" || r.status === "logged-out" || r.status === "checkpoint") && typeof r.checkedAt === "string") {
        out[site] = { status: r.status, checkedAt: r.checkedAt };
      }
    }
    return out;
  } catch {
    return {};
  }
}

/** Stores one board's result next to the others. */
export function writeSession(path: string, site: Site, record: SessionRecord): void {
  const all = readSessions(path);
  all[site] = record;
  writeJsonAtomic(path, all);
}

/** A result older than this says nothing about tonight. */
export const SESSION_FRESH_HOURS = 48;

/** Hours from the check to `now`. */
export function sessionAgeHours(record: SessionRecord, now: Date): number {
  return Math.max(0, (now.getTime() - Date.parse(record.checkedAt)) / 3_600_000);
}

/** "3 h ago", "2 days ago". */
export function ago(hours: number): string {
  if (hours < 1) return "just now";
  if (hours < 48) return `${Math.round(hours)} h ago`;
  return `${Math.round(hours / 24)} days ago`;
}
