// Personal form fields: address, contact, education, job, languages, salary expectation and
// date of birth, read from the user's profile (application_details and the blocks beside it).
// A field the profile leaves empty is unknown and stays for the user. It does not write the
// form; provenance.ts records what the agent wrote.

import { readFileSync } from "node:fs";

import { parse } from "yaml";

import { JD_ENUMS } from "../tailoring/application.ts";
import { AnswersError, CONFIDENCE } from "./bank.ts";
import { errorMessage } from "../util/error.ts";

/** Every field get_personal_field can resolve. */
export const PERSONAL_FIELDS = [
  "street",
  "postal_code",
  "city",
  "country",
  "nationality",
  "salutation",
  "salary_expectation",
  "date_of_birth",
  // Contact details from `personal` (every form asks for them).
  "first_name",
  "last_name",
  "email",
  "phone",
  // The degree in progress, from `education`.
  "school",
  "degree",
  "field_of_study",
  "graduation_date",
  "study_start_date",
  "current_grade",
  // The completed degree that ended last, from `education`.
  "previous_school",
  "previous_degree",
  "previous_start_date",
  "previous_end_date",
  "previous_grade",
  "previous_grade_de",
  // The main job, the first entry of `experience`.
  "employer",
  "job_title",
  "job_start_date",
  "job_end_date",
  // CEFR levels from `languages` and the notice period from `logistics`.
  "german_level",
  "english_level",
  "notice_period_days",
  // Weekly hours and how long they can work as a student, from `logistics`.
  "weekly_hours_semester",
  "weekly_hours_breaks",
  "available_until",
] as const;
export type PersonalField = (typeof PERSONAL_FIELDS)[number];

export const FORM_LANGS = ["en", "de"] as const;
export type FormLang = (typeof FORM_LANGS)[number];

export const ROLE_TYPES = JD_ENUMS.roleType;
export type RoleType = (typeof ROLE_TYPES)[number];

/** The salary_expectation key for each role type the profile has an expectation for. */
const SALARY_KEYS: Partial<Record<RoleType, string>> = {
  werkstudent: "werkstudent",
  internship: "internship",
  "full-time": "full_time",
};

export interface PersonalRequest {
  field: PersonalField;
  required: boolean;
  lang?: FormLang | undefined;
  roleType?: RoleType | undefined;
}

export interface PersonalValue {
  status: "answered" | "unknown" | "withheld";
  value: string | null;
  source: "profile";
  /** The profile path the value comes from, for example application_details.address.city. */
  ref: string;
  confidence: number | null;
  reason: string | null;
}

/** Reads application_details plus derived blocks from the profile; throws AnswersError when the file or the block is missing. */
export function loadApplicationDetails(profilePath: string): Record<string, unknown> {
  let doc: unknown;
  try {
    doc = parse(readFileSync(profilePath, "utf8"));
  } catch (error) {
    throw new AnswersError(`Cannot read the profile ${profilePath}: ${errorMessage(error)}`);
  }
  const details = typeof doc === "object" && doc !== null ? (doc as Record<string, unknown>)["application_details"] : undefined;
  if (typeof details !== "object" || details === null || Array.isArray(details)) {
    throw new AnswersError(`The profile ${profilePath} has no application_details block; the user fills it once (spec, prerequisites).`);
  }
  return {
    ...(details as Record<string, unknown>),
    contact: contactOf(doc),
    education: educationOf(doc),
    previous: previousOf(doc),
    job: jobOf(doc),
    languages: languagesOf(doc),
    notice: noticeOf(doc),
    logistics: logisticsOf(doc),
  };
}

/** Name, email and phone from the profile's `personal` block, as the `contact` details. */
function contactOf(doc: unknown): Record<string, string> {
  const personal = (doc as Record<string, unknown>)["personal"];
  if (typeof personal !== "object" || personal === null) return {};
  const p = personal as Record<string, unknown>;
  const [first = "", ...rest] = typeof p["full_name"] === "string" ? p["full_name"].trim().split(/\s+/) : [];
  const phone = p["phone"];
  const display = typeof phone === "object" && phone !== null ? (phone as Record<string, unknown>)["display"] : phone;
  return {
    first_name: first,
    last_name: rest.join(" "),
    email: typeof p["email"] === "string" ? p["email"] : "",
    phone: typeof display === "string" ? display : "",
  };
}

/**
 * The current degree from the profile's `education` list: the entry still in progress (no
 * end_date), as the `education` details. School and degree have English and German variants
 * (`institution_de`, `degree_de`); a key the profile does not have stays missing.
 */
