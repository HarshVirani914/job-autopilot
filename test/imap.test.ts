import assert from "node:assert/strict";
import { describe, test } from "node:test";

import { htmlText, ImapSource, readablePart, type Envelope, type ImapSession } from "../src/accounts/imap.ts";
import { mailSourceFromEnv, type MailQuery } from "../src/accounts/mail.ts";
import { MailflareSource } from "../src/accounts/mailflare.ts";
import { AccountsError } from "../src/accounts/vault.ts";

interface Stored extends Envelope {
  folder: string;
  text: string;
}

/** A mailbox in memory behind the session seam, recording what the reader opened. */
class FakeMailbox {
  readonly mails: Stored[] = [];
  readonly opened: number[] = [];
  readonly searched: { folder: string; to: string; day: string }[] = [];
  junk: string | null = "[Gmail]/Spam";
  closed = 0;
  released = 0;
  failOn: "connect" | "auth" | "search" | null = null;

  add(mail: Partial<Omit<Stored, "receivedAt">> & { uid: number; receivedAt: string }): void {
    this.mails.push({
      folder: "INBOX",
      from: ["no-reply@myworkday.com"],
      to: ["you+jobs@gmail.com"],
      subject: "Verify your account",
      text: "Your code is 482913",
      ...mail,
      receivedAt: new Date(mail.receivedAt),
    });
  }

  source(): ImapSource {
    return new ImapSource(async () => {
      if (this.failOn === "connect") throw new Error("getaddrinfo ENOTFOUND imap.example.test");
      if (this.failOn === "auth") throw Object.assign(new Error("Command failed"), { authenticationFailed: true });
      let folder = "";
      const session: ImapSession = {
        folders: async () => (this.junk ? ["INBOX", this.junk] : ["INBOX"]),
        open: async (f) => {
          folder = f;
          return { uidValidity: "7", close: () => void this.released++ };
        },
        search: async (to, day) => {
          if (this.failOn === "search") throw new Error("connection reset");
          this.searched.push({ folder, to, day: day.toISOString() });
          // IMAP's TO search is a substring match on the header, case-insensitive.
          return this.mails
            .filter((m) => m.folder === folder && m.receivedAt >= day && m.to.some((a) => a.toLowerCase().includes(to)))
            .map((m) => m.uid);
        },
        envelopes: async (uids) => this.mails.filter((m) => m.folder === folder && uids.includes(m.uid)),
        text: async (uid) => {
          this.opened.push(uid);
          return this.mails.find((m) => m.folder === folder && m.uid === uid)?.text ?? "";
        },
        close: async () => void this.closed++,
      };
      return session;
    });
  }
}

const query = (over: Partial<MailQuery> = {}): MailQuery => ({
  to: "You+Jobs@gmail.com",
  since: new Date("2026-11-24T20:00:00Z"),
  until: new Date("2026-11-24T20:30:00Z"),
  from: (a) => a.endsWith("@myworkday.com"),
  ...over,
});

describe("IMAP mail source", () => {
  test("opens only mail to the plus address, from the expected sender, inside the window", async () => {
    const box = new FakeMailbox();
    box.add({ uid: 1, receivedAt: "2026-11-24T20:05:00Z" });
    box.add({ uid: 2, receivedAt: "2026-11-24T20:06:00Z", to: ["you@gmail.com"], text: "private" });
    box.add({ uid: 3, receivedAt: "2026-11-24T20:07:00Z", from: ["friend@example.com"], text: "private" });
    box.add({ uid: 4, receivedAt: "2026-11-24T19:00:00Z", text: "too old" });
    box.add({ uid: 5, receivedAt: "2026-11-24T20:40:00Z", text: "too new" });
    box.add({ uid: 6, receivedAt: "2026-11-24T20:08:00Z", folder: "[Gmail]/Spam", text: "Your code is 111222" });

    const mails = await box.source().find(query());
    assert.deepEqual(
      mails.map((m) => [m.id, m.from, m.receivedAt, m.text]),
      [
        ["imap:INBOX:7:1", "no-reply@myworkday.com", "2026-11-24T20:05:00.000Z", "Your code is 482913"],
        ["imap:[Gmail]/Spam:7:6", "no-reply@myworkday.com", "2026-11-24T20:08:00.000Z", "Your code is 111222"],
      ],
    );
    assert.deepEqual(box.opened, [1, 6], "no other body is opened");
    assert.ok(box.searched.every((s) => s.to === "you+jobs@gmail.com"), "the server is asked only for mail to the account address");
    assert.equal(box.searched[0]?.day, "2026-11-23T00:00:00.000Z", "SINCE takes the day before, so no time zone loses mail");
    assert.equal(box.released, 2);
    assert.equal(box.closed, 1);
  });

  test("mail the caller has read before is not opened again", async () => {
    const box = new FakeMailbox();
    box.add({ uid: 1, receivedAt: "2026-11-24T20:05:00Z" });
    box.add({ uid: 2, receivedAt: "2026-11-24T20:06:00Z" });
    const mails = await box.source().find(query({ skip: (id) => id === "imap:INBOX:7:1" }));
    assert.deepEqual(mails.map((m) => m.id), ["imap:INBOX:7:2"]);
    assert.deepEqual(box.opened, [2]);
  });

  test("a server without a junk folder is read from the inbox only", async () => {
    const box = new FakeMailbox();
    box.junk = null;
    box.add({ uid: 1, receivedAt: "2026-11-24T20:05:00Z" });
    assert.equal((await box.source().find(query())).length, 1);
    assert.deepEqual(box.searched.map((s) => s.folder), ["INBOX"]);
  });

  test("failures say what went wrong and still close the session", async () => {
    const box = new FakeMailbox();
    box.failOn = "connect";
    await assert.rejects(box.source().find(query()), (e: Error) => e instanceof AccountsError && /could not be opened: getaddrinfo ENOTFOUND/.test(e.message));
    box.failOn = "auth";
    await assert.rejects(box.source().find(query()), /refused the user name or password \(Gmail needs an app password\)/);
    box.failOn = "search";
    await assert.rejects(box.source().find(query()), /could not be read: connection reset/);
    assert.equal(box.closed, 1);
    assert.equal(box.released, 1);
  });
});

