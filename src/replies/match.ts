// Which application a mail from an employer answers, by its sender and what it names. Owns the
// matching rules both pipelines use; it reads no mailbox and records nothing.

import type { Mail } from "../accounts/mail.ts";
import { fromSender } from "../applying/runbook.ts";

/** An application a mail may answer. */
export interface Sent {
  runId: string;
  jobId: string;
  company: string;
  role: string;
  /** Its apply URL; the host's first label is the company's tenant on the system. */
  applyUrl: string;
  submittedAt: string;
}

/** The key the senders of an application's system are given under. */
export const key = (a: Pick<Sent, "runId" | "jobId">): string => `${a.runId}/${a.jobId}`;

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

/**
 * Whether the sender's domain, without its top-level domain, holds the company's name (at
 * least 4 characters) or its first distinctive word (citema.de for citema systems,
 * hoppecke.com for HOPPECKE Batterien).
 */
export function domainNamesCompany(address: string, company: string): boolean {
  const core = nameCore(company);
  const labels = address.slice(address.lastIndexOf("@") + 1).toLowerCase().split(".");
  const domain = labels.slice(0, -1).join("").replace(/[^a-z0-9]/g, "");
  if (core.length >= 4 && domain.includes(core)) return true;
  const lead = leadingWord(company);
  return lead !== null && domain.includes(lead);
}

/** Words of a company name that say nothing about which company it is. */
const GENERIC_WORDS = new Set(["gruppe", "group", "holding", "services", "service", "systems", "system", "versicherungsgruppe", "institut", "deutschland", "germany", "werner", "the", "der", "die", "das"]);

/** The company name's first distinctive word (at least 5 letters), or null. */
export function leadingWord(company: string): string | null {
  for (const word of company.split(/[\s&,.\-/()]+/)) {
    const core = nameCore(word);
    if (core.length >= 5 && !GENERIC_WORDS.has(core)) return core;
  }
  return null;
}

/** Whether the sender's local part or domain is the company's tenant: the first label of the apply URL's host. */
export function senderIsTenant(address: string, applyUrl: string): boolean {
  let tenant = "";
  try {
    tenant = new URL(applyUrl).hostname.split(".")[0]?.toLowerCase() ?? "";
  } catch {
    return false;
  }
  if (tenant.length < 4 || ["www", "jobs", "careers", "career", "karriere", "apply", "boards", "job-boards"].includes(tenant)) return false;
  const [local = "", domain = ""] = address.toLowerCase().split("@");
  return local === tenant || domain.split(".").includes(tenant);
}

/**
 * The one application a mail answers: sent before the mail arrived, from a sender that
 * fits it, and for a mail from the system (not the company's own domain) naming the
 * company. Several fits are narrowed by the role's title in the mail; when that does not
 * settle it the mail is ambiguous and matches none.
 */
export function matchApplication<T extends Sent>(
  sent: T[],
  senders: Map<string, string[]>,
  mail: Mail,
): { app: T | null; ambiguous: boolean; among?: T[] } {
  const text = nameCore(`${mail.subject} ${mail.text}`);
  const candidates = sent.filter((a) => {
    if (a.submittedAt > mail.receivedAt) return false;
    if (domainNamesCompany(mail.from, a.company)) return true;
    if (!fromSender(senders.get(key(a)) ?? [], mail.from)) return false;
    // A system's mail for this company: it names the company, or its first distinctive
    // word (Turck for Werner Turck GmbH & Co. KG, Vossloh for Vossloh Rail Services GmbH),
    // or comes from the company's own tenant of the system (turck@myworkday.com for
    // turck.wd3.myworkdayjobs.com). Several fits are narrowed by the role below.
    const core = nameCore(a.company);
    const lead = leadingWord(a.company);
    return (core.length >= 3 && text.includes(core)) || (lead !== null && text.includes(lead)) || senderIsTenant(mail.from, a.applyUrl);
  });
  // A name inside a longer one (MockCo in MockCorp) fits that mail too; the longer name is the one it answers.
  const cores = candidates.map((a) => nameCore(a.company));
  const fits = candidates.filter((_, i) => !cores.some((other, j) => j !== i && other.length > (cores[i] ?? "").length && other.includes(cores[i] ?? "")));
  if (fits.length <= 1) return { app: fits[0] ?? null, ambiguous: false };
  const named = fits.filter((a) => {
    const role = nameCore(a.role);
    return role.length >= 4 && text.includes(role);
  });
  if (named.length === 1) return { app: named[0] ?? null, ambiguous: false };
  return { app: null, ambiguous: true, among: named.length > 0 ? named : fits };
}
