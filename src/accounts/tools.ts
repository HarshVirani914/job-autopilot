// The account tools of the pipeline server (issue #23): the account for the page the
// applying agent is on, typing its password, switching a blocked site to the reserve
// address, and reading the verification link or code. No tool returns a password.

import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod";

import { ApplyingError } from "../applying/runbook.ts";
import { PipelineConfigError } from "../pacing/config.ts";
import { StateError, type RunStore } from "../pipeline/store.ts";
import { accountOutcome, fillPassword, getAccount, getVerification, useReserveAddress, VERIFICATION_WINDOW_MINUTES, type AccountsDeps } from "./accounts.ts";
import { AccountsError } from "./vault.ts";

const agent = z.string().min(1).describe("The calling agent's own name; only the agent applying to the job may use its account.");
const jobId = z.string().min(1);

const accountShape = {
  site: z.string(),
  email: z.string(),
  exists: z.boolean(),
  created: z.string().nullable(),
  confirmed: z.boolean(),
  reserve: z.boolean(),
  reserveAvailable: z.boolean(),
};

export function registerAccountTools(server: McpServer, store: RunStore, deps: AccountsDeps): void {
  server.registerTool(
    "get_account",
    {
      title: "Account for this site",
      description:
        "For the job you are applying to, read the candidate account for the site open in the browser (the page's host; it must be the job's own site). email is the address to sign in or sign up with: the dedicated Mailflare address, never the user's own. exists false means no account was created here yet: create one with this email and fill_password. exists true but the sign-in says there is no such account (a portal host shared by several employers, such as career55.sapsf.eu): register with the same email and fill_password; it is the same password. confirmed false means the site has not taken the password yet. After every sign-up or sign-in, tell the pipeline what the site said with account_outcome. The password is never shown; fill_password types it.",
      inputSchema: { agent, job_id: jobId },
      outputSchema: accountShape,
      annotations: { readOnlyHint: true },
    },
    ({ agent, job_id }) => guarded(async () => result({ ...(await getAccount(store, deps, agent, job_id)) })),
  );

  server.registerTool(
    "fill_password",
    {
      title: "Type the site's password",
      description:
        "Click into the password field first, then call this: it empties the focused field of the page open in the browser and types the site's password from the vault into it. On the first call for a site it takes the user's fixed password (or a new 16-character one when they set none) and stores it for the site with the account email (created true): use that email in the sign-up form. Call it again for a confirm-password field and for every later sign-in. On a site's password-reset form (reached through its forgot-password mail), pass new_password true for the new password and again for its confirmation: the first call makes the site's new password (created true). The password is never returned and is shown as <secret> in browser snapshots. Refused unless the focused element is a password field on the job's own site.",
      inputSchema: {
        agent,
        job_id: jobId,
        new_password: z.boolean().optional().describe("true on a password-reset form only: type the site's new password."),
      },
      outputSchema: { site: z.string(), email: z.string(), created: z.boolean() },
    },
    ({ agent, job_id, new_password }) => guarded(async () => result({ ...(await fillPassword(store, deps, agent, job_id, new_password === true)) })),
  );

  server.registerTool(
    "account_outcome",
    {
      title: "What the site said to the password",
      description:
        "Call after every sign-up or sign-in on the job's site, with the site's page still open: signed-up when the site confirmed the new account (or sent its verification mail), signed-in when you are in, rejected when it refused the email and password. A confirmed account is kept; a rejected one that was never confirmed is forgotten so you register again; a rejected confirmed one goes to the site's password reset. Follow next.",
      inputSchema: { agent, job_id: jobId, outcome: z.enum(["signed-up", "signed-in", "rejected"]) },
      outputSchema: { ...accountShape, next: z.string() },
    },
    ({ agent, job_id, outcome }) => guarded(async () => result({ ...(await accountOutcome(store, deps, agent, job_id, outcome)) })),
  );

  server.registerTool(
    "use_reserve_address",
    {
      title: "Use the reserve address",
      description:
        "Only when the site refuses the account address (blocked, or taken by an account you cannot use): move this site's account to the reserve Mailflare address with a new password, then sign up again with the email returned and fill_password. Refused when no reserve address is configured or the site already uses it: then flag the job with kind login.",
      inputSchema: { agent, job_id: jobId },
      outputSchema: accountShape,
    },
    ({ agent, job_id }) => guarded(async () => result({ ...(await useReserveAddress(store, deps, agent, job_id)) })),
  );

  server.registerTool(
    "get_verification",
    {
      title: "Verification link or code",
      description: `After creating an account or asking a site for a code: the links and codes in mail to the site's account address from the job's application system (the runbook's mail_from; under the generic runbook, the portal's own domain, e.g. @example.com for jobs.example.com), received from since until now. since may lie at most ${VERIFICATION_WINDOW_MINUTES} minutes back; pass the time you submitted the form. Only links to the job's own site are returned, and nothing else of the mail. mails is empty when nothing came yet: wait a minute and ask again, and flag the job with kind login after about ten minutes.`,
      inputSchema: {
        agent,
        job_id: jobId,
        since: z.string().min(1).describe("ISO timestamp: when the account was created or the code requested."),
      },
      outputSchema: {
        site: z.string(),
        email: z.string(),
        senders: z.array(z.string()),
        since: z.string(),
        until: z.string(),
        mails: z.array(z.object({ receivedAt: z.string(), links: z.array(z.string()), codes: z.array(z.string()) })),
      },
      annotations: { readOnlyHint: true },
    },
    ({ agent, job_id, since }) => guarded(async () => result({ ...(await getVerification(store, deps, agent, job_id, since)) })),
  );
}

function result(structuredContent: Record<string, unknown>): CallToolResult {
  return { content: [{ type: "text", text: JSON.stringify(structuredContent) }], structuredContent };
}

async function guarded(fn: () => Promise<CallToolResult>): Promise<CallToolResult> {
  try {
    return await fn();
  } catch (error) {
    if (
      error instanceof AccountsError ||
      error instanceof StateError ||
      error instanceof ApplyingError ||
      error instanceof PipelineConfigError
    ) {
      return { content: [{ type: "text", text: error.message }], isError: true };
    }
    // Anything else could carry state the agent must not read: say only that it failed,
    // and log only the kind of error, never its message.
    console.error(`account tool failed: ${error instanceof Error ? error.name : typeof error}`);
    return { content: [{ type: "text", text: "The account tool failed unexpectedly." }], isError: true };
  }
}
