// Employer replies (issue #28; spec "Replies", stories 64 to 66). classify_replies reads
// the dedicated mailbox through Mailflare, classifies each reply, matches it to the
// application it answers, and moves the application in the tracker (a rejection to
// Rejected, an interview invite to Interviewing), always through the tracker script.
// A confirmation is matched to its application and the saved confirmation screenshot
// is deleted (spec "Retention"). Interview invites stay listed by get_replies, which
// the review UI is a view of.
//
// Privacy, as for verification mail: a body is opened only for mail to the account
// address, inside the window since the earliest submission, from a sender that can be
// an employer of a submitted application, and never twice. A sender can be that when
// it is one of the application system's mail_from senders (confirmations come from
// there) or its domain carries the company's name (recruiters write from there). The
// mail's text is never stored or returned.

import { rmSync } from "node:fs";
import { resolve, sep } from "node:path";

import type { AccountsDeps } from "../accounts/accounts.ts";
import type { Mail } from "../accounts/mailflare.ts";
import { AccountsError } from "../accounts/vault.ts";
import { fromSender, loadRunbook } from "../applying/runbook.ts";
import { setStatus, type ReplyStatus } from "../gate/tracker.ts";
import type { Reply, ReplyTracker, RunStore, SentApplication } from "../pipeline/store.ts";
import { loadApplicationDetails } from "../answers/personal.ts";
import { classifyReply } from "./classify.ts";

/** How far back replies are read: older submissions are no longer waited on. */
export const REPLY_WINDOW_DAYS = 30;

export type RepliesDeps = Pick<AccountsDeps, "mail" | "mailFrom" | "config" | "applying" | "now">;

export interface Classification {
  /** Mails opened by this call. */
  opened: number;
  /** The replies classified by this call, oldest first. */
  replies: Reply[];
  /** Replies whose tracker write failed earlier and was tried again. */
  retried: Reply[];
  /** Mailboxes that could not be read (the reserve or Harsh's own address, when Mailflare does not allow it). */
  unreadable: string[];
}

export async function classifyReplies(store: RunStore, deps: RepliesDeps): Promise<Classification> {
  const now = deps.now();
  const retried = retryTrackerWrites(store, deps);
  const earliest = new Date(now.getTime() - REPLY_WINDOW_DAYS * 86_400_000);
  const sent = store.sentApplications().filter((a) => new Date(a.submittedAt) >= earliest);
  const first = sent[0];
  if (!first) return { opened: 0, replies: [], retried, unreadable: [] };
  if (!deps.mail) throw new AccountsError("Mailflare is not configured (MAILFLARE_MCP_URL and MAILFLARE_MCP_KEY).");

  const senders = new Map(sent.map((a) => [key(a), atsSenders(deps, a.system)]));
  const canBeEmployer = (address: string): boolean =>
    sent.some((a) => fromSender(senders.get(key(a)) ?? [], address) || domainNamesCompany(address, a.company));
  const { primary: address, optional } = mailboxes(deps);
  const mails: Mail[] = [];
  const unreadable: string[] = [];
  for (const to of [address, ...optional]) {
    try {
      mails.push(
        ...(await deps.mail.find({ to, since: new Date(first.submittedAt), until: now, from: canBeEmployer, skip: (id) => store.hasReply(id) })),
      );
    } catch (error) {
      // The primary mailbox must be readable; the reserve and Harsh's own may not be allowed yet.
      if (to === address) throw error;
      unreadable.push(to);
    }
  }
  mails.sort((a, b) => a.receivedAt.localeCompare(b.receivedAt) || a.id.localeCompare(b.id));

  const replies = mails.map((mail) => record(store, deps, sent, senders, mail));
  return { opened: mails.length, replies, retried, unreadable };
}

const key = (a: SentApplication): string => `${a.runId}/${a.jobId}`;

/**
 * The mailboxes employer mail is read from: the account address (it must be readable),
 * the reserve, and Harsh's own address from the profile, which application forms give
 * as the contact email (Harsh, 2026-11-24). The last two are read only when Mailflare
 * allows them; until then they come back as unreadable.
 */
