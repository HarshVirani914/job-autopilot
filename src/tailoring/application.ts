// The per-job application folder in Resumes/applications/{Company}_{Role}/ and its
// job_posting.md, in the format the apply skill's references/job-posting.md defines
// (YAML front matter read by the cv scripts, then the posting text verbatim).

import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { stringify } from "yaml";

import type { Posting } from "../discovery/posting.ts";
import type { Contact, Intake } from "./intake.ts";

/** The apply skill keeps folder names under 40 characters. */
const MAX_FOLDER = 39;
const MAX_COMPANY = 24;

/** Legal forms and filler that do not belong in a folder name. */
const DROPPED_WORDS = new Set([
  "gmbh", "mbh", "ag", "se", "kg", "kgaa", "ohg", "gbr", "ug", "ev", "co", "inc", "ltd", "llc", "plc", "corp",
  "corporation", "limited", "bv", "nv", "sa", "sas", "sarl", "spa", "ab", "as", "oy", "the", "und", "and",
]);

/** Gender markers in German job titles: (m/w/d), w/m/x, (all genders) and similar. */
const GENDER = /\((?:[mwfdx]\s*\/\s*){1,3}[mwfdx]\)|\b(?:[mwfdx]\s*\/\s*){2,3}[mwfdx]\b|\((?:all genders?|alle geschlechter|gn\*?)\)|\*innen\b|:innen\b/gi;

export const JD_ENUMS = {
  workMode: ["on-site", "hybrid", "remote", "unknown"],
  roleType: ["werkstudent", "internship", "thesis", "full-time", "part-time", "freelance", "unknown"],
  german: ["none", "A2", "B1", "B2", "C1", "C2", "fluent", "native", "unknown"],
  english: ["none", "B1", "B2", "C1", "C2", "fluent", "native", "unknown"],
  language: ["en", "de"],
  internshipKind: ["mandatory", "voluntary", "either", "unknown"],
} as const;

/** What the agent reads from the posting (apply skill, Step 2). */
export interface ParsedPosting {
  company?: string | undefined;
  role?: string | undefined;
  url?: string | undefined;
  company_website?: string | undefined;
  job_id?: string | undefined;
  city: string;
  work_mode: (typeof JD_ENUMS.workMode)[number];
  role_type: (typeof JD_ENUMS.roleType)[number];
  internship_kind?: (typeof JD_ENUMS.internshipKind)[number] | undefined;
  hours_per_week: number | null;
  start: string | null;
  duration_months: number | null;
  german_required: (typeof JD_ENUMS.german)[number];
  english_required: (typeof JD_ENUMS.english)[number];
  posting_language: "en" | "de";
  address?: string | undefined;
  must_haves: string[];
  nice_to_haves: string[];
  responsibilities: string[];
  screener: { who: string; worries: string[] };
  contact: Contact | null;
}

/**
 * The folder name for a posting: the company without its legal form and the role
 * without gender markers, each in PascalCase, joined by "_" and kept under 40
 * characters. A name already in use (a folder on disk or another draft) gets "_2", "_3".
 */
export function folderName(company: string, role: string, applicationsDir: string, taken: Set<string>): string {
  const c = pascal(company, true).slice(0, MAX_COMPANY) || "Company";
  const roleWords = words(role.replace(GENDER, " "), false);
  let r = "";
  for (const w of roleWords) {
    if (c.length + 1 + r.length + w.length > MAX_FOLDER) break;
    r += w;
  }
  if (r === "") r = (roleWords[0] ?? "Role").slice(0, MAX_FOLDER - c.length - 1);
  const base = `${c}_${r}`;
  for (let n = 1; ; n++) {
    const suffix = n === 1 ? "" : `_${n}`;
    const name = `${base.slice(0, MAX_FOLDER - suffix.length)}${suffix}`;
    if (!taken.has(name) && !existsSync(join(applicationsDir, name))) return name;
  }
}

function pascal(text: string, dropLegal: boolean): string {
  return words(text, dropLegal).join("");
}

function words(text: string, dropLegal: boolean): string[] {
  return transliterate(text)
    .split(/[^A-Za-z0-9]+/)
    .filter((w) => w !== "" && !(dropLegal && DROPPED_WORDS.has(w.toLowerCase())))
    .map((w) => w[0]!.toUpperCase() + w.slice(1));
}

function transliterate(text: string): string {
  return text
    .replace(/ä/g, "ae").replace(/ö/g, "oe").replace(/ü/g, "ue")
    .replace(/Ä/g, "Ae").replace(/Ö/g, "Oe").replace(/Ü/g, "Ue")
    .replace(/ß/g, "ss")
    .normalize("NFKD")
    .replace(/[̀-ͯ]/g, "");
}

/** The front matter of job_posting.md: the agent's reading of the posting plus the intake answers. */
export function frontMatterFor(posting: Posting, parsed: ParsedPosting, intake: Intake): Record<string, unknown> {
  const fm: Record<string, unknown> = {
    company: parsed.company ?? posting.company,
    role: parsed.role ?? posting.title,
    url: parsed.url ?? posting.applyUrl,
  };
  if (parsed.company_website !== undefined) fm["company_website"] = parsed.company_website;
  if (parsed.job_id !== undefined) fm["job_id"] = parsed.job_id;
  Object.assign(fm, {
    city: parsed.city,
    work_mode: parsed.work_mode,
    role_type: parsed.role_type,
    ...(parsed.internship_kind !== undefined && { internship_kind: parsed.internship_kind }),
    hours_per_week: parsed.hours_per_week,
    start: parsed.start,
    duration_months: parsed.duration_months,
    german_required: parsed.german_required,
    english_required: parsed.english_required,
    cv_lang: intake.cvLang,
    cover_letter: intake.coverLetter,
    send_date: intake.sendDate,
    start_date: intake.startDate,
    posting_language: parsed.posting_language,
  });
  if (parsed.address !== undefined) fm["address"] = parsed.address;
  Object.assign(fm, {
    must_haves: parsed.must_haves,
    nice_to_haves: parsed.nice_to_haves,
    responsibilities: parsed.responsibilities,
    screener: parsed.screener,
    contact: intake.contact,
  });
  return fm;
}

/** Writes job_posting.md: the front matter, then the posting's text as discovery stored it. */
export function writeJobPosting(appDir: string, frontMatter: Record<string, unknown>, posting: Posting): string {
  mkdirSync(appDir, { recursive: true });
  const file = join(appDir, "job_posting.md");
  // Resumes reads it with js-yaml (YAML 1.1), which turns a bare 2026-11-29 into a Date:
  // strings are quoted, as in the apply skill's example.
  const yaml = stringify(frontMatter, { lineWidth: 0, defaultStringType: "QUOTE_DOUBLE", defaultKeyType: "PLAIN" }).trimEnd();
  writeFileSync(file, `---\n${yaml}\n---\n\n${posting.description.trim()}\n`, "utf8");
  return file;
}
