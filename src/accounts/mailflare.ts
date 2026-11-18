// Reads the dedicated mailbox through Mailflare's MCP server, with a key limited to that
// mailbox and to reading (docs/setup/prerequisites.md, steps 2 and 3). Only the
// metadata of recent mail is listed; a body is read only for mail from the expected
// sender to the account address inside the window, so no other mail is ever opened.

import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";

import { AccountsError } from "./vault.ts";

export interface Mail {
  /** Stable across reads: the mailbox and Mailflare's id for the mail. */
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

/** Where verification mail is read from. */
export interface MailSource {
  find(query: MailQuery): Promise<Mail[]>;
}

const PAGE = 50;
const MAX_PAGES = 4;
const FOLDERS = ["inbox", "spam"] as const;

interface ListedEmail {
  id: string;
  from: string | null;
  to: string | null;
  subject?: string | null;
  createdAt: string | number;
}

export class MailflareSource implements MailSource {
  readonly #url: string;
  readonly #key: string;

  constructor(url: string, key: string) {
    this.#url = url;
    this.#key = key;
  }

  async find(query: MailQuery): Promise<Mail[]> {
    const client = new Client({ name: "job-autopilot", version: "0.1.0" });
    const transport = new StreamableHTTPClientTransport(new URL(this.#url), {
      requestInit: { headers: { authorization: `Bearer ${this.#key}` } },
    });
    try {
      await client.connect(transport);
    } catch {
      throw new AccountsError("Mailflare could not be reached.");
    }
    try {
      const call = async (name: string, args: Record<string, unknown>): Promise<unknown> => {
        const res = (await client.callTool({ name, arguments: args })) as CallToolResult;
        const first = res.content[0];
        const text = first?.type === "text" ? first.text : "";
        // Mailflare's errors are its own messages, such as "Permission denied", never mail.
        if (res.isError) throw new AccountsError(`Mailflare refused ${name}: ${text.slice(0, 200)}`);
        return JSON.parse(text);
      };
      const boxes = (await call("list_mailboxes", {})) as { id: string; address: string }[];
      const box = boxes.find((b) => b.address.toLowerCase() === query.to.toLowerCase());
      if (!box) throw new AccountsError(`The Mailflare key cannot read ${query.to}; allow that mailbox for the key.`);
      const found: Mail[] = [];
      for (const folder of FOLDERS) {
        let cursor: string | null = null;
        for (let page = 0; page < MAX_PAGES; page++) {
          const listed = (await call("list_emails", { mailboxId: box.id, folder, limit: PAGE, cursor })) as {
            emails: ListedEmail[];
            nextCursor: string | null;
          };
          for (const email of listed.emails) {
            const at = new Date(email.createdAt);
            if (Number.isNaN(at.getTime()) || at < query.since || at > query.until) continue;
            if (!addresses(email.to).includes(query.to.toLowerCase())) continue;
            const from = addresses(email.from)[0];
            if (!from || !query.from(from)) continue;
            const id = `${box.id}:${email.id}`;
            if (query.skip?.(id)) continue;
            const full = (await call("get_email", { mailboxId: box.id, emailId: email.id })) as { text?: unknown };
            found.push({
              id,
              from,
              receivedAt: at.toISOString(),
              subject: typeof email.subject === "string" ? email.subject : "",
              text: typeof full.text === "string" ? full.text : "",
            });
          }
          // Newest first: stop once the page reaches mail older than the window.
          const oldest = listed.emails.at(-1);
          if (!listed.nextCursor || !oldest || new Date(oldest.createdAt) < query.since) break;
          cursor = listed.nextCursor;
        }
      }
      return found.sort((a, b) => a.receivedAt.localeCompare(b.receivedAt));
    } catch (error) {
      if (error instanceof AccountsError) throw error;
      throw new AccountsError("Mailflare could not be read.");
    } finally {
      await client.close().catch(() => undefined);
    }
  }
}

/** The bare addresses in a header value such as `Workday <no-reply@x.com>, b@y.com`, lower case. */
export function addresses(value: string | null | undefined): string[] {
  if (!value) return [];
  // Display names are left out: only quoted text could hold an @, and it is skipped.
  const unquoted = value.replace(/"[^"]*"/g, "");
  return [...unquoted.matchAll(/[^\s<>,;"()]+@[^\s<>,;"()]+/g)].map((m) => m[0].toLowerCase());
}