export function mailboxes(deps: RepliesDeps): { primary: string; optional: string[] } {
  const { address, reserve } = deps.config().accounts;
  let own: string | null = null;
  try {
    const email = (loadApplicationDetails(deps.applying.answers.profilePath)["contact"] as { email?: unknown } | undefined)?.email;
    if (typeof email === "string" && email.includes("@")) own = email.trim();
  } catch {
    // No readable profile: only the account addresses.
  }
  const seen = new Set([address.toLowerCase()]);
  const optional: string[] = [];
  for (const box of [reserve, own]) {
    if (box && !seen.has(box.toLowerCase())) {
      seen.add(box.toLowerCase());
      optional.push(box);
    }
  }
  return { primary: address, optional };
}

/** The application record_submission asks about: not submitted yet, so not among sentApplications. */
export interface PendingApplication {
  runId: string;
  jobId: string;
  system: string;
  company: string;
  role: string;
}

/**
 * The employer's confirmation mail for one application, when its portal does not land on
 * a confirmation page the runbook recognises (a candidate profile instead, 2026-11-24):
 * mail to the account address, the reserve or Harsh's own address since the Submit click, from the
 * application system's sender or a domain carrying the company's name, that reads as a
 * confirmation and, from a system sender, names the company. It is recorded as that
 * application's reply, so classify_replies never opens it again. Null when none came.
 */
export async function findConfirmation(store: RunStore, deps: RepliesDeps, app: PendingApplication, since: Date): Promise<Mail | null> {
  if (!deps.mail) return null;
  const senders = atsSenders(deps, app.system);
  const core = nameCore(app.company);
  const fits = (address: string): boolean => fromSender(senders, address) || domainNamesCompany(address, app.company);
  const { primary: address, optional } = mailboxes(deps);
  for (const to of [address, ...optional]) {
    let mails: Mail[];
    try {
      mails = await deps.mail.find({ to, since, until: deps.now(), from: fits, skip: (id) => store.hasReply(id) });
    } catch (error) {
      if (to === address) throw error;
      continue;
    }
    for (const mail of mails) {
      const named = domainNamesCompany(mail.from, app.company) || (core.length >= 3 && nameCore(`${mail.subject} ${mail.text}`).includes(core));
      if (!named || classifyReply(mail.subject, mail.text).class !== "confirmation") continue;
      store.addReply({
        id: mail.id,
        receivedAt: mail.receivedAt,
        from: mail.from,
        class: "confirmation",
        runId: app.runId,
        jobId: app.jobId,
        company: app.company,
        role: app.role,
        needsReview: false,
        tracker: { status: "none", to: null, error: null },
        screenshotDeleted: false,
      });
      return mail;
    }
  }
  return null;
}

function record(store: RunStore, deps: RepliesDeps, sent: SentApplication[], senders: Map<string, string[]>, mail: Mail): Reply {
  const { class: kind, conflict } = classifyReply(mail.subject, mail.text);
  const match = matchApplication(sent, senders, mail);
  const app = match.app;
  const status: ReplyStatus | null = kind === "rejection" ? "Rejected" : kind === "interview-invite" ? "Interviewing" : null;

  let tracker: ReplyTracker = { status: "none", to: null, error: null };
  if (app && status && isLatestStatusReply(store, app, mail.receivedAt)) tracker = writeStatus(deps, app, status);

  let screenshotDeleted = false;
  if (app && kind === "confirmation" && app.screenshot) screenshotDeleted = deleteScreenshot(store, deps, app);

  return store.addReply({
    id: mail.id,
    receivedAt: mail.receivedAt,
    from: mail.from,
    class: kind,
    runId: app?.runId ?? null,
    jobId: app?.jobId ?? null,
    company: app?.company ?? null,
    role: app?.role ?? null,
    needsReview: conflict || match.ambiguous,
    tracker,
    screenshotDeleted,
  });
}

