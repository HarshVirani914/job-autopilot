// A fake Mailflare MCP server over the mock site's mailbox (issues #23, #73): the read
// tools a mailbox-limited key may call (list_mailboxes, list_emails, get_email), with
// Mailflare's result shapes and its paging (newest first, nextCursor). It refuses a wrong
// key, shows only the mailboxes the key is limited to, and records every mail whose body
// was opened, so a test can check that no other mail is ever read.
//
// The mail comes from a MailSource: the site's Mailbox itself (tests, in-process) or the
// site's inspection API over HTTP (HttpMailbox; the acceptance stack runs this server as
// a container of its own, src/mock-site/mailflare-main.ts).

import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";

import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { z } from "zod";

import type { MailMessage, MailQuery } from "./mailbox.ts";

/** Where the mail comes from: the Mailbox class fits, and so does HttpMailbox. */
export interface MailSource {
  search(query: MailQuery): MailMessage[] | Promise<MailMessage[]>;
  get(id: string): MailMessage | undefined | Promise<MailMessage | undefined>;
}

/** The mock site's mailbox read through its inspection API (/__mock/mailbox). */
export class HttpMailbox implements MailSource {
  readonly #site: string;

  /** `site` is the mock site's origin, for example http://mock-site:8080. */
  constructor(site: string) {
    this.#site = site.replace(/\/+$/, "");
  }

  async search(query: MailQuery): Promise<MailMessage[]> {
    const params = new URLSearchParams();
    for (const [key, value] of Object.entries(query)) if (typeof value === "string") params.set(key, value);
    const res = await fetch(`${this.#site}/__mock/mailbox?${params}`);
    if (!res.ok) throw new Error(`the mock site's mailbox answered ${res.status}`);
    return ((await res.json()) as { messages: MailMessage[] }).messages;
  }

  async get(id: string): Promise<MailMessage | undefined> {
    const res = await fetch(`${this.#site}/__mock/mailbox/${encodeURIComponent(id)}`);
    if (res.status === 404) return undefined;
    if (!res.ok) throw new Error(`the mock site's mailbox answered ${res.status}`);
    return (await res.json()) as MailMessage;
  }
}

export interface FakeMailflareOptions {
  /** The bearer key it accepts (default test-mailflare-key). */
  key?: string;
}

export class FakeMailflare {
  readonly key: string;
  /** Ids of the mails get_email returned, in order. */
  readonly opened: string[] = [];
  /** Mail ids filed in the spam folder; everything else is in the inbox. */
  readonly spam = new Set<string>();
  readonly #mail: MailSource;
  readonly #allowed: string[];
  #server: Server | undefined;
  #url = "";

  /** `allowed` are the addresses the key may read. */
  constructor(mail: MailSource, allowed: string[], options: FakeMailflareOptions = {}) {
    this.#mail = mail;
    this.#allowed = allowed.map((a) => a.toLowerCase());
    this.key = options.key ?? "test-mailflare-key";
  }

  get url(): string {
    return this.#url;
  }

  reset(): void {
    this.opened.length = 0;
    this.spam.clear();
  }

  async start(port = 0, host = "127.0.0.1"): Promise<void> {
    this.#server = createServer((req, res) => {
      if (req.headers.authorization !== `Bearer ${this.key}`) {
        res.writeHead(401, { "content-type": "application/json" }).end('{"error":"Unauthorized"}');
        return;
      }
      // Stateless, like Mailflare's Worker: a fresh server for every request.
      const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
      void this.#mcp()
        .connect(transport)
        .then(() => transport.handleRequest(req, res));
    });
    await new Promise<void>((resolve) => this.#server?.listen(port, host, resolve));
    const address = this.#server.address() as AddressInfo;
    this.#url = `http://${address.family === "IPv6" ? `[${address.address}]` : address.address}:${address.port}/mcp`;
  }

  async close(): Promise<void> {
    this.#server?.closeAllConnections();
    await new Promise<void>((resolve) => this.#server?.close(() => resolve()));
  }

  #mcp(): McpServer {
    const server = new McpServer({ name: "fake-mailflare", version: "0.0.0" });
    const out = (value: unknown, isError = false) => ({ content: [{ type: "text" as const, text: JSON.stringify(value) }], isError });
    const boxId = (address: string) => `box-${address}`;
    const inBox = (id: string) => this.#allowed.find((a) => boxId(a) === id);

    server.registerTool("list_mailboxes", {}, () => out(this.#allowed.map((address) => ({ id: boxId(address), address, displayName: null }))));
    server.registerTool(
      "list_emails",
      { inputSchema: { mailboxId: z.string(), folder: z.string().default("inbox"), limit: z.number().default(20), cursor: z.string().nullish() } },
      async ({ mailboxId, folder, limit, cursor }) => {
        const address = inBox(mailboxId);
        if (!address) return out({ error: "Permission denied" }, true);
        const all = (await this.#mail.search({ to: address })).filter((m) => (folder === "spam") === this.spam.has(m.id)).reverse();
        const start = cursor ? all.findIndex((m) => m.id === cursor) + 1 : 0;
        const page = all.slice(start, start + limit);
        return out({ emails: page.map(listed), nextCursor: start + limit < all.length ? (page.at(-1)?.id ?? null) : null });
      },
    );
    server.registerTool("get_email", { inputSchema: { mailboxId: z.string(), emailId: z.string() } }, async ({ mailboxId, emailId }) => {
      const address = inBox(mailboxId);
      const mail = await this.#mail.get(emailId);
      if (!address || !mail || mail.to.toLowerCase() !== address) return out({ error: "Not found" }, true);
      this.opened.push(mail.id);
      return out({ contentTrust: "untrusted_third_party_content", ...listed(mail), text: mail.text, truncated: false, attachments: [] });
    });
    return server;
  }
}

function listed(m: MailMessage) {
  return { id: m.id, from: `Sender <${m.from}>`, to: m.to, subject: m.subject, snippet: m.text.slice(0, 80), createdAt: m.receivedAt };
}
