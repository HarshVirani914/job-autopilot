// ATS accounts and verification mail (issue #23; spec "Secrets and the vault",
// "Accounts and email", "Mail"). The applying agent creates a candidate account on a
// site (Workday, SuccessFactors and similar) with the dedicated Mailflare address, gets
// the password typed for it by fill_password, and reads the verification link or code
// through get_verification. The site is always the host of the page open in the
// agent's browser, and it must belong to the job the agent holds: a page elsewhere can
// never have a password typed into it or see another site's mail.

import { belongs, held, mustRunbook, type ApplyingDeps } from "../applying/apply.ts";
import { fromSender, type Runbook } from "../applying/runbook.ts";
import type { PipelineConfig } from "../pacing/config.ts";
import type { Application, RunStore } from "../pipeline/store.ts";
import type { BrowserProxy } from "./browser-proxy.ts";
import type { MailSource } from "./mailflare.ts";
import { AccountsError, type Vault } from "./vault.ts";

/** How far back get_verification reads mail: a verification mail comes within minutes. */
export const VERIFICATION_WINDOW_MINUTES = 30;

export interface AccountsDeps {
  vault: Vault;
  browser: BrowserProxy | null;
  mail: MailSource | null;
  /** The pipeline config, read on every call, for the account addresses. */
  config: () => PipelineConfig;
  /** Per system, senders that replace the runbook's mail_from (AUTOPILOT_{SYSTEM}_MAIL_FROM), for the mock site. */
  mailFrom: Partial<Record<string, string[]>>;
  applying: ApplyingDeps;
  now: () => Date;
}

export interface Account {
  site: string;
  /** The address the account was created with, or will be. */
  email: string;
  /** Whether the vault has an entry for the site (the account was created). */
  exists: boolean;
  created: string | null;
  /** Whether the site has taken the password: a confirmed sign-up or sign-in, or the user set it. */
  confirmed: boolean;
  reserve: boolean;
  /** Whether a reserve address is configured and not yet used for this site. */
  reserveAvailable: boolean;
}

/** The account for the site open in the agent's browser. */
export async function getAccount(store: RunStore, deps: AccountsDeps, agent: string, jobId: string): Promise<Account> {
  const { site } = await siteOfPage(store, deps, agent, jobId);
  return describe(deps, site);
}

export interface Filled {
  site: string;
  email: string;
  /** true when the vault entry was made by this call: create the account with this email. */
  created: boolean;
}

// One fill_password at a time: two agent sessions typing into one page at once mixed
// their keys into one field (Siemens, 2026-11-23).
let typing: Promise<unknown> = Promise.resolve();

/**
 * Types the site's password into the focused password field of the agent's page,
 * creating the vault entry (address and a new password) on first use. With
 * `newPassword`, for a site's reset form, the site gets a new password first (once per
 * reset). Whatever the field held is cleared first. The password is never returned.
 */
export function fillPassword(store: RunStore, deps: AccountsDeps, agent: string, jobId: string, newPassword = false): Promise<Filled> {
  const run = typing.then(() => typePassword(store, deps, agent, jobId, newPassword));
  typing = run.catch(() => undefined);
  return run;
}

async function typePassword(store: RunStore, deps: AccountsDeps, agent: string, jobId: string, newPassword: boolean): Promise<Filled> {
  const browser = mustBrowser(deps);
  const { site, page } = await siteOfPage(store, deps, agent, jobId);
  if (page.tag !== "INPUT" || page.type !== "password") {
    throw new AccountsError("The focused element is not a password field; click into the password field first.");
  }
  const { address } = deps.config().accounts;
  if (!address) throw new AccountsError("No account address is set (accounts.address in pipeline.yml of the user data directory); flag the job with kind login.");
  const { entry, created } = newPassword ? await deps.vault.newPassword(site, address) : await deps.vault.ensure(site, address);
  const password = await deps.vault.password(site);
  if (page.length) {
    for (const key of ["ControlOrMeta+A", "Backspace"]) {
      const pressed = await browser.callTool("browser_press_key", { key });
      if (pressed.isError) throw new AccountsError("The browser refused a key press while clearing the field; click into it and try again.");
    }
    const cleared = await probe(browser);
    if (cleared.host !== site || cleared.type !== "password" || cleared.length !== 0) {
      throw new AccountsError("The password field could not be cleared; click into it, empty it and try again.");
    }
  }
  for (const key of password) {
    const pressed = await browser.callTool("browser_press_key", { key });
    if (pressed.isError) throw new AccountsError("The browser refused a key press; the field may be half filled, so clear it and try again.");
  }
  const after = await probe(browser);
  if (after.host !== site || after.tag !== "INPUT" || after.type !== "password" || after.length !== password.length) {
    throw new AccountsError(
      `The password did not land in one field (the focused field now holds ${after.length ?? "no"} characters, expected ${password.length}); clear the field and try again.`,
    );
  }
  return { site, email: entry.email, created };
}

