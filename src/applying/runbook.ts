// Runbooks per application system: one data file per system under runbooks/, handed to the
// browser agent with each job. The pipeline itself reads the closed-posting rules (open check),
// the success pattern and the step cap; the rest is guidance for the agent.

import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

import { parse } from "yaml";
import { errorMessage } from "../util/error.ts";

/** A request the applying tools refuse; reported to the agent as a tool error. */
export class ApplyingError extends Error {}

/** An element attribute that marks a page; the value matches the whole attribute or one of its space-separated tokens (a class). */
export interface PageState {
  attribute: string;
  value: string;
}

/** One system's runbook as loaded from runbooks/{system}.yml. */
export interface Runbook {
  system: string;
  /** Hosts whose apply URLs the runbook covers; "*.example.com" covers every subdomain. */
  hosts: string[];
  closed: { statuses: number[]; redirectQuery: Record<string, string> };
  /**
   * Any rule means submitted: the URL matches urlPattern, the page carries one of
   * pageStates, or (pageText, for systems whose real confirmation page has no stable URL
   * or marker) the page reads as a confirmation and no longer holds the form.
   */
  success: { urlPattern: string | null; pageStates: PageState[]; pageText: boolean };
  stepCap: number;
  uploadOrder: string[];
  submitButton: string[];
  demographics: string[];
  captcha: string[];
  notes: string[];
  /**
   * Who sends the system's verification mail: addresses, or domains written as
   * "@example.com" (subdomains included). get_verification reads mail from these only.
   */
  mailFrom: string[];
}

/**
 * The runbook for a page no other runbook covers: a careers form or an ATS the
 * autopilot has not met yet, applied to with care instead of flagged at once.
 */
export const GENERIC = "generic";

/** The runbook for `system`, or undefined when runbooks/ has none for it yet. */
export function loadRunbook(dir: string, system: string): Runbook | undefined {
  const path = join(dir, `${system}.yml`);
  if (!existsSync(path)) return undefined;
  let doc: unknown;
  try {
    doc = parse(readFileSync(path, "utf8"));
  } catch (error) {
    throw new ApplyingError(`Cannot read the runbook ${path}: ${errorMessage(error)}`);
  }
  const bad = (what: string): never => {
    throw new ApplyingError(`The runbook ${path} is invalid: ${what}.`);
  };
  const o = record(doc) ?? bad("not a mapping");
  if (o["system"] !== system) bad(`system is not ${system}`);
  const closed = record(o["closed"]) ?? bad("closed is missing");
  const success = record(o["success"]) ?? bad("success is missing");
  const urlPattern = success["url_pattern"] === undefined ? null : typeof success["url_pattern"] === "string" ? success["url_pattern"] : bad("success.url_pattern is not a string");
  if (urlPattern !== null) {
    try {
      new RegExp(urlPattern);
    } catch {
      bad("success.url_pattern is not a regular expression");
    }
  }
  const rawStates = success["page_state"] === undefined ? [] : Array.isArray(success["page_state"]) ? success["page_state"] : [success["page_state"]];
  const pageStates = rawStates.map((raw): PageState => {
    const state = record(raw) ?? bad("success.page_state is not a mapping or a list of mappings");
    if (typeof state["attribute"] !== "string" || typeof state["value"] !== "string" || state["attribute"] === "" || state["value"] === "") {
      return bad("success.page_state needs attribute and value");
    }
    return { attribute: state["attribute"], value: state["value"] };
  });
  const rawText = success["page_text"];
  const pageText = rawText === undefined ? false : typeof rawText === "boolean" ? rawText : bad("success.page_text is not true or false");
  if (urlPattern === null && pageStates.length === 0 && !pageText) bad("success needs url_pattern, page_state or page_text");
  const stepCap = o["step_cap"];
  if (typeof stepCap !== "number" || !Number.isInteger(stepCap) || stepCap < 1) bad("step_cap is not a whole number from 1");
  const statuses = closed["statuses"] ?? [];
  if (!Array.isArray(statuses) || !statuses.every((s) => Number.isInteger(s))) bad("closed.statuses is not a list of status codes");
  const query = record(closed["redirect_query"] ?? {}) ?? bad("closed.redirect_query is not a mapping");
  return {
    system,
    hosts: hosts(o["hosts"], bad),
    closed: {
      statuses: statuses as number[],
      redirectQuery: Object.fromEntries(Object.entries(query).map(([k, v]) => [k, String(v)])),
    },
    success: { urlPattern, pageStates, pageText },
    stepCap: stepCap as number,
    uploadOrder: strings(o["upload_order"], "upload_order", bad),
    submitButton: strings(o["submit_button"], "submit_button", bad),
    demographics: strings(o["demographics"], "demographics", bad),
    captcha: strings(o["captcha"], "captcha", bad),
    notes: strings(o["notes"], "notes", bad),
    mailFrom: senders(o["mail_from"], bad),
  };
}

