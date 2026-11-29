// `otium login [board ...]`: the login preflight. Opens the agent's Chrome profile in
// a visible window, looks at each job board's account page, and for a board that is signed
// out waits while the user signs in by hand (the autopilot never logs in). The result of each
// board goes to runs/board-sessions.json, which doctor, the dashboard and the run read.
//
// The page driving is behind BoardPage so the loop is tested without a browser;
// src/cli/login-browser.ts is the Playwright adapter.

import { ACCOUNT_URL, classifySession, writeSession, type PageSnapshot, type SessionStatus } from "../boards/session.ts";
import type { Site } from "../boards/sites.ts";

export interface BoardPage {
  goto(url: string): Promise<void>;
  snapshot(): Promise<PageSnapshot>;
}

export interface LoginDeps {
  page: BoardPage;
  say(message: string): void;
  sleep(ms: number): Promise<void>;
  now(): Date;
  /** True once the user chose to skip the board being waited on. */
  skipped(): boolean;
  /** Where the results go (runs/board-sessions.json). */
  file: string;
}

export interface LoginOptions {
  /** How long to wait for the user on one board. */
  waitMs: number;
  pollMs: number;
  /** Look only: record what each board shows and wait for nobody. */
  checkOnly?: boolean;
  /** Origins that replace a board's own, as in the pipeline (the mock site in tests). */
  accountUrl?: (site: Site) => string;
}

export interface LoginResult {
  site: Site;
  status: SessionStatus;
  /** The user signed in during this run. */
  signedIn: boolean;
}

/** A page that could be the one after a finished sign-in: off any login page, no password field, no security check. */
function settled(site: Site, page: PageSnapshot): boolean {
  return classifySession(site, { ...page, url: page.url }) !== "checkpoint" && !page.hasPasswordField && !/\/(login|signin|sign-in|uas|checkpoint|challenge|auth|authwall)(\/|\?|$)|^https?:\/\/(login|secure|auth)\./i.test(page.url);
}

/** Looks at each board and waits for the user to sign in on the ones signed out; the user can skip a board. */
export async function runLogin(sites: Site[], deps: LoginDeps, options: LoginOptions): Promise<LoginResult[]> {
  const account = options.accountUrl ?? ((site: Site) => ACCOUNT_URL[site]);
  const results: LoginResult[] = [];
  for (const site of sites) {
    await deps.page.goto(account(site));
    let status = classifySession(site, await deps.page.snapshot());
    let signedIn = false;
    if (status !== "logged-in" && !options.checkOnly) {
      deps.say(
        status === "checkpoint"
          ? `${site} shows a security check. Solve it in the window. Waiting up to ${Math.round(options.waitMs / 60_000)} minutes (Enter skips ${site}).`
          : `${site}: signed out. Sign in in the window. Waiting up to ${Math.round(options.waitMs / 60_000)} minutes (Enter skips ${site}).`,
      );
      const deadline = deps.now().getTime() + options.waitMs;
      let calm = 0;
      while (deps.now().getTime() < deadline && !deps.skipped()) {
        await deps.sleep(options.pollMs);
        // Do not touch the page while the user types: only when it has looked finished for
        // three looks in a row is the account page opened to confirm.
        calm = settled(site, await deps.page.snapshot()) ? calm + 1 : 0;
        if (calm < 3) continue;
        await deps.page.goto(account(site));
        status = classifySession(site, await deps.page.snapshot());
        calm = 0;
        if (status === "logged-in") {
          signedIn = true;
          break;
        }
      }
    }
    writeSession(deps.file, site, { status, checkedAt: deps.now().toISOString() });
    deps.say(status === "logged-in" ? `${site}: signed in${signedIn ? " (just now)" : ""}.` : `${site}: ${status === "checkpoint" ? "security check" : "signed out"}; its pages are left alone tonight.`);
    results.push({ site, status, signedIn });
  }
  return results;
}
