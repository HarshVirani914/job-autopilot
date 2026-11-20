// Personal form fields (spec user story 37): address, nationality, salutation, salary
// expectation per role type and date of birth, read from the application_details block
// of Harsh's profile (Resumes/profile/personal_profile.yml), the single source of truth.
// A field left "" (or null) is unknown and the form field is left for Harsh; the date of
// birth is given only when the form requires it.

import { readFileSync } from "node:fs";

import { parse } from "yaml";

import { JD_ENUMS } from "../tailoring/application.ts";
import { AnswersError, CONFIDENCE } from "./bank.ts";

export const PERSONAL_FIELDS = [
  "street",
  "postal_code",
  "city",
  "country",
  "nationality",
  "salutation",
  "salary_expectation",
  "date_of_birth",
  // Contact details, from the profile's `personal` block (every form asks for them).
  "first_name",
  "last_name",
  "email",
  "phone",
] as const;
export type PersonalField = (typeof PERSONAL_FIELDS)[number];

export const FORM_LANGS = ["en", "de"] as const;
export type FormLang = (typeof FORM_LANGS)[number];

export type RoleType = (typeof JD_ENUMS.roleType)[number];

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

export function loadApplicationDetails(profilePath: string): Record<string, unknown> {
  let doc: unknown;
  try {
    doc = parse(readFileSync(profilePath, "utf8"));
  } catch (error) {
    throw new AnswersError(`Cannot read the profile ${profilePath}: ${error instanceof Error ? error.message : String(error)}`);
  }
  const details = typeof doc === "object" && doc !== null ? (doc as Record<string, unknown>)["application_details"] : undefined;
  if (typeof details !== "object" || details === null || Array.isArray(details)) {
    throw new AnswersError(`The profile ${profilePath} has no application_details block; Harsh fills it once (spec, prerequisites).`);
  }
  return { ...(details as Record<string, unknown>), contact: contactOf(doc) };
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

export function personalField(details: Record<string, unknown>, req: PersonalRequest): PersonalValue {
  const path = pathOf(req);
  const ref = [path[0] === "contact" ? "personal" : "application_details", ...path.filter((k) => k !== "contact")].join(".");
  if (path.length === 0) {
    return unknown("application_details.salary_expectation",`The profile has no salary expectation for role type ${String(req.roleType)}; leave the field for Harsh.`);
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
    return unknown(ref, `${ref} is not filled in the profile; leave the field for Harsh.`);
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
    case "nationality":
    case "date_of_birth":
      return [req.field];
  }
}

function unknown(ref: string, reason: string): PersonalValue {
  return { status: "unknown", value: null, source: "profile", ref, confidence: null, reason };
}
