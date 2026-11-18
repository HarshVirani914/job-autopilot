// A fake Mailflare MCP server for the verification tests, over the mock site's Mailbox:
// the read tools a mailbox-limited key may call (list_mailboxes, list_emails, get_email),
// with Mailflare's result shapes and its paging (newest first, nextCursor). It refuses a
// wrong key, shows only the mailboxes the key is limited to, and records every mail
// whose body was opened, so a test can check that no other mail is ever read.

import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";

import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { z } from "zod";

import type { Mailbox, MailMessage } from "../src/mock-site/mailbox.ts";

export class FakeMailflare {
  readonly key = "test-mailflare-key";
  /** Ids of the mails get_email returned, in order. */
  readonly opened: string[] = [];
  /** Mail ids filed in the spam folder; everything else is in the inbox. */
  readonly spam = new Set<string>();
  readonly #mailbox: Mailbox;
  readonly #allowed: string[];
  #server: Server | undefined;
  #url = "";

  /** `allowed` are the addresses the key may read. */
  constructor(mailbox: Mailbox, allowed: string[]) {
    this.#mailbox = mailbox;
    this.#allowed = allowed.map((a) => a.toLowerCase());
  }

  get url(): string {
    return this.#url;
  }

  reset(): void {
    this.opened.length = 0;
    this.spam.clear();
  }

  async start(): Promise<void> {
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
    await new Promise<void>((resolve) => this.#server?.listen(0, "127.0.0.1", resolve));
    this.#url = `http://127.0.0.1:${(this.#server.address() as AddressInfo).port}/mcp`;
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
      ({ mailboxId, folder, limit, cursor }) => {
        const address = inBox(mailboxId);
        if (!address) return out({ error: "Permission denied" }, true);
        const all = this.#mailbox
          .search({ to: address })
          .filter((m) => (folder === "spam") === this.spam.has(m.id))
          .reverse();
        const start = cursor ? all.findIndex((m) => m.id === cursor) + 1 : 0;
        const page = all.slice(start, start + limit);
        return out({ emails: page.map(listed), nextCursor: start + limit < all.length ? (page.at(-1)?.id ?? null) : null });
      },
    );
    server.registerTool("get_email", { inputSchema: { mailboxId: z.string(), emailId: z.string() } }, ({ mailboxId, emailId }) => {
      const address = inBox(mailboxId);
      const mail = this.#mailbox.get(emailId);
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