/**
 * The runbook for a job's source: the one named after the source system, else the one
 * whose hosts cover its apply URL (a posting found through a registry or the
 * Bundesagentur that applies on Workday, say). Undefined when neither exists.
 */
export function findRunbook(dir: string, system: string, applyUrl: string): Runbook | undefined {
  const own = loadRunbook(dir, system);
  if (own) return own;
  let host: string;
  try {
    host = new URL(applyUrl).host;
  } catch {
    return undefined;
  }
  if (!existsSync(dir)) return undefined;
  for (const file of readdirSync(dir).filter((f) => f.endsWith(".yml")).sort()) {
    const runbook = loadRunbook(dir, file.slice(0, -".yml".length));
    if (runbook && coversHost(runbook, host)) return runbook;
  }
  return undefined;
}

/** The apply-URL origins per system taken from the environment. Settings: see docs/reference.md. */
export function applyOrigins(env: Record<string, string | undefined>): Partial<Record<string, string>> {
  const origins: Partial<Record<string, string>> = {};
  for (const [name, value] of Object.entries(env)) {
    const m = /^AUTOPILOT_([A-Z0-9]+)_BOARDS$/.exec(name);
    if (m?.[1] && value) origins[m[1].toLowerCase()] = value;
  }
  return origins;
}

/** Puts the configured origin in place of one of the runbook's hosts. */
export function rewrite(origins: Partial<Record<string, string>>, runbook: Runbook, url: string): string {
  const origin = origins[runbook.system];
  if (!origin) return url;
  try {
    const u = new URL(url);
    if (!coversHost(runbook, u.host)) return url;
    return `${origin.replace(/\/+$/, "")}${u.pathname}${u.search}`;
  } catch {
    return url;
  }
}

/** Whether `host` is one of the runbook's hosts ("*.example.com" covers its subdomains, not example.com). */
export function coversHost(runbook: Runbook, host: string): boolean {
  const h = host.toLowerCase();
  return runbook.hosts.some((pattern) => {
    const p = pattern.toLowerCase();
    return p.startsWith("*.") ? h.endsWith(p.slice(1)) && h.length > p.length - 1 : h === p;
  });
}

/** The success rule in words, for refusals: "URL /x or class=y". */
export function describeSuccess(runbook: Runbook): string {
  const rules = [
    ...(runbook.success.urlPattern !== null ? [`URL ${runbook.success.urlPattern}`] : []),
    ...runbook.success.pageStates.map((s) => `${s.attribute}="${s.value}"`),
    ...(runbook.success.pageText ? ["confirmation wording on a page without the form"] : []),
  ];
  return rules.join(" or ");
}

/** How a final page was recognised as a submission. */
export type SuccessBy = "url" | "page-state" | "page-text";

/**
 * Whether a final page shows a submission, by the runbook's success rule: the URL
 * matches its pattern, or the page carries one of its page-state attributes. Wording
 * counts only where the runbook allows it (success.page_text): systems whose real
 * confirmation keeps the apply URL and has no marker (Personio, SmartRecruiters, rexx and
 * other company portals). Systems with a known confirmation URL never
 * accept wording, since their decoys (a thank-you page from a hidden button, a review
 * page that thanks before Submit) read the same.
 */
export function isSuccess(runbook: Runbook, url: string, page: string): { success: boolean; by: SuccessBy | null } {
  let path = url;
  try {
    const u = new URL(url);
    path = `${u.pathname}${u.search}`;
  } catch {
    // Not an absolute URL: match it as given.
  }
  if (runbook.success.urlPattern !== null && new RegExp(runbook.success.urlPattern).test(path)) return { success: true, by: "url" };
  if (runbook.success.pageStates.some((s) => hasAttribute(page, s.attribute, s.value))) return { success: true, by: "page-state" };
  if (runbook.success.pageText && confirmationText(page) !== null) return { success: true, by: "page-text" };
  return { success: false, by: null };
}

// What a confirmation page says, in English and German: the application was received,
// sent or submitted, or thanks for it. Matched on the page's visible text, lower case.
const CONFIRMED = [
  /\b(your )?application (has been|was|is) (successfully )?(received|submitted|sent|completed)\b/,
  /\bthank(s| you) for (applying|your application|submitting)\b/,
  /\b(successfully|erfolgreich) (applied|submitted|sent|eingereicht|abgeschickt|versendet|versandt|übermittelt|gesendet)(?![\p{L}])/u,
  /\bbewerbung (wurde |ist )?(erfolgreich )?(eingereicht|abgeschickt|versendet|versandt|übermittelt|gesendet|eingegangen|abgeschlossen)(?![\p{L}])/u,
  /\b(vielen )?dank (dir |ihnen )?für (ihre|deine|dein|ihr) bewerbung\b/u,
  /\bwir haben (ihre|deine) bewerbung (erfolgreich )?erhalten\b/,
];

