// Init step "mail": the mailbox that receives portal verification mails, as an IMAP account
// or a Mailflare MCP key, with a live sign-in check. Secrets go to the Keychain.
// Does not read mail; probes.ts does the sign-in.

import { mailProvider, type MailProviderName } from "../context.ts";
import { mailboxSignIn, mailflareKey } from "../probes.ts";
import { SERVICES } from "../system.ts";
import { EXAMPLE_ACCOUNT, YamlFile } from "../yamlfile.ts";
import { type Wizard, saveEnv, email, storedSecret } from "./shared.ts";

interface ImapKind {
  label: string;
  host: string;
  plus: boolean;
  password: string;
}

const IMAP_KINDS: Record<string, ImapKind> = {
  gmail: {
    label: "Gmail",
    host: "imap.gmail.com",
    plus: true,
    password: "Gmail needs an app password: turn on 2-Step Verification, then create one at\nhttps://myaccount.google.com/apppasswords (name it otium).",
  },
  icloud: { label: "iCloud Mail", host: "imap.mail.me.com", plus: true, password: "iCloud needs an app-specific password: create one at https://account.apple.com\n(Sign-In and Security, App-Specific Passwords)." },
  fastmail: { label: "Fastmail", host: "imap.fastmail.com", plus: true, password: "Create an app password in Fastmail: Settings, Privacy & Security, App passwords\n(access: IMAP only)." },
  outlook: {
    label: "Outlook / Hotmail",
    host: "outlook.office365.com",
    plus: true,
    password: "Microsoft may refuse password sign-in for Outlook.com accounts (it wants OAuth).\nTry an app password from https://account.microsoft.com/security; if it is refused, use another mailbox.",
  },
  gmx: { label: "GMX", host: "imap.gmx.net", plus: false, password: "Turn on IMAP in GMX (Settings, POP3 & IMAP), then use your account password." },
  other: { label: "Another IMAP server", host: "", plus: false, password: "Use an app password if your provider offers one, else the account password." },
};

/** Asks which mailbox to use, checks the sign-in and saves the settings. */
export async function stepMail(w: Wizard): Promise<void> {
  const { p } = w;
  p.note(
    [
      "The agent makes accounts on company portals (Workday, SuccessFactors and similar)",
      "with an address of its own, and reads their verification codes from your mailbox.",
      "It only reads, and only mail sent to that address; it never sends, moves or deletes mail.",
    ].join("\n"),
    "Mailbox",
  );
  const current = mailProvider(w.ctx.env);
  for (;;) {
    const provider = await p.select<MailProviderName>({
      message: "Which mailbox?",
      initial: current,
      options: [
        { value: "imap", label: "My own mailbox over IMAP", hint: "Gmail, iCloud, Fastmail, Outlook, GMX, any IMAP" },
        { value: "mailflare", label: "Mailflare", hint: "a domain routed to Mailflare" },
        { value: "none", label: "None", hint: "no portal accounts; those jobs are left for you" },
      ],
    });
    const done = provider === "imap" ? await mailImap(w) : provider === "mailflare" ? await mailMailflare(w) : await mailNone(w);
    if (done) return;
  }
}

async function accountAddress(w: Wizard, suggestion: string): Promise<string> {
  const pipeline = new YamlFile(w.ctx.paths.pipelinePath);
  const now = pipeline.str(["accounts", "address"]);
  const address = await w.p.text({
    message: "Address the agent signs up with",
    initial: now && now !== EXAMPLE_ACCOUNT ? now : suggestion,
    validate: email,
  });
  pipeline.set(["accounts", "address"], address);
  pipeline.save();
  return address;
}