describe("mail text", () => {
  test("the plain part is read before the HTML part, and attachments never", () => {
    assert.deepEqual(
      readablePart({
        type: "multipart/mixed",
        childNodes: [
          { type: "multipart/alternative", childNodes: [{ part: "1.1", type: "text/plain" }, { part: "1.2", type: "text/html" }] },
          { part: "2", type: "text/plain", disposition: "attachment" },
        ],
      }),
      { part: "1.1", html: false },
    );
    assert.deepEqual(readablePart({ type: "text/html" }), { part: "1", html: true });
    assert.equal(readablePart({ type: "multipart/mixed", childNodes: [{ part: "1", type: "application/pdf" }] }), null);
  });

  test("HTML keeps each link's target, so a verification link survives", () => {
    const text = htmlText(
      '<style>p{}</style><p>Hi&nbsp;there,</p><p>Confirm: <a class="b" href="https://x.myworkdayjobs.com/verify?t=1&amp;u=2">Verify</a></p><p>Code: <b>482913</b></p>',
    );
    assert.match(text, /Verify https:\/\/x\.myworkdayjobs\.com\/verify\?t=1&u=2/);
    assert.match(text, /Code: 482913/);
    assert.doesNotMatch(text, /[<>]|p\{\}/);
  });
});

describe("mail provider", () => {
  const imap = { AUTOPILOT_IMAP_HOST: "imap.gmail.com", AUTOPILOT_IMAP_USER: "you@gmail.com", AUTOPILOT_IMAP_PASSWORD: "app-password" };
  const mailflare = { MAILFLARE_MCP_URL: "https://mail.example.test/mcp", MAILFLARE_MCP_KEY: "key" };

  test("IMAP when its settings are there, Mailflare otherwise, none without either", () => {
    assert.ok(mailSourceFromEnv({ ...imap }).source instanceof ImapSource);
    assert.ok(mailSourceFromEnv({ ...mailflare }).source instanceof MailflareSource);
    assert.deepEqual(mailSourceFromEnv({}), { provider: "none", source: null });
    assert.equal(mailSourceFromEnv({ ...imap, ...mailflare }).provider, "imap");
  });

  test("AUTOPILOT_MAIL chooses, and names a missing setting", () => {
    assert.equal(mailSourceFromEnv({ ...imap, ...mailflare, AUTOPILOT_MAIL: "mailflare" }).provider, "mailflare");
    assert.deepEqual(mailSourceFromEnv({ ...imap, AUTOPILOT_MAIL: "none" }), { provider: "none", source: null });
    assert.throws(() => mailSourceFromEnv({ ...mailflare, AUTOPILOT_MAIL: "imap" }), /AUTOPILOT_IMAP_HOST, AUTOPILOT_IMAP_USER or the IMAP password is missing/);
    assert.throws(() => mailSourceFromEnv({ AUTOPILOT_MAIL: "gmail" }), /must be imap, mailflare or none/);
    assert.throws(() => mailSourceFromEnv({ ...imap, AUTOPILOT_IMAP_PORT: "x" }), /AUTOPILOT_IMAP_PORT is not a port/);
  });

  test("the password and the key leave the environment once read", () => {
    const env: NodeJS.ProcessEnv = { ...imap, ...mailflare };
    mailSourceFromEnv(env);
    assert.equal(env["AUTOPILOT_IMAP_PASSWORD"], undefined);
    assert.equal(env["MAILFLARE_MCP_KEY"], undefined);
    assert.equal(env["AUTOPILOT_IMAP_HOST"], "imap.gmail.com");
  });
});
