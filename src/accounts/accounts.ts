// The current pipeline's way into the portal accounts of site.ts: which job the agent holds,
// by the run store. It owns no account rule.

import { belongs, held, mustRunbook, type ApplyingDeps } from "../applying/apply.ts";
import type { PipelineConfig } from "../pacing/config.ts";
import type { RunStore } from "../pipeline/store.ts";
import type { BrowserProxy } from "./browser-proxy.ts";
import type { MailSource } from "./mail.ts";
import * as site from "./site.ts";
import type { Vault } from "./vault.ts";

export { codes, links, registrableDomain, VERIFICATION_WINDOW_MINUTES, type Account, type AccountOutcome, type Filled, type Outcome, type Verification, type VerificationMail } from "./site.ts";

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

const siteDeps = (deps: AccountsDeps): site.SiteDeps => ({ vault: deps.vault, browser: deps.browser, mail: deps.mail, addresses: () => deps.config().accounts, mailFrom: deps.mailFrom, now: deps.now });

const heldBy = (store: RunStore, deps: AccountsDeps, agent: string, jobId: string) => (): site.SiteJob => {
  const app = held(store, agent, jobId);
  const runbook = mustRunbook(deps.applying, app);
  return { jobId, runbook, belongs: (host) => belongs(app, runbook, host), handOver: "flag the job with kind login" };
};

/** The account for the site open in the agent's browser. */
export const getAccount = async (store: RunStore, deps: AccountsDeps, agent: string, jobId: string): Promise<site.Account> =>
  site.getAccount(siteDeps(deps), heldBy(store, deps, agent, jobId));

/** Types the site's password into the focused password field; see site.ts. */
export const fillPassword = (store: RunStore, deps: AccountsDeps, agent: string, jobId: string, newPassword = false): Promise<site.Filled> =>
  site.fillPassword(siteDeps(deps), heldBy(store, deps, agent, jobId), newPassword);

/** Records what the site said to the password. */
export const accountOutcome = async (store: RunStore, deps: AccountsDeps, agent: string, jobId: string, outcome: site.Outcome): Promise<site.AccountOutcome> =>
  site.accountOutcome(siteDeps(deps), heldBy(store, deps, agent, jobId), outcome);

/** Moves the site's account to the reserve address. */
export const useReserveAddress = async (store: RunStore, deps: AccountsDeps, agent: string, jobId: string): Promise<site.Account> =>
  site.useReserveAddress(siteDeps(deps), heldBy(store, deps, agent, jobId));

/** The links and codes of recent mail from the job's application system. */
export const getVerification = async (store: RunStore, deps: AccountsDeps, agent: string, jobId: string, since: string): Promise<site.Verification> =>
  site.getVerification(siteDeps(deps), heldBy(store, deps, agent, jobId), since);
