#!/usr/bin/env node
// Check the issue #3 prerequisites without printing any secret.
//
//   node scripts/check-prereqs.mjs --mailbox jobs@example.com [--own you@example.com]
//
// The mailbox is the one the launcher picks (docs/setup/mail.md): AUTOPILOT_MAIL, else IMAP
// when AUTOPILOT_IMAP_HOST is set, else Mailflare when MAILFLARE_MCP_URL is set, else none.
// 1. Keychain holds job-autopilot.lisa, .vault and the mailbox's secret (.imap or .mailflare).
// 2. application_details in the profile (AUTOPILOT_PROFILE, else the user data directory's) has no empty field.
// 3. IMAP: the server takes the user name and password; no mail is opened.
//    Mailflare: the MCP key works, sees the account mailbox (and the user's own, once allowed), and is refused
//    for drafting, organising, send review and calendar tools (read and search only).
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { join } from "node:path";

const MCP_URL = process.env.MAILFLARE_MCP_URL ?? "";
const DATA = process.env.AUTOPILOT_DATA || "user";
const PROFILE = process.env.AUTOPILOT_PROFILE || join(DATA, "profile", "personal_profile.yml");
const argMailbox = process.argv.indexOf("--mailbox");
const MAILBOX = argMailbox > 0 ? process.argv[argMailbox + 1] : "";
const argOwn = process.argv.indexOf("--own");
const OWN = argOwn > 0 ? process.argv[argOwn + 1] : "";
const PROVIDER = process.env.AUTOPILOT_MAIL || (process.env.AUTOPILOT_IMAP_HOST ? "imap" : MCP_URL ? "mailflare" : "none");

let failures = 0;
const ok = (msg) => console.log(`  ok    ${msg}`);
const bad = (msg) => { failures++; console.log(`  FAIL  ${msg}`); };

