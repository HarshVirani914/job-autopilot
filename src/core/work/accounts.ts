// The apply task's account commands: on a company portal that needs an account the agent
// signs up or in with the dedicated address, has the password typed and reads the
// verification link or code. The rules are accounts/site.ts's; this file ties them to a task.

import { z } from "zod";

import { accountOutcome, fillPassword, getAccount, getVerification, useReserveAddress, VERIFICATION_WINDOW_MINUTES, type SiteDeps, type SiteJob } from "../../accounts/site.ts";
import { AccountsError } from "../../accounts/vault.ts";
import { ApplyingError } from "../../applying/runbook.ts";
import type { Command } from "../command.ts";
import { Refusal } from "../refusal.ts";
import type { Change } from "../runs.ts";
import type { Task } from "../tasks.ts";
import type { Toolkit } from "./stage.ts";

/** Everything of the account rules but the clock; null in a process without the vault. */
export type Accounts = Omit<SiteDeps, "now"> | null;

export const HAND_OVER = "report the task needs_you";

const account = {
  site: z.string(),
  email: z.string(),
  exists: z.boolean(),
  created: z.string().nullable(),
  confirmed: z.boolean(),
  reserve: z.boolean(),
  reserveAvailable: z.boolean(),
};

/** The words of a refusal reach the agent; anything else could carry what it must not read. */
async function refusing<T>(work: () => Promise<T>): Promise<T> {
  try {
    return await work();
  } catch (error) {
    if (error instanceof AccountsError || error instanceof ApplyingError || error instanceof Refusal) throw new Refusal(error.message);
    console.error(`account command failed: ${error instanceof Error ? error.name : typeof error}`);
    throw new Refusal("The account command failed unexpectedly.");
  }
}

export function accountCommands<U>(kit: Toolkit<U>, held: (change: Change, task: Task, user: U) => { accounts: Accounts; job: Omit<SiteJob, "handOver" | "jobId"> }): Command[] {
  const command = <I extends z.ZodRawShape, O extends z.ZodRawShape>(
    definition: { name: string; title: string; description: string; input: I; output: O },
    work: (deps: SiteDeps, job: () => SiteJob, input: z.output<z.ZodObject<I>>) => Promise<object>,
  ): Command =>
    kit.slow(
      { ...definition, output: z.strictObject(definition.output) },
      {
        start(change, task, user, input) {
          const { accounts, job } = held(change, task, user);
          if (!accounts) throw new Refusal(`Accounts are used only through the service that holds the vault; ${HAND_OVER}.`);
          const at = new Date(change.at);
          return { deps: { ...accounts, now: () => at }, job: { ...job, jobId: task.jobId, handOver: HAND_OVER }, input };
        },
        work: ({ deps, job, input }) => refusing(() => work(deps, () => job, input)),
        record: () => undefined,
      },
    );
  return [
    command(
      {
        name: "get_account",
        title: "Account for this site",
        description:
          "The candidate account for the site open in the browser, which must be the job's own site. email is the address to sign in or up with, never the user's own. exists false: sign up with it and fill_password. confirmed false: the site has not taken the password yet. After every sign-up or sign-in, say what the site answered with account_outcome. The password is never shown.",
        input: {},
        output: account,
      },
      (deps, job) => getAccount(deps, job),
    ),
    command(
      {
        name: "fill_password",
        title: "Type the site's password",
        description:
          "Click into the password field first: this empties it and types the site's password from the vault, making the account's entry on first use (created true: sign up with the email returned). Call it again for a confirm-password field and every later sign-in; on a password-reset form pass new_password true for the new password and again for its confirmation. Refused unless a password field on the job's own site is focused.",
        input: { new_password: z.boolean().optional().describe("true on a password-reset form only.") },
        output: { site: z.string(), email: z.string(), created: z.boolean() },
      },
      (deps, job, input) => fillPassword(deps, job, input.new_password === true),
    ),
    command(
      {
        name: "account_outcome",
        title: "What the site said to the password",
        description:
          "After every sign-up or sign-in, with the site's page still open: signed-up when it confirmed the new account or sent its verification mail, signed-in when you are in, rejected when it refused the email and password. Follow next.",
        input: { outcome: z.enum(["signed-up", "signed-in", "rejected"]) },
        output: { ...account, next: z.string() },
      },
      (deps, job, input) => accountOutcome(deps, job, input.outcome),
    ),
    command(
      {
        name: "use_reserve_address",
        title: "Use the reserve address",
        description: "Only when the site refuses the account address: move the site's account to the reserve address with a new password, then sign up again with the email returned.",
        input: {},
        output: account,
      },
      (deps, job) => useReserveAddress(deps, job),
    ),
    command(
      {
        name: "get_verification",
        title: "Verification link or code",
        description: `The links to the job's own site and the codes in mail to the site's account address from its application system, received from since until now; nothing else of the mail. since is when you sent the form, at most ${VERIFICATION_WINDOW_MINUTES} minutes back. No mail yet: wait a minute and ask again, and report the task needs_you after about ten.`,
        input: { since: z.string().min(1).describe("ISO timestamp.") },
        output: {
          site: z.string(),
          email: z.string(),
          senders: z.array(z.string()),
          since: z.string(),
          until: z.string(),
          mails: z.array(z.strictObject({ receivedAt: z.string(), links: z.array(z.string()), codes: z.array(z.string()) })),
        },
      },
      (deps, job, input) => getVerification(deps, job, input.since),
    ),
  ];
}