function educationOf(doc: unknown): Record<string, unknown> {
  const list = (doc as Record<string, unknown>)["education"];
  if (!Array.isArray(list)) return {};
  const current = (list as unknown[]).find(
    (e): e is Record<string, unknown> => typeof e === "object" && e !== null && (e as Record<string, unknown>)["end_date"] == null,
  );
  if (current === undefined) return {};
  return {
    school: { en: current["institution"], de: current["institution_de"] ?? current["institution"] },
    degree: { en: current["degree"], de: current["degree_de"] ?? current["degree"] },
    field_of_study: current["field_of_study"],
    graduation_date: current["expected_graduation"],
    study_start_date: current["start_date"],
    current_grade: gradingOf(current)["current_gpa"],
  };
}

function objectOf(value: unknown): Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
}

function gradingOf(entry: Record<string, unknown>): Record<string, unknown> {
  return objectOf(entry["grading"]);
}

function entriesOf(doc: unknown, key: string): Record<string, unknown>[] {
  const list = objectOf(doc)[key];
  return Array.isArray(list) ? list.filter((e): e is Record<string, unknown> => typeof e === "object" && e !== null) : [];
}

/**
 * The completed degree that ended last (the entry with the latest end_date), as the
 * `previous` details. Its id is kept for the value's ref.
 */
function previousOf(doc: unknown): Record<string, unknown> {
  const done = entriesOf(doc, "education").filter((e) => typeof e["end_date"] === "string" && e["end_date"] !== "");
  const last = done.sort((a, b) => String(b["end_date"]).localeCompare(String(a["end_date"])))[0];
  if (last === undefined) return {};
  const grading = gradingOf(last);
  return {
    id: last["id"],
    school: { en: last["institution"], de: last["institution_de"] ?? last["institution"] },
    degree: { en: last["degree"], de: last["degree_de"] ?? last["degree"] },
    start_date: last["start_date"],
    end_date: last["end_date"],
    grade: grading["final_cgpa"] ?? grading["final_gpa"],
    grade_de: grading["german_equivalent"],
    gradeKey: grading["final_cgpa"] !== undefined ? "final_cgpa" : "final_gpa",
  };
}

/** The main job, the first entry of the `experience` list, as the `job` details. */
function jobOf(doc: unknown): Record<string, unknown> {
  const first = entriesOf(doc, "experience")[0];
  if (first === undefined) return {};
  return { id: first["id"], employer: first["company"], job_title: first["title"], start_date: first["start_date"], end_date: first["end_date"] };
}

/** CEFR levels by language name, from the `languages` list. */
function languagesOf(doc: unknown): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const e of entriesOf(doc, "languages")) {
    if (typeof e["language"] === "string") out[e["language"]] = e["cefr"] ?? e["level"];
  }
  return out;
}

function noticeOf(doc: unknown): Record<string, unknown> {
  return { days: objectOf(objectOf(objectOf(doc)["logistics"])["earliest_start"])["notice_days"] };
}

/** Weekly hours and the end of student availability, from `logistics`. */
function logisticsOf(doc: unknown): Record<string, unknown> {
  const logistics = objectOf(objectOf(doc)["logistics"]);
  const hours = objectOf(logistics["weekly_hours"]);
  return {
    weekly_hours_semester: hours["semester"],
    weekly_hours_breaks: hours["breaks"],
    available_until: objectOf(logistics["study_end"])["available_as_student_until"],
  };
}

const LOGISTICS_KEYS: Record<string, string> = {
  weekly_hours_semester: "weekly_hours.semester",
  weekly_hours_breaks: "weekly_hours.breaks",
  available_until: "study_end.available_as_student_until",
};

/** The profile keys each education field comes from. */
const EDUCATION_KEYS: Record<string, string> = {
  school: "institution",
  degree: "degree",
  field_of_study: "field_of_study",
  graduation_date: "expected_graduation",
  study_start_date: "start_date",
  current_grade: "grading.current_gpa",
};

const PREVIOUS_KEYS: Record<string, string> = {
  school: "institution",
  degree: "degree",
  start_date: "start_date",
  end_date: "end_date",
  grade_de: "grading.german_equivalent",
};

const JOB_KEYS: Record<string, string> = { employer: "company", job_title: "title", start_date: "start_date", end_date: "end_date" };