function keychain(service) {
  try {
    return execFileSync("security", ["find-generic-password", "-a", process.env.USER, "-s", service, "-w"], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
  } catch { return null; }
}

console.log("Keychain");
const secrets = {};
for (const name of ["lisa", "vault", ...(PROVIDER === "none" ? [] : [PROVIDER])]) {
  secrets[name] = keychain(`job-autopilot.${name}`);
  secrets[name] ? ok(`job-autopilot.${name} present`) : bad(`job-autopilot.${name} missing (bash scripts/keychain-setup.sh ${name})`);
}
if (secrets.vault && !secrets.vault.startsWith("AGE-SECRET-KEY-")) bad("job-autopilot.vault is not an age identity");

console.log("Profile application_details");
try {
  const lines = readFileSync(PROFILE, "utf8").split("\n");
  const start = lines.findIndex((l) => l.startsWith("application_details:"));
  if (start < 0) throw new Error("block not found");
  let end = lines.findIndex((l, i) => i > start && /^\S/.test(l) && !l.startsWith("#"));
  if (end < 0) end = lines.length;
  const empty = lines.slice(start + 1, end)
    .map((l) => l.replace(/\s+#.*$/, ""))
    .filter((l) => /:\s*(""|''|null|~)\s*$/.test(l))
    .map((l) => l.trim().split(":")[0]);
  empty.length ? bad(`empty fields: ${empty.join(", ")}`) : ok("all fields filled");
} catch (e) { bad(`cannot read ${PROFILE}: ${e.message}`); }

if (PROVIDER === "none") console.log("Mailbox\n  none configured: no portal accounts are made and replies are not read (docs/setup/mail.md)");
else if (PROVIDER === "imap") {
  console.log(`IMAP mailbox (${process.env.AUTOPILOT_IMAP_USER ?? ""} at ${process.env.AUTOPILOT_IMAP_HOST ?? ""})`);
  if (!MAILBOX) bad("skipped: pass --mailbox <the account address, such as you+jobs@gmail.com>");
  else if (!secrets.imap) bad("skipped: no IMAP password in Keychain");
  else {
    const { ImapSource } = await import("../src/accounts/imap.ts");
    const source = new ImapSource({
      host: process.env.AUTOPILOT_IMAP_HOST ?? "",
      port: Number(process.env.AUTOPILOT_IMAP_PORT || 993),
      user: process.env.AUTOPILOT_IMAP_USER ?? "",
      password: secrets.imap,
    });
    const now = new Date();
    try {
      // No sender is accepted, so the search runs but no mail is opened.
      await source.find({ to: MAILBOX, since: new Date(now.getTime() - 86_400_000), until: now, from: () => false });
      ok(`signed in and searched the inbox for mail to ${MAILBOX}`);
    } catch (e) { bad(e.message); }
  }
} else {
console.log(`Mailflare MCP key (${MCP_URL})`);
if (!MCP_URL || !MAILBOX) bad("skipped: set MAILFLARE_MCP_URL and pass --mailbox <the account address>");
else if (secrets.mailflare) {
  let id = 0;
  const rpc = async (method, params) => {
    const res = await fetch(MCP_URL, {
      method: "POST",
      headers: { "content-type": "application/json", accept: "application/json, text/event-stream", authorization: `Bearer ${secrets.mailflare}` },
      body: JSON.stringify({ jsonrpc: "2.0", id: ++id, method, params }),
    });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const text = await res.text();
    const json = text.trimStart().startsWith("{") ? text : text.split("\n").filter((l) => l.startsWith("data:")).map((l) => l.slice(5)).pop();
    const msg = JSON.parse(json);
    if (msg.error) throw new Error(msg.error.message);
    return msg.result;
  };
  const call = async (name, args) => {
    const r = await rpc("tools/call", { name, arguments: args });
    return { isError: !!r.isError, body: r.content?.[0]?.text ?? "" };
  };
  try {
    await rpc("initialize", { protocolVersion: "2025-03-26", capabilities: {}, clientInfo: { name: "job-autopilot-check", version: "0" } });
    ok("key accepted");
    const boxes = await call("list_mailboxes", {});
    const list = boxes.isError ? [] : JSON.parse(boxes.body);
    if (boxes.isError) bad(`list_mailboxes refused: ${boxes.body} (key needs "Read mail")`);
    else {
      // The account mailbox, plus the user's own address (the forms' contact email) once they
      // allows it, so employer confirmations and replies sent there are read too.
      const seen = list.map((b) => b.address.toLowerCase());
      const extra = seen.filter((a) => a !== MAILBOX.toLowerCase() && a !== OWN.toLowerCase());
      if (!seen.includes(MAILBOX.toLowerCase())) bad(`key sees ${seen.join(", ")}, expected ${MAILBOX}`);
      else if (extra.length > 0) bad(`key also sees ${extra.join(", ")}; it may see only ${MAILBOX} and ${OWN}`);
      else ok(`sees ${seen.join(" and ")}`);
      if (OWN && !seen.includes(OWN.toLowerCase())) console.log(`  note  ${OWN} is not allowed yet: confirmations and replies sent there are not read`);
    }
    const mailboxId = list[0]?.id;
    if (mailboxId) {
      const search = await call("search_emails", { mailboxId, query: "verification" });
      search.isError && /Permission denied/.test(search.body) ? bad("search_emails refused") : ok("search_emails allowed");
      const mustDeny = [
        ["draft_email", { mailboxId, to: "nobody@example.invalid", subject: "x", body: "x" }],
        ["mark_email_read", { mailboxId, emailId: "none", read: true }],
        ["request_send", { mailboxId, draftId: "none", expectedRevision: 1 }],
        ["get_schedule", { start: new Date().toISOString(), end: new Date(Date.now() + 86400000).toISOString() }],
      ];
      for (const [name, args] of mustDeny) {
        let r;
        try { r = await call(name, args); } catch (e) { ok(`${name} not available (${e.message})`); continue; }
        r.isError && /Permission denied/.test(r.body) ? ok(`${name} refused`) : bad(`${name} NOT refused: the key has more than read access. Recreate it with only "Read mail".`);
      }
    }
  } catch (e) { bad(`MCP call failed: ${e.message}`); }
} else bad("skipped: no Mailflare key in Keychain");
}

console.log(failures ? `\n${failures} check(s) failed.` : "\nAll prerequisite checks passed.");
process.exit(failures ? 1 : 0);
