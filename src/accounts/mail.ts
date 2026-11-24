// The mailbox the pipeline reads verification mail, confirmations and replies from. Each
// provider is one MailSource; the agent never learns which one is configured.
//
// - IMAP (src/accounts/imap.ts): any mailbox with IMAP access, such as Gmail with an app
//   password, Outlook, Fastmail, iCloud or GMX. A plus address (you+jobs@gmail.com) gives
//   portals an address of their own without a second mailbox.
// - Mailflare (src/accounts/mailflare.ts): a dedicated domain read through its MCP server.
// - None: no mailbox. No portal accounts are made, and replies are not read.

import { ImapSource } from "./imap.ts";
import { MailflareSource } from "./mailflare.ts";

export interface Mail {
  /** Stable across reads: the mailbox and the provider's id for the mail. */
  id: string;
  /** The sender's bare address, lower case. */
  from: string;
  /** ISO timestamp. */
  receivedAt: string;
  subject: string;
  text: string;
}

export interface MailQuery {
  /** The account address the mail was sent to. */
  to: string;
  since: Date;
  until: Date;
  /** Whether a sender's bare address (lower case) is the expected one. */
  from: (address: string) => boolean;
  /** Mail whose id this accepts is left unread: no body is opened for it. */
  skip?: (id: string) => boolean;
}

/**
 * Where mail is read from. Only mail to `to`, from an expected sender, inside the window
 * is opened; everything else in the mailbox is at most listed.
 */
export interface MailSource {
  find(query: MailQuery): Promise<Mail[]>;
}

export type MailProvider = "imap" | "mailflare" | "none";

/** The error every mail tool gives when no mailbox is configured. */
export const NO_MAILBOX = "No mailbox is configured: set the IMAP or Mailflare settings (docs/setup/mail.md).";

/**
 * The mail source the environment names. AUTOPILOT_IMAP_HOST, AUTOPILOT_IMAP_USER and
 * AUTOPILOT_IMAP_PASSWORD (AUTOPILOT_IMAP_PORT, default 993) set IMAP; MAILFLARE_MCP_URL
 * and MAILFLARE_MCP_KEY set Mailflare. AUTOPILOT_MAIL (imap, mailflare or none) chooses
 * when both are set, or turns mail off; without it IMAP wins. The passwords and keys are
 * removed from `env`, so no process the pipeline starts inherits them.
 */
export function mailSourceFromEnv(env: NodeJS.ProcessEnv): { provider: MailProvider; source: MailSource | null } {
  const imap = {
    host: env["AUTOPILOT_IMAP_HOST"],
    port: Number(env["AUTOPILOT_IMAP_PORT"] || 993),
    user: env["AUTOPILOT_IMAP_USER"],
    password: env["AUTOPILOT_IMAP_PASSWORD"],
  };
  const mailflare = { url: env["MAILFLARE_MCP_URL"], key: env["MAILFLARE_MCP_KEY"] };
  delete env["AUTOPILOT_IMAP_PASSWORD"];
  delete env["MAILFLARE_MCP_KEY"];
  const chosen = env["AUTOPILOT_MAIL"]?.trim().toLowerCase() || null;
  if (chosen !== null && chosen !== "imap" && chosen !== "mailflare" && chosen !== "none") {
    throw new Error(`AUTOPILOT_MAIL must be imap, mailflare or none, not ${chosen}.`);
  }
  const hasImap = Boolean(imap.host && imap.user && imap.password);
  const hasMailflare = Boolean(mailflare.url && mailflare.key);
  if (!Number.isInteger(imap.port) || imap.port <= 0) throw new Error(`AUTOPILOT_IMAP_PORT is not a port: ${env["AUTOPILOT_IMAP_PORT"]}`);
  const provider: MailProvider = chosen ?? (hasImap ? "imap" : hasMailflare ? "mailflare" : "none");
  if (provider === "imap") {
    if (!hasImap) throw new Error("AUTOPILOT_MAIL is imap, but AUTOPILOT_IMAP_HOST, AUTOPILOT_IMAP_USER or the IMAP password is missing.");
    return { provider, source: new ImapSource({ host: imap.host!, port: imap.port, user: imap.user!, password: imap.password! }) };
  }
  if (provider === "mailflare") {
    if (!hasMailflare) throw new Error("AUTOPILOT_MAIL is mailflare, but MAILFLARE_MCP_URL or the Mailflare key is missing.");
    return { provider, source: new MailflareSource(mailflare.url!, mailflare.key!) };
  }
  return { provider, source: null };
}

/** The bare addresses in a header value such as `Workday <no-reply@x.com>, b@y.com`, lower case. */
export function addresses(value: string | null | undefined): string[] {
  if (!value) return [];
  // Display names are left out: only quoted text could hold an @, and it is skipped.
  const unquoted = value.replace(/"[^"]*"/g, "");
  return [...unquoted.matchAll(/[^\s<>,;"()]+@[^\s<>,;"()]+/g)].map((m) => m[0].toLowerCase());
}
