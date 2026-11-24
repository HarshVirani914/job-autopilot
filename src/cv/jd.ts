// The YAML front matter of applications/{app}/job_posting.md: the machine-readable job
// description the CV commands work from (the markdown body is for people), and the
// logistics derived from it and the profile.
//
// Ported from the owner's Resumes repository (cv/lib/jd.mjs and cv/lib/logistics.mjs;
// MIT, see README).

import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";

import type { CvData } from "./data.ts";
import type { JobPosting, Lang } from "./types.ts";
import { parseYaml, text } from "./yaml.ts";

const JD_FIELDS: Record<string, string | readonly string[]> = {
  company: "string", role: "string", url: "string?", company_website: "string?", job_id: "string?",
  city: "string", work_mode: ["on-site", "hybrid", "remote", "unknown"],
  role_type: ["werkstudent", "internship", "thesis", "full-time", "part-time", "freelance", "unknown"],
  internship_kind: "string?",
  hours_per_week: "number?", start: "string?", duration_months: "number?",
  start_date: "string?", start_text: "string?", address: "string?", posting_language: ["en", "de"],
  german_required: ["none", "A2", "B1", "B2", "C1", "C2", "fluent", "native", "unknown"],
  english_required: ["none", "B1", "B2", "C1", "C2", "fluent", "native", "unknown"],
  cv_lang: ["en", "de"], cover_letter: "boolean", send_date: "string?",
  must_haves: "list", nice_to_haves: "list", responsibilities: "list",
  screener: "object", contact: "object?",
};

const DATE_FIELDS = ["start", "start_date", "send_date"] as const;

export function readJobPosting(appDir: string): JobPosting {
  const file = join(appDir, "job_posting.md");
  if (!existsSync(file)) throw new Error(`${file} not found — the posting is written first`);
  const m = readFileSync(file, "utf8").match(/^---\n([\s\S]*?)\n---/);
  if (!m) throw new Error(`${file}: missing YAML front matter (--- … ---)`);
  const jd = (parseYaml(m[1] as string) ?? {}) as Record<string, unknown>;
  // A bare date reads as a Date; the commands work with the ISO text.
  for (const k of DATE_FIELDS) if (jd[k] instanceof Date) jd[k] = text(jd[k]);
  const problems: string[] = [];
  for (const [k, type] of Object.entries(JD_FIELDS)) {
    const v = jd[k];
    const optional = typeof type === "string" && type.endsWith("?");
    if (v == null || v === "") {
      if (!optional) problems.push(`${k} is missing`);
      continue;
    }
    if (Array.isArray(type) && !type.includes(v as string)) problems.push(`${k} must be one of ${type.join(" | ")} (got ${JSON.stringify(v)})`);
    if (type === "list" && !Array.isArray(v)) problems.push(`${k} must be a list`);
  }
  const kinds = ["mandatory", "voluntary", "either", "unknown"];
  if (jd["internship_kind"] != null && !kinds.includes(jd["internship_kind"] as string)) {
    problems.push(`internship_kind must be one of ${kinds.join(" | ")} (got ${JSON.stringify(jd["internship_kind"])})`);
  }
  if (problems.length) throw new Error(`${file} front matter:\n  - ${problems.join("\n  - ")}`);
  return jd as unknown as JobPosting;
}

// ---- logistics ----

const MONTHS: Record<Lang, string[]> = {
  en: ["January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December"],
  de: ["Januar", "Februar", "März", "April", "Mai", "Juni", "Juli", "August", "September", "Oktober", "November", "Dezember"],
};

export function parseDate(iso: unknown): Date {
  const m = text(iso).match(/^(\d{4})-(\d{2})(?:-(\d{2}))?$/);
  if (!m) throw new Error(`not an ISO date: ${text(iso)}`);
  return new Date(Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3] ?? 1)));
}
export const isoDate = (d: Date): string => d.toISOString().slice(0, 10);

export function formatDate(d: Date, lang: Lang): string {
  const month = MONTHS[lang][d.getUTCMonth()];
  return lang === "de" ? `${d.getUTCDate()}. ${month} ${d.getUTCFullYear()}` : `${d.getUTCDate()} ${month} ${d.getUTCFullYear()}`;
}

/** "Mai 2027" / "May 2027". */
export function formatMonth(d: Date, lang: Lang): string {
  return `${MONTHS[lang][d.getUTCMonth()]} ${d.getUTCFullYear()}`;
}

/** Earliest start: send date + notice_days, or the 1st of next month when sent late in the month. */
export function earliestStart(data: CvData, sendDate: string): Date {
  const r = data.profile().logistics?.earliest_start ?? { notice_days: 14, month_end_cutoff_day: 32 };
  const d = parseDate(sendDate);
  if (d.getUTCDate() >= r.month_end_cutoff_day) return new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 1));
  return new Date(d.getTime() + r.notice_days * 86_400_000);
}

export type LocationCase = "remote" | "commute" | "relocate" | "unknown";

/** remote, commute (a city in selection.yml commute_cities), relocate, or unknown (no city). */
export function locationCase(data: CvData, city: string | undefined, workMode: string | undefined): LocationCase {
  if (workMode === "remote") return "remote";
  if (!city) return "unknown";
  const c = city.toLowerCase();
  return (data.config("selection").commute_cities ?? []).some((x) => c.includes(x.toLowerCase())) ? "commute" : "relocate";
}

/** The last day the user is available as a student, or null when the profile gives no study end. */
export function availableUntil(data: CvData): Date | null {
  const v = data.profile().logistics?.study_end?.available_as_student_until;
  const m = text(v).match(/(\d{4})-(\d{2})/);
  return m ? new Date(Date.UTC(Number(m[1]), Number(m[2]), 0)) : null;
}

const CEFR = ["A1", "A2", "B1", "B2", "C1", "C2"];

/** Compares a required level with the profile's. fluent and native count as C1 and C2. */
export function languageFit(data: CvData, required: string, language: string): { ok: boolean; note: string } {
  if (!required || required === "none" || required === "unknown") return { ok: true, note: required === "unknown" ? "not stated" : "not required" };
  const mine = data.profile().languages?.find((l) => l.language.toLowerCase() === language)?.cefr ?? "none";
  const need = ({ fluent: "C1", native: "C2" } as Record<string, string>)[required] ?? required;
  const ok = mine === "Native" || (CEFR.indexOf(mine) !== -1 && CEFR.indexOf(mine) >= CEFR.indexOf(need));
  return { ok, note: `requires ${required}, have ${mine}` };
}