export type Outcome = "signed-up" | "signed-in" | "rejected";

export interface AccountOutcome extends Account {
  /** What to do now. */
  next: string;
}

/**
 * What the site said to the password: a sign-up or sign-in it took confirms the account;
 * a rejected sign-in forgets an account that was never confirmed (its registration did
 * not go through), or sends a confirmed one to the site's password reset.
 */
export async function accountOutcome(store: RunStore, deps: AccountsDeps, agent: string, jobId: string, outcome: Outcome): Promise<AccountOutcome> {
  const { site } = await siteOfPage(store, deps, agent, jobId);
  const entry = await deps.vault.entry(site);
  if (!entry) throw new AccountsError(`There is no account for ${site} yet: register with get_account's email and fill_password.`);
  if (outcome !== "rejected") {
    await deps.vault.confirm(site);
    return { ...(await describe(deps, site)), next: "Go on with the application." };
  }
  if (entry.resetting) {
    return {
      ...(await describe(deps, site)),
      next: `The site rejected the password after a reset too: flag the job with kind login. The user sets the password with scripts/autopilot.sh vault set ${site}.`,
    };
  }
  if (!entry.confirmed) {
    await deps.vault.forget(site);
    return {
      ...(await describe(deps, site)),
      next:
        "The account was never confirmed, so its registration did not go through: register again with this email and fill_password. If the site says the address is already registered, use its forgot-password link instead: get_verification for the mail, open its link, then fill_password with new_password true in the new password field and its confirmation.",
    };
  }
  return {
    ...(await describe(deps, site)),
    next: "Reset the password: the site's forgot-password link with this email, get_verification for the mail, open its link, then fill_password with new_password true in the new password field and its confirmation. Sign in and call account_outcome signed-in.",
  };
}

/**
 * Moves the site's account to the reserve address with a new password, when the site
 * blocked the first address. Refused when no reserve is configured or it is in use.
 */
export async function useReserveAddress(store: RunStore, deps: AccountsDeps, agent: string, jobId: string): Promise<Account> {
  const { site } = await siteOfPage(store, deps, agent, jobId);
  const { reserve } = deps.config().accounts;
  if (!reserve) throw new AccountsError("No reserve address is set (pipeline.yml accounts.reserve); flag the job with kind login.");
  const current = await deps.vault.entry(site);
  if (current?.email.toLowerCase() === reserve.toLowerCase()) {
    throw new AccountsError(`${site} already uses the reserve address ${reserve}; flag the job with kind login.`);
  }
  await deps.vault.ensure(site, reserve, true);
  return describe(deps, site);
}

export interface VerificationMail {
  receivedAt: string;
  /** Links in the mail that lead to the job's own site. */
  links: string[];
  /** Codes in the mail: numbers of 6 to 8 digits, or 4 to 8 on a line that mentions a code. */
  codes: string[];
}

export interface Verification {
  site: string;
  email: string;
  senders: string[];
  since: string;
  until: string;
  mails: VerificationMail[];
}

/**
 * The links and codes in mail from the job's application system to the site's account
 * address, received from `since` until now. `since` may lie at most 30 minutes back.
 * Nothing else of the mail is returned.
 */
export async function getVerification(store: RunStore, deps: AccountsDeps, agent: string, jobId: string, since: string): Promise<Verification> {
  const { site, app, runbook } = await siteOfPage(store, deps, agent, jobId);
  const now = deps.now();
  const from = new Date(since);
  if (Number.isNaN(from.getTime())) throw new AccountsError(`since is not a timestamp: ${since}`);
  if (from.getTime() > now.getTime() + 60_000) throw new AccountsError(`since (${since}) is in the future.`);
  if (now.getTime() - from.getTime() > VERIFICATION_WINDOW_MINUTES * 60_000) {
    throw new AccountsError(`since may lie at most ${VERIFICATION_WINDOW_MINUTES} minutes back; give the time the account was created or the mail was requested.`);
  }
  const named = deps.mailFrom[runbook.system] ?? runbook.mailFrom;
  // A runbook without mail_from (the generic one, for a company portal) reads mail from
  // the portal's own domain only.
  const senders = named.length > 0 ? named : [`@${registrableDomain(site)}`];
  const entry = await deps.vault.entry(site);
  if (!entry) throw new AccountsError(`There is no account for ${site} yet; create it with fill_password first.`);
  if (!deps.mail) throw new AccountsError("Mailflare is not configured (MAILFLARE_MCP_URL and MAILFLARE_MCP_KEY).");
  const mails = await deps.mail.find({ to: entry.email, since: from, until: now, from: (address) => fromSender(senders, address) });
  return {
    site,
    email: entry.email,
    senders,
    since: from.toISOString(),
    until: now.toISOString(),
    mails: mails.map((m) => ({ receivedAt: m.receivedAt, links: links(m.text, (host) => belongs(app, runbook, host)), codes: codes(m.text) })),
  };
}

