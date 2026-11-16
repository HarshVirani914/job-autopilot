// An in-memory test mailbox. The mock site delivers its verification and confirmation
// mail here, and tests (or a fake Mailflare server, issue #23) deliver mail of their own
// from other senders or at other times to check that lookups stay inside the expected
// sender and window. It has no dependency on the rest of the mock site, so it can be
// used on its own.

import { randomUUID } from "node:crypto";

export interface MailMessage {
  id: string;
  from: string;
  to: string;
  subject: string;
  text: string;
  /** ISO timestamp. */
  receivedAt: string;
}

export interface NewMail {
  from: string;
  to: string;
  subject: string;
  text: string;
  /** ISO timestamp; defaults to the mailbox clock. */
  receivedAt?: string;
}

export interface MailQuery {
  /** Recipient address, case-insensitive. */
  to?: string;
  /** Sender address, or a domain written as `@example.com` (subdomains match), case-insensitive. */
  from?: string;
  /** Only mail received at or after this ISO timestamp. */
  since?: string;
  /** Only mail received before this ISO timestamp. */
  until?: string;
}

export class Mailbox {
  readonly #messages: MailMessage[] = [];
  readonly #now: () => Date;

  constructor(now: () => Date = () => new Date()) {
    this.#now = now;
  }

  deliver(mail: NewMail): MailMessage {
    const receivedAt = mail.receivedAt ?? this.#now().toISOString();
    if (Number.isNaN(Date.parse(receivedAt))) throw new Error(`receivedAt is not a timestamp: ${receivedAt}`);
    const message: MailMessage = {
      id: randomUUID(),
      from: mail.from,
      to: mail.to,
      subject: mail.subject,
      text: mail.text,
      receivedAt: new Date(receivedAt).toISOString(),
    };
    this.#messages.push(message);
    return message;
  }

  /** Matching messages, oldest first. */
  search(query: MailQuery = {}): MailMessage[] {
    const to = query.to?.toLowerCase();
    const from = query.from?.toLowerCase();
    const since = query.since === undefined ? undefined : Date.parse(query.since);
    const until = query.until === undefined ? undefined : Date.parse(query.until);
    return this.#messages
      .filter((m) => {
        if (to !== undefined && m.to.toLowerCase() !== to) return false;
        if (from !== undefined) {
          const sender = m.from.toLowerCase();
          if (from.startsWith("@")) {
            const domain = sender.slice(sender.lastIndexOf("@") + 1);
            const wanted = from.slice(1);
            if (domain !== wanted && !domain.endsWith(`.${wanted}`)) return false;
          } else if (sender !== from) return false;
        }
        const at = Date.parse(m.receivedAt);
        if (since !== undefined && at < since) return false;
        if (until !== undefined && at >= until) return false;
        return true;
      })
      .sort((a, b) => Date.parse(a.receivedAt) - Date.parse(b.receivedAt));
  }

  get(id: string): MailMessage | undefined {
    return this.#messages.find((m) => m.id === id);
  }

  clear(): void {
    this.#messages.length = 0;
  }
}
