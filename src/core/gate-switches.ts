// The gate's switches: which cases a job falls under, what the user set for each and which of
// them wins. Owns that rule and its wording; what is true of the job is its caller's to say.

import { z } from "zod";

import { normaliseCompany } from "../discovery/dedupe.ts";
import { SWITCHES, type PipelineConfig, type Switch } from "../pacing/config.ts";

export const CASES = ["new_system", "ask_band", "new_text", "watch_list", "route"] as const;
export type Case = (typeof CASES)[number];

export const appliedShape = z.strictObject({ case: z.enum(CASES), switch: z.enum(SWITCHES) });

export interface Facts {
  company: string;
  /** The system the job is applied on, and whether a runbook covers it. */
  system: string;
  covered: boolean;
  /** Whether Otium has not applied through the system before. */
  newSystem: boolean;
  /** Why the match is in the ask band, or null when it is not. */
  askBand: string | null;
  /** The sentences proposed for this application that its letter may use. */
  newText: string[];
}

export interface Matched {
  case: Case;
  switch: Switch;
  why: string;
}

const watched = (company: string, list: string[]): boolean => {
  const name = ` ${normaliseCompany(company)} `;
  return list.map(normaliseCompany).some((entry) => entry !== "" && name.includes(` ${entry} `));
};

/** The cases a job falls under, each with the user's switch for it. */
export function casesOf(facts: Facts, approval: PipelineConfig["approval"]): Matched[] {
  const found: (Matched | false)[] = [
    facts.askBand !== null && { case: "ask_band", switch: approval.askBand, why: facts.askBand },
    facts.newSystem && { case: "new_system", switch: approval.newSystem, why: `first application through ${facts.system}` },
    facts.newText.length > 0 && { case: "new_text", switch: approval.newText, why: `new text: ${facts.newText.join(", ")}` },
    watched(facts.company, approval.watchedCompanies) && { case: "watch_list", switch: approval.watchList, why: `${facts.company} is on your watch list` },
    facts.covered
      ? { case: "route", switch: approval.companySystem, why: `applied through an application system (${facts.system})` }
      : { case: "route", switch: approval.companyPage, why: `applied on the company's own page (${facts.system})` },
  ];
  return found.filter((m) => m !== false);
}

/** The cases whose switch is the given one. */
export const switched = (cases: Matched[], to: Switch): Matched[] => cases.filter((m) => m.switch === to);

/** Why a job is never applied to by itself, or null when no matching switch says never. */
export function neverReason(cases: Matched[]): string | null {
  const never = switched(cases, "never");
  return never.length > 0 ? `never applied by itself: ${never.map((m) => m.why).join("; ")}. Apply yourself, or drop the job.` : null;
}

/** The cases a record names: those whose switch does more than let the job go on. */
export const recorded = (cases: Matched[]): z.infer<typeof appliedShape>[] => cases.filter((m) => m.switch !== "apply").map((m) => ({ case: m.case, switch: m.switch }));
