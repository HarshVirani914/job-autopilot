// Runbooks per application system (spec, "Runbooks per application system"): one data
// file per system under runbooks/, handed to the browser agent with each job. The
// pipeline itself reads the closed-posting rules (open check), the success pattern and
// the step cap; the rest is guidance for the agent.

import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";

import { parse } from "yaml";

/** A request the applying tools refuse; reported to the agent as a tool error. */
export class ApplyingError extends Error {}

export interface Runbook {
  system: string;
  hosts: string[];
  closed: { statuses: number[]; redirectQuery: Record<string, string> };
  success: { urlPattern: string; pageState: { attribute: string; value: string } | null };
  stepCap: number;
  uploadOrder: string[];
  submitButton: string[];
  demographics: string[];
  captcha: string[];
  notes: string[];
}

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
  const urlPattern = typeof success["url_pattern"] === "string" ? success["url_pattern"] : bad("success.url_pattern is missing");
  try {
    new RegExp(urlPattern);
  } catch {
    bad("success.url_pattern is not a regular expression");
  }
  const state = success["page_state"] === undefined ? null : (record(success["page_state"]) ?? bad("success.page_state is not a mapping"));
  if (state && (typeof state["attribute"] !== "string" || typeof state["value"] !== "string")) {
    bad("success.page_state needs attribute and value");
  }
  const stepCap = o["step_cap"];
  if (typeof stepCap !== "number" || !Number.isInteger(stepCap) || stepCap < 1) bad("step_cap is not a whole number from 1");
  const statuses = closed["statuses"] ?? [];
  if (!Array.isArray(statuses) || !statuses.every((s) => Number.isInteger(s))) bad("closed.statuses is not a list of status codes");
  const query = record(closed["redirect_query"] ?? {}) ?? bad("closed.redirect_query is not a mapping");
  return {
    system,
    hosts: strings(o["hosts"], "hosts", bad),
    closed: {
      statuses: statuses as number[],
      redirectQuery: Object.fromEntries(Object.entries(query).map(([k, v]) => [k, String(v)])),
    },
    success: {
      urlPattern,
      pageState: state ? { attribute: String(state["attribute"]), value: String(state["value"]) } : null,
    },
    stepCap: stepCap as number,
    uploadOrder: strings(o["upload_order"], "upload_order", bad),
    submitButton: strings(o["submit_button"], "submit_button", bad),
    demographics: strings(o["demographics"], "demographics", bad),
    captcha: strings(o["captcha"], "captcha", bad),
    notes: strings(o["notes"], "notes", bad),
  };
}

/**
 * Whether a final page shows a submission, by the runbook's success rule: the URL
 * matches its pattern, or the page carries its page-state attribute. Never by wording.
 */
export function isSuccess(runbook: Runbook, url: string, page: string): { success: boolean; by: "url" | "page-state" | null } {
  let path = url;
  try {
    const u = new URL(url);
    path = `${u.pathname}${u.search}`;
  } catch {
    // Not an absolute URL: match it as given.
  }
  if (new RegExp(runbook.success.urlPattern).test(path)) return { success: true, by: "url" };
  const state = runbook.success.pageState;
  if (state && hasAttribute(page, state.attribute, state.value)) return { success: true, by: "page-state" };
  return { success: false, by: null };
}

/** Whether an HTML element in `page` has attribute="value" (quoted either way). */
function hasAttribute(page: string, attribute: string, value: string): boolean {
  const esc = (s: string): string => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return new RegExp(`<[^>]*\\s${esc(attribute)}\\s*=\\s*(["'])${esc(value)}\\1`, "i").test(page);
}

function record(v: unknown): Record<string, unknown> | undefined {
  return typeof v === "object" && v !== null && !Array.isArray(v) ? (v as Record<string, unknown>) : undefined;
}

function strings(v: unknown, name: string, bad: (what: string) => never): string[] {
  if (v === undefined) return [];
  if (!Array.isArray(v) || !v.every((s) => typeof s === "string")) return bad(`${name} is not a list of strings`);
  return v as string[];
}