async function mailImap(w: Wizard): Promise<boolean> {
  const { ctx, p } = w;
  const hostNow = ctx.env["AUTOPILOT_IMAP_HOST"];
  const kindNow = Object.entries(IMAP_KINDS).find(([, k]) => k.host && k.host === hostNow)?.[0] ?? (hostNow ? "other" : "gmail");
  const kindId = await p.select({
    message: "Which provider?",
    initial: kindNow,
    options: Object.entries(IMAP_KINDS).map(([value, k]) => ({ value, label: k.label })),
  });
  const kind = IMAP_KINDS[kindId]!;
  let host = kind.host;
  let port = "993";
  if (kindId === "other") {
    host = await p.text({ message: "IMAP server", initial: hostNow, placeholder: "imap.example.com" });
    port = await p.text({ message: "Port (993 is IMAP over TLS)", initial: ctx.env["AUTOPILOT_IMAP_PORT"] ?? "993", validate: (v) => (/^\d+$/.test(v) ? undefined : "A number.") });
  }
  let own = "";
  try {
    own = new YamlFile(ctx.paths.profilePath).str(["personal", "email"]);
  } catch {
    own = "";
  }
  const user = await p.text({ message: `Your ${kind.label} address (the login)`, initial: ctx.env["AUTOPILOT_IMAP_USER"] ?? (own.endsWith(`@${kind.host.replace(/^imap\./, "")}`) ? own : undefined), validate: email });
  const [local, domain] = user.split("@") as [string, string];
  if (kind.plus) p.log("info", `A plus address such as ${local}+jobs@${domain} arrives in your inbox, and portals see an address of its own.`);
  const address = await accountAddress(w, kind.plus ? `${local}+jobs@${domain}` : user);
  for (let fresh = false; ; fresh = true) {
    const password = await storedSecret(w, SERVICES.imap, "IMAP password", kind.password, fresh);
    const source = ctx.system.mailSource({ AUTOPILOT_MAIL: "imap", AUTOPILOT_IMAP_HOST: host, AUTOPILOT_IMAP_PORT: port, AUTOPILOT_IMAP_USER: user, AUTOPILOT_IMAP_PASSWORD: password });
    const r = await p.spin(`Signing in to ${host}`, () => mailboxSignIn(source!, address), (r) => (r.ok ? `Signed in to ${host}; no mail was opened.` : "Sign-in failed."));
    if (r.ok) break;
    p.log("error", r.error);
    const next = await p.select({
      message: "What now?",
      options: [
        { value: "again", label: "Enter the password again" },
        { value: "keep", label: "Save the settings anyway", hint: "doctor checks again later" },
        { value: "back", label: "Choose another mailbox" },
      ],
    });
    if (next === "back") return false;
    if (next === "keep") break;
  }
  saveEnv(w, { AUTOPILOT_MAIL: "imap", AUTOPILOT_IMAP_HOST: host, AUTOPILOT_IMAP_USER: user, AUTOPILOT_IMAP_PORT: port === "993" ? null : port });
  p.log("success", `Mail to ${address} is read from ${user}.`);
  return true;
}

async function mailMailflare(w: Wizard): Promise<boolean> {
  const { ctx, p } = w;
  p.note("Create a mailbox and a read-only MCP key first: docs/setup/prerequisites.md, steps 2 and 3.", "Mailflare");
  const url = await p.text({
    message: "Mailflare MCP URL",
    initial: ctx.env["MAILFLARE_MCP_URL"],
    placeholder: "https://mailflare.example.workers.dev/mcp",
    validate: (v) => (/^https:\/\//.test(v) ? undefined : "An https:// URL."),
  });
  const address = await accountAddress(w, "");
  const key = await storedSecret(w, SERVICES.mailflare, "Mailflare MCP key");
  let own = "";
  try {
    own = new YamlFile(ctx.paths.profilePath).str(["personal", "email"]);
  } catch {
    own = "";
  }
  const findings = await p.spin("Checking the key", () => mailflareKey(ctx.system.fetch, url, key, address, own), (f) => (f.every((x) => x.ok) ? "The key works and can only read." : "The key has problems."));
  for (const f of findings) p.log(f.ok ? "success" : "error", f.message);
  if (!findings.every((f) => f.ok) && !(await p.confirm({ message: "Save these settings anyway?", initial: false }))) return false;
  saveEnv(w, { AUTOPILOT_MAIL: "mailflare", MAILFLARE_MCP_URL: url });
  return true;
}

async function mailNone(w: Wizard): Promise<boolean> {
  const { p } = w;
  const sure = await p.confirm({
    message: "Without a mailbox, a job that needs a portal account is left for you, and confirmation mails are not read. Go on?",
    initial: true,
  });
  if (!sure) return false;
  const pipeline = new YamlFile(w.ctx.paths.pipelinePath);
  pipeline.set(["accounts", "address"], "");
  pipeline.save();
  saveEnv(w, { AUTOPILOT_MAIL: "none" });
  return true;
}

// --- 7. Model ----------------------------------------------------------------------------
