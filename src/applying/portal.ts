// A company portal's sign-in is the agent's job, not the user's: it makes the candidate
// account with the dedicated address (get_account, fill_password, get_verification). The
// rules classify_landing, next_application and flag_job share for it are here.

import { siteOfUrl, type SiteOrigins } from "../boards/sites.ts";
import { findRunbook, GENERIC, loadRunbook } from "./runbook.ts";

/** What the sign-in rules need: runbooks, board origins and the vault's account lookup. */
export interface SignInContext {
  runbooksDir: string;
  origins: SiteOrigins | undefined;
  /** Whether the vault has an account for a host; null when the agent cannot make accounts (no vault key). */
  hasAccount: ((host: string) => Promise<boolean | null>) | undefined;
}

/**
 * Whether signing in at `url` is still for the agent to do: not on a job board (those are
 * the user's own accounts), not on a system whose runbook makes no accounts (JOIN mails the user's
 * own address), and no account made for that host yet. Once there is one, a sign-in it
 * cannot get through (a phone code, no mail) is the user's. `system` is the job's, once known.
 */
export async function agentSignsIn(ctx: SignInContext, url: string, system: string | null): Promise<boolean> {
  if (!ctx.hasAccount || !URL.canParse(url) || siteOfUrl(url, ctx.origins) !== null) return false;
  const runbook = findRunbook(ctx.runbooksDir, "", url) ?? (system === null ? undefined : loadRunbook(ctx.runbooksDir, system));
  if (runbook && runbook.system !== GENERIC && runbook.mailFrom.length === 0) return false;
  return (await ctx.hasAccount(new URL(url).host.toLowerCase())) === false;
}

/** The posting numbers in a URL's query (folderId=529810, job=MER000492O), tracking left out. */
function postingIds(url: string): string[] {
  const found = new Set<string>();
  for (const [key, value] of new URL(url).searchParams) {
    if (key.toLowerCase().startsWith("utm_")) continue;
    for (const m of value.matchAll(/[\w-]*\d{3}[\w-]*/g)) found.add(m[0]);
  }
  return [...found].sort();
}

/**
 * Whether the URL says which job it is for, so it can be opened again and compared. A
 * portal's session page (Taleo's .../flow.jsf) is the same for every job.
 */
export function namesPosting(url: string): boolean {
  return URL.canParse(url) && (postingIds(url).length > 0 || /\d{3}/.test(new URL(url).pathname));
}

/** Whether two URLs on one portal path are for the same posting, going by their queries. */
export function samePostingIds(a: string, b: string): boolean {
  return postingIds(a).join(" ") === postingIds(b).join(" ");
}