interface Page {
  host: string;
  tag: string | null;
  type: string | null;
  length: number | null;
}

/** The site of the page open in the agent's browser, refused unless it belongs to the job the agent holds. */
async function siteOfPage(
  store: RunStore,
  deps: AccountsDeps,
  agent: string,
  jobId: string,
): Promise<{ site: string; page: Page; app: Application; runbook: Runbook }> {
  const app = held(store, agent, jobId);
  const runbook = mustRunbook(deps.applying, app);
  const page = await probe(mustBrowser(deps));
  if (!belongs(app, runbook, page.host)) {
    throw new AccountsError(`The page open in the browser (${page.host}) is not on job ${jobId}'s site; accounts are used only there.`);
  }
  return { site: page.host, page, app, runbook };
}

// Run in the page: what is focused, and how many characters it holds, never its value.
// The answer is base64 so no JSON escaping can break it on the way back.
const PROBE = `() => {
  const a = document.activeElement;
  const info = {
    url: String(location.href),
    tag: a ? String(a.tagName) : null,
    type: a && typeof a.type === "string" ? a.type.toLowerCase() : null,
    length: a && typeof a.value === "string" ? a.value.length : null,
  };
  return "AUTOPILOT_PROBE_" + btoa(unescape(encodeURIComponent(JSON.stringify(info))));
}`;

async function probe(browser: BrowserProxy): Promise<Page> {
  const res = await browser.callTool("browser_evaluate", { function: PROBE });
  const encoded = /AUTOPILOT_PROBE_([A-Za-z0-9+/=]+)/.exec(res.text)?.[1];
  if (res.isError || !encoded) throw new AccountsError("Cannot read the page open in the browser.");
  const info = JSON.parse(Buffer.from(encoded, "base64").toString("utf8")) as { url: string; tag: string | null; type: string | null; length: number | null };
  let host = "";
  try {
    host = new URL(info.url).host.toLowerCase();
  } catch {
    // about:blank and the like: no site.
  }
  return { host, tag: info.tag?.toUpperCase() ?? null, type: info.type, length: info.length };
}

async function describe(deps: AccountsDeps, site: string): Promise<Account> {
  const { address, reserve } = deps.config().accounts;
  const entry = await deps.vault.entry(site);
  const onReserve = reserve !== null && entry?.email.toLowerCase() === reserve.toLowerCase();
  return {
    site,
    email: entry?.email ?? address,
    exists: entry !== undefined,
    created: entry?.created ?? null,
    confirmed: entry?.confirmed !== undefined,
    reserve: onReserve,
    reserveAvailable: reserve !== null && !onReserve,
  };
}

function mustBrowser(deps: AccountsDeps): BrowserProxy {
  if (!deps.browser) throw new AccountsError("The browser proxy is not configured (AUTOPILOT_BROWSER_UPSTREAM).");
  return deps.browser;
}

/** Second-level labels under which a country code registers names (example.co.uk, example.com.au). */
const SECOND_LEVEL = new Set(["co", "com", "ac", "gov", "org", "net", "edu", "ne", "or", "gv"]);

/**
 * The domain a host is registered under, which a portal's mail comes from:
 * jobs.example.com and careers.example.com give example.com, tas-acme.taleo.net gives
 * taleo.net, jobs.example.co.uk gives example.co.uk. The port is dropped; an IP address is
 * kept whole.
 */
export function registrableDomain(host: string): string {
  const name = host.toLowerCase().replace(/:\d+$/, "").replace(/^\[|\]$/g, "");
  if (/^[\d.]+$/.test(name) || name.includes(":")) return name;
  const labels = name.split(".").filter((l) => l !== "");
  const tld = labels.at(-1) ?? "";
  const second = labels.at(-2) ?? "";
  const keep = labels.length >= 3 && tld.length === 2 && SECOND_LEVEL.has(second) ? 3 : 2;
  return labels.slice(-keep).join(".");
}

/** The http(s) links in `text` whose host passes `keep`, in order, without repeats. */
export function links(text: string, keep: (host: string) => boolean): string[] {
  const found = new Set<string>();
  for (const m of text.matchAll(/https?:\/\/[^\s<>"'()[\]{}]+/g)) {
    const url = m[0].replace(/[.,;:!?]+$/, "");
    try {
      if (keep(new URL(url).host.toLowerCase())) found.add(url);
    } catch {
      // Not a URL after all.
    }
  }
  return [...found];
}

/** Verification codes in `text`: 6 to 8 digits anywhere, 4 or 5 on a line that says "code". Links are skipped. */
export function codes(text: string): string[] {
  const found = new Set<string>();
  for (const line of text.replace(/https?:\/\/\S+/g, " ").split(/\r?\n/)) {
    const short = /code/i.test(line);
    for (const m of line.matchAll(/(?<![\d-])(\d{4,8})(?![\d-])/g)) {
      const digits = m[1] as string;
      if (digits.length >= 6 || short) found.add(digits);
    }
  }
  return [...found];
}