// What a page before Submit says: a review step that thanks early, or a draft not yet sent.
const NOT_YET = [
  /\balmost (complete|done|there)\b/,
  /\bnot (yet )?(been )?submitted\b/,
  /\breview (your|the) application\b/,
  /\bfast (geschafft|fertig|abgeschlossen)\b/,
  /\bnoch nicht (abgeschickt|gesendet|eingereicht|versendet)\b/,
  /(überprüfe|überprüfen sie) (deine|ihre) (angaben|bewerbung)/u,
];

// A button that would still send the application: the form or its review step is open.
const SEND_BUTTON =
  /<button\b[^>]*>\s*(<[^>]+>\s*)*(submit|send|apply|absenden|senden|abschicken|bewerben|jetzt bewerben|bewerbung (absenden|senden|abschicken))\b[^<]*</i;
const SEND_INPUT = /<input\b(?=[^>]*\btype\s*=\s*["']?submit\b)(?=[^>]*\bvalue\s*=\s*["']\s*(submit|send|apply|absenden|senden|abschicken|bewerben|jetzt bewerben|bewerbung (absenden|senden|abschicken))\b)[^>]*>/i;

/**
 * The confirmation phrase a page shows, or null: its visible text reads as a sent
 * application, says nothing of a step still to come, and the page holds neither a file
 * upload nor a button that sends the application (the form and its review step are gone).
 */
export function confirmationText(page: string): string | null {
  if (/<input\b[^>]*\btype\s*=\s*["']?file\b/i.test(page)) return null;
  if (SEND_BUTTON.test(page) || SEND_INPUT.test(page)) return null;
  const text = page
    .replace(/<(script|style|noscript|template)\b[\s\S]*?<\/\1>/gi, " ")
    .replace(/<[^>]+>/g, " ")
    .replace(/&nbsp;|&#160;/g, " ")
    .replace(/\s+/g, " ")
    .toLowerCase();
  if (NOT_YET.some((r) => r.test(text))) return null;
  for (const r of CONFIRMED) {
    const m = r.exec(text);
    if (m) return m[0];
  }
  return null;
}

/**
 * Whether an HTML element in `page` has the attribute with this value, as its whole value
 * or as one of its space-separated tokens (quoted either way).
 */
function hasAttribute(page: string, attribute: string, value: string): boolean {
  const esc = (s: string): string => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const quoted = (q: string): string => `${q}(?:[^${q}]*\\s)?${esc(value)}(?:\\s[^${q}]*)?${q}`;
  return new RegExp(`<[^>]*\\s${esc(attribute)}\\s*=\\s*(?:${quoted('"')}|${quoted("'")})`, "i").test(page);
}

function hosts(v: unknown, bad: (what: string) => never): string[] {
  const list = strings(v, "hosts", bad);
  for (const h of list) {
    if (!/^(\*\.)?[a-z0-9-]+(\.[a-z0-9-]+)+(:\d+)?$/i.test(h)) bad(`host ${h} is not a host name or *.domain`);
  }
  return list;
}

function senders(v: unknown, bad: (what: string) => never): string[] {
  const list = strings(v, "mail_from", bad);
  for (const s of list) {
    if (!/^([^\s@]+)?@[a-z0-9-]+(\.[a-z0-9-]+)+$/i.test(s)) bad(`mail_from ${s} is not an address or @domain`);
  }
  return list.map((s) => s.toLowerCase());
}

/** Whether a bare sender address matches one of `senders` (an address, or "@domain" with its subdomains). */
export function fromSender(senders: string[], address: string): boolean {
  const a = address.toLowerCase();
  const domain = a.slice(a.lastIndexOf("@") + 1);
  return senders.some((s) => {
    if (!s.startsWith("@")) return a === s;
    const wanted = s.slice(1);
    return domain === wanted || domain.endsWith(`.${wanted}`);
  });
}

function record(v: unknown): Record<string, unknown> | undefined {
  return typeof v === "object" && v !== null && !Array.isArray(v) ? (v as Record<string, unknown>) : undefined;
}

function strings(v: unknown, name: string, bad: (what: string) => never): string[] {
  if (v === undefined) return [];
  if (!Array.isArray(v) || !v.every((s) => typeof s === "string")) return bad(`${name} is not a list of strings`);
  return v as string[];
}