/** Where a details path sits in the profile, for the value's ref. */
function refOf(path: string[], details: Record<string, unknown>): string {
  const de = path[2] === "de" ? "_de" : "";
  if (path[0] === "previous") {
    const prev = objectOf(details["previous"]);
    const key = path[1] === "grade" ? `grading.${String(prev["gradeKey"])}` : PREVIOUS_KEYS[path[1] ?? ""] ?? "";
    return `education.${String(prev["id"] ?? "previous")}.${key}${de}`;
  }
  if (path[0] === "job") return `experience.${String(objectOf(details["job"])["id"] ?? "first")}.${JOB_KEYS[path[1] ?? ""] ?? ""}`;
  if (path[0] === "languages") return `languages.${path[1] ?? ""}.cefr`;
  if (path[0] === "notice") return "logistics.earliest_start.notice_days";
  if (path[0] === "logistics") return `logistics.${LOGISTICS_KEYS[path[1] ?? ""] ?? ""}`;
  if (path[0] === "contact") return ["personal", ...path.slice(1)].join(".");
  if (path[0] === "education") return `education.${EDUCATION_KEYS[path[1] ?? ""] ?? ""}${path[2] === "de" ? "_de" : ""}`;
  return ["application_details", ...path].join(".");
}

/** Resolves one field. Unknown when empty; withheld for an optional date of birth; throws AnswersError on a missing lang or role type or a non-scalar value. */
export function personalField(details: Record<string, unknown>, req: PersonalRequest): PersonalValue {
  const path = pathOf(req);
  const ref = refOf(path, details);
  if (path.length === 0) {
    return unknown("application_details.salary_expectation",`The profile has no salary expectation for role type ${String(req.roleType)}; leave the field for the user.`);
  }
  if (req.field === "date_of_birth" && !req.required) {
    return {
      status: "withheld",
      value: null,
      source: "profile",
      ref,
      confidence: null,
      reason: "The date of birth is entered only when the form requires it; leave the field empty.",
    };
  }
  let value: unknown = details;
  for (const key of path) {
    value = typeof value === "object" && value !== null ? (value as Record<string, unknown>)[key] : undefined;
  }
  if (typeof value === "number" || (typeof value === "string" && value.trim() !== "")) {
    return { status: "answered", value: String(value).trim(), source: "profile", ref, confidence: CONFIDENCE.profile, reason: null };
  }
  if (value === undefined || value === null || value === "") {
    return unknown(ref, `${ref} is not filled in the profile; leave the field for the user.`);
  }
  throw new AnswersError(`${ref} in the profile must be text or a number.`);
}

/** The keys under application_details, or [] for a role type without a salary expectation. */
function pathOf(req: PersonalRequest): string[] {
  switch (req.field) {
    case "street":
    case "postal_code":
    case "city":
    case "country":
      return ["address", req.field];
    case "salutation":
      if (req.lang === undefined) throw new AnswersError("salutation needs lang (en or de), the language of the form.");
      return ["salutation", req.lang];
    case "salary_expectation": {
      if (req.roleType === undefined) {
        throw new AnswersError("salary_expectation needs role_type, the job's role type from its front matter.");
      }
      const key = SALARY_KEYS[req.roleType];
      return key === undefined ? [] : ["salary_expectation", key];
    }
    case "first_name":
    case "last_name":
    case "email":
    case "phone":
      return ["contact", req.field];
    case "school":
    case "degree":
      return ["education", req.field, req.lang ?? "en"];
    case "field_of_study":
    case "graduation_date":
    case "study_start_date":
    case "current_grade":
      return ["education", req.field];
    case "previous_school":
    case "previous_degree":
      return ["previous", req.field.slice("previous_".length), req.lang ?? "en"];
    case "previous_start_date":
    case "previous_end_date":
    case "previous_grade":
    case "previous_grade_de":
      return ["previous", req.field.slice("previous_".length)];
    case "employer":
    case "job_title":
      return ["job", req.field];
    case "job_start_date":
    case "job_end_date":
      return ["job", req.field.slice("job_".length)];
    case "german_level":
      return ["languages", "German"];
    case "english_level":
      return ["languages", "English"];
    case "notice_period_days":
      return ["notice", "days"];
    case "weekly_hours_semester":
    case "weekly_hours_breaks":
    case "available_until":
      return ["logistics", req.field];
    case "nationality":
    case "date_of_birth":
      return [req.field];
  }
}

function unknown(ref: string, reason: string): PersonalValue {
  return { status: "unknown", value: null, source: "profile", ref, confidence: null, reason };
}
