// Runbooks per application system (spec, "Runbooks per application system"): one data
// file per system under runbooks/, handed to the browser agent with each job. The
// pipeline itself reads the closed-posting rules (open check), the success pattern and
// the step cap; the rest is guidance for the agent.

import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

import { parse } from "yaml";

/** A request the applying tools refuse; reported to the agent as a tool error. */
export class ApplyingError extends Error {}

/** An element attribute that marks a page; the value matches the whole attribute or one of its space-separated tokens (a class). */
export interface PageState {
  attribute: string;
  value: string;
}

export interface Runbook {
  system: string;
  /** Hosts whose apply URLs the runbook covers; "*.example.com" covers every subdomain. */
  hosts: string[];
  closed: { statuses: number[]; redirectQuery: Record<string, string> };
  /** Either rule means submitted: the URL matches urlPattern, or the page carries one of pageStates. */
  success: { urlPattern: string | null; pageStates: PageState[] };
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
 * The runbook for a page no other runbook covers (#107): a careers form or an ATS the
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
    throw new ApplyingError(`Cannot read the runbook ${path}: ${error instanceof Error ? error.message : String(error)}`);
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
  if (urlPattern === null && pageStates.length === 0) bad("success needs url_pattern or page_state");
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
    success: { urlPattern, pageStates },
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
  ];
  return rules.join(" or ");
}

/**
 * Whether a final page shows a submission, by the runbook's success rule: the URL
 * matches its pattern, or the page carries one of its page-state attributes. Never by wording.
 */
export function isSuccess(runbook: Runbook, url: string, page: string): { success: boolean; by: "url" | "page-state" | null } {
  let path = url;
  try {
    const u = new URL(url);
    path = `${u.pathname}${u.search}`;
  } catch {
    // Not an absolute URL: match it as given.
  }
  if (runbook.success.urlPattern !== null && new RegExp(runbook.success.urlPattern).test(path)) return { success: true, by: "url" };
  if (runbook.success.pageStates.some((s) => hasAttribute(page, s.attribute, s.value))) return { success: true, by: "page-state" };
  return { success: false, by: null };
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
