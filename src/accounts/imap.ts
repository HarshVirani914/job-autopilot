// Reads mail over IMAP (imapflow, MIT). The mailbox is opened read-only (EXAMINE), so no
// mail is marked, moved or deleted, and nothing is ever sent. The server is asked only for
// mail to the account address since the window's first day; of those, only the envelope
// is read, and a body is opened only for mail from the expected sender inside the window.
// The rest of the inbox is never listed.

import { ImapFlow, type MessageStructureObject } from "imapflow";

import type { Mail, MailQuery, MailSource } from "./mail.ts";
import { AccountsError } from "./vault.ts";

export interface ImapSettings {
  host: string;
  port: number;
  user: string;
  password: string;
}

/** One message as the envelope gives it. */
export interface Envelope {
  uid: number;
  /** When the server received it (INTERNALDATE). */
  receivedAt: Date;
  from: string[];
  to: string[];
  subject: string;
}

/** The few IMAP operations the reader needs: the seam the tests fake. */
export interface ImapSession {
  /** The folders read: the inbox and, when the server marks them, the junk and trash folders. */
  folders(): Promise<string[]>;
  /** Opens a folder read-only; its UIDVALIDITY keeps the mail ids stable. */
  open(folder: string): Promise<{ uidValidity: string; close(): void }>;
  /** UIDs of mail in the open folder addressed to `to` and received on or after `day`. */
  search(to: string, day: Date): Promise<number[]>;
  envelopes(uids: number[]): Promise<Envelope[]>;
  /** The readable text of one mail (its plain part, else its HTML part as text). */
  text(uid: number): Promise<string>;
  close(): Promise<void>;
}

export class ImapSource implements MailSource {
  readonly #connect: () => Promise<ImapSession>;

  constructor(settings: ImapSettings | (() => Promise<ImapSession>)) {
    this.#connect = typeof settings === "function" ? settings : () => imapflowSession(settings);
  }

  async find(query: MailQuery): Promise<Mail[]> {
    let session: ImapSession;
    try {
      session = await this.#connect();
    } catch (error) {
      throw new AccountsError(`The IMAP mailbox could not be opened: ${reason(error)}`);
    }
    const to = query.to.toLowerCase();
    // IMAP's SINCE takes a day, not a time: the window is checked again on each mail.
    const day = new Date(Date.UTC(query.since.getUTCFullYear(), query.since.getUTCMonth(), query.since.getUTCDate() - 1));
    const found: Mail[] = [];
    try {
      for (const folder of await session.folders()) {
        const box = await session.open(folder);
        try {
          const uids = await session.search(to, day);
          if (uids.length === 0) continue;
          for (const mail of await session.envelopes(uids)) {
            if (mail.receivedAt < query.since || mail.receivedAt > query.until) continue;
            if (!mail.to.map((a) => a.toLowerCase()).includes(to)) continue;
            const from = mail.from[0]?.toLowerCase();
            if (!from || !query.from(from)) continue;
            const id = `imap:${folder}:${box.uidValidity}:${mail.uid}`;
            if (query.skip?.(id)) continue;
            found.push({ id, from, receivedAt: mail.receivedAt.toISOString(), subject: mail.subject, text: await session.text(mail.uid) });
          }
        } finally {
          box.close();
        }
      }
    } catch (error) {
      if (error instanceof AccountsError) throw error;
      throw new AccountsError(`The IMAP mailbox could not be read: ${reason(error)}`);
    } finally {
      await session.close().catch(() => undefined);
    }
    return found.sort((a, b) => a.receivedAt.localeCompare(b.receivedAt));
  }
}

function reason(error: unknown): string {
  const e = error as { authenticationFailed?: boolean; responseText?: string; message?: string };
  if (e?.authenticationFailed) return "the server refused the user name or password (Gmail needs an app password).";
  return (e?.responseText || e?.message || String(error)).slice(0, 200);
}

/** The most of one mail's text that is read. */
const MAX_TEXT_BYTES = 512 * 1024;

async function imapflowSession(s: ImapSettings): Promise<ImapSession> {
  const client = new ImapFlow({
    host: s.host,
    port: s.port,
    secure: s.port !== 143,
    auth: { user: s.user, pass: s.password },
    logger: false,
    connectionTimeout: 30_000,
  });
  await client.connect();
  return {
    async folders() {
      // A mail filter may move portal mail out of the inbox: junk and trash are read too.
      const list = await client.list();
      const special = ["\\Junk", "\\Trash"].map((use) => list.find((f) => f.specialUse === use)?.path);
      return ["INBOX", ...special.filter((p): p is string => Boolean(p))];
    },
    async open(folder) {
      const lock = await client.getMailboxLock(folder, { readOnly: true });
      const box = client.mailbox;
      return { uidValidity: box ? String(box.uidValidity) : "0", close: () => lock.release() };
    },
    async search(to, day) {
      return (await client.search({ to, since: day }, { uid: true })) || [];
    },
    async envelopes(uids) {
      const out: Envelope[] = [];
      for await (const msg of client.fetch(uids, { envelope: true, internalDate: true }, { uid: true })) {
        const env = msg.envelope ?? {};
        const at = new Date(msg.internalDate ?? env.date ?? 0);
        out.push({
          uid: msg.uid,
          receivedAt: at,
          from: (env.from ?? []).map((a) => a.address ?? "").filter(Boolean),
          to: [...(env.to ?? []), ...(env.cc ?? [])].map((a) => a.address ?? "").filter(Boolean),
          subject: env.subject ?? "",
        });
      }
      return out;
    },
    async text(uid) {
      const msg = await client.fetchOne(String(uid), { bodyStructure: true }, { uid: true });
      const part = msg ? readablePart(msg.bodyStructure) : null;
      if (!part) return "";
      const { content } = await client.download(String(uid), part.part, { uid: true, maxBytes: MAX_TEXT_BYTES });
      if (!content) return "";
      const chunks: Buffer[] = [];
      for await (const chunk of content) chunks.push(chunk as Buffer);
      const text = Buffer.concat(chunks).toString("utf8");
      return part.html ? htmlText(text) : text;
    },
    async close() {
      await client.logout();
    },
  };
}

/** The plain text part of a mail, else its HTML part; attachments are left out. */
export function readablePart(node: MessageStructureObject | undefined): { part: string | undefined; html: boolean } | null {
  const leaves: MessageStructureObject[] = [];
  const walk = (n: MessageStructureObject | undefined): void => {
    if (!n) return;
    if (n.childNodes?.length) n.childNodes.forEach(walk);
    else if (n.disposition !== "attachment") leaves.push(n);
  };
  walk(node);
  const plain = leaves.find((n) => n.type === "text/plain");
  if (plain) return { part: plain.part ?? "1", html: false };
  const html = leaves.find((n) => n.type === "text/html");
  return html ? { part: html.part ?? "1", html: true } : null;
}

/** HTML as text, with each link's target kept next to its words (verification links). */
export function htmlText(html: string): string {
  return html
    .replace(/<(script|style)\b[\s\S]*?<\/\1>/gi, " ")
    .replace(/<a\b[^>]*\bhref\s*=\s*(["'])(.*?)\1[^>]*>([\s\S]*?)<\/a>/gi, (_m, _q, href: string, words: string) => `${words} ${href} `)
    .replace(/<br\s*\/?>|<\/(p|div|tr|li|h\d)>/gi, "\n")
    .replace(/<[^>]+>/g, " ")
    .replace(/&nbsp;/g, " ")
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/[ \t]+/g, " ")
    .replace(/\n\s+/g, "\n")
    .trim();
}