/** Tries again every tracker write that failed, for replies that still decide their application's status. */
function retryTrackerWrites(store: RunStore, deps: RepliesDeps): Reply[] {
  const retried: Reply[] = [];
  const sent = store.sentApplications();
  for (const reply of [...store.replies()].reverse()) {
    if (reply.tracker.status !== "failed" || !reply.tracker.to) continue;
    const app = sent.find((a) => a.runId === reply.runId && a.jobId === reply.jobId);
    if (!app || !isLatestStatusReply(store, app, reply.receivedAt)) continue;
    retried.push(store.setReplyTracker(reply.id, writeStatus(deps, app, reply.tracker.to)));
  }
  return retried;
}

function writeStatus(deps: RepliesDeps, app: SentApplication, to: ReplyStatus): ReplyTracker {
  const error = app.folder === null ? "no tracker folder is recorded for the application" : setStatus(deps.applying.tracker, app.folder, to);
  return error === null ? { status: "set", to, error: null } : { status: "failed", to, error };
}

/** An older mail that arrives late must not undo what a newer rejection or invite set. */
function isLatestStatusReply(store: RunStore, app: SentApplication, receivedAt: string): boolean {
  return !store
    .replies()
    .some(
      (r) =>
        r.jobId === app.jobId && r.runId === app.runId && (r.class === "rejection" || r.class === "interview-invite") && r.receivedAt > receivedAt,
    );
}

function deleteScreenshot(store: RunStore, deps: RepliesDeps, app: SentApplication): boolean {
  const path = resolve(app.screenshot ?? "");
  // Only a file under the proof folder, never another path the store might hold.
  if (!path.startsWith(resolve(deps.applying.applying.proofDir) + sep)) return false;
  rmSync(path, { force: true });
  store.clearScreenshot(app.runId, app.jobId);
  return true;
}

function atsSenders(deps: RepliesDeps, system: string): string[] {
  return deps.mailFrom[system] ?? loadRunbook(deps.applying.applying.runbooksDir, system)?.mailFrom ?? [];
}

// ---- matching ----

const LEGAL = /\b(gmbh|mbh|ag|se|kg|ug|inc|ltd|llc|co|corp|plc|bv|sarl|sa|srl|oy|ab)\b/g;

/** A company's name reduced to what appears in a domain or a mail: lower case letters and digits, no legal form. */
export function nameCore(name: string): string {
  return name
    .normalize("NFKD")
    .replace(/\p{M}/gu, "")
    .toLowerCase()
    .replace(/&/g, " ")
    .replace(LEGAL, " ")
    .replace(/[^a-z0-9]+/g, "");
}

/** Whether the sender's domain, without its top-level domain, holds the company's name (at least 4 characters). */
function domainNamesCompany(address: string, company: string): boolean {
  const core = nameCore(company);
  if (core.length < 4) return false;
  const labels = address.slice(address.lastIndexOf("@") + 1).split(".");
  return labels.slice(0, -1).join("").replace(/[^a-z0-9]/g, "").includes(core);
}

/**
 * The one application a mail answers: sent before the mail arrived, from a sender that
 * fits it, and for a mail from the system (not the company's own domain) naming the
 * company. Several fits are narrowed by the role's title in the mail; when that does not
 * settle it the mail is ambiguous and matches none.
 */
function matchApplication(
  sent: SentApplication[],
  senders: Map<string, string[]>,
  mail: Mail,
): { app: SentApplication | null; ambiguous: boolean } {
  const text = nameCore(`${mail.subject} ${mail.text}`);
  const fits = sent.filter((a) => {
    if (a.submittedAt > mail.receivedAt) return false;
    if (domainNamesCompany(mail.from, a.company)) return true;
    const core = nameCore(a.company);
    return fromSender(senders.get(key(a)) ?? [], mail.from) && core.length >= 3 && text.includes(core);
  });
  if (fits.length <= 1) return { app: fits[0] ?? null, ambiguous: false };
  const named = fits.filter((a) => {
    const role = nameCore(a.role);
    return role.length >= 4 && text.includes(role);
  });
  if (named.length === 1) return { app: named[0] ?? null, ambiguous: false };
  return { app: null, ambiguous: true };
}
