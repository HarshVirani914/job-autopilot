// The shapes of the user's files the CV commands read: the profile, the library and
// story cards, config/selection.yml and config/synonyms.yml. Fields are optional where
// the files may leave them out; the commands fail with a message where one is needed.

export type Lang = "en" | "de";
export type Bilingual = string | { en?: string; de?: string };

export interface Profile {
  personal: {
    full_name: string;
    preferred_name?: string;
    email?: string;
    phone?: { display?: string };
    location?: { display?: string; display_de?: string; city?: string };
    links?: { linkedin?: { handle?: string; url?: string }; github?: { handle?: string; url?: string }; portfolio?: string };
    photo?: { path?: string; alt?: string };
    current_focus?: string[];
    current_focus_de?: string[];
  };
  education?: {
    degree: string; degree_de?: string; institution: string; institution_de?: string; short_name?: string;
    location?: string; location_de?: string; start_date?: string; end_date?: string; expected_graduation?: string;
    status?: string; grading?: { display_en?: string; display_de?: string }; key_modules?: string[]; key_modules_de?: string[];
  }[];
  awards?: { title: string; organization?: string; organization_de?: string; year?: string | number; description?: string; proof_url?: string; news_url?: string }[];
  certifications?: { id: string; name: string; issuer?: string; date?: string; date_display?: string; credential_url?: string }[];
  languages?: { language: string; language_de?: string; display?: string; display_de?: string; level?: string; cefr?: string }[];
  availability?: { start_date?: string; weekly_hours?: string; weekly_hours_de?: string; commitment?: string; commitment_de?: string };
  experience?: {
    id: string; title: string; company: string; company_url?: string; location?: string; location_de?: string;
    start_date: string; end_date?: string | null; employment_type?: string;
    /** The story card (library/bullets/{story}.yml) whose bullets this entry shows. */
    story?: string;
  }[];
  skills?: Record<string, unknown[]>;
  research?: { topic: string; summary?: string }[];
  logistics?: Logistics;
}

export interface Logistics {
  /** Where the user lives, for the fit check's location row ("Hof, Bavaria"). */
  current_location?: string;
  earliest_start?: { notice_days: number; month_end_cutoff_day: number };
  /** Students: hours a week in the semester and in breaks. Leave out when not a student. */
  weekly_hours?: { semester: number; breaks: number };
  /** Students: the last month (YYYY-MM) they are available as a student. */
  study_end?: { available_as_student_until?: string };
  /** Whether the user's degree requires a mandatory internship (Pflichtpraktikum). */
  mandatory_internship?: boolean;
  /** A work permit's limit on full days a year (140 for many students in Germany). */
  permit_full_days_per_year?: number;
  /** Role types the user does not take, each with the reason fit.md gives. */
  excluded_role_types?: Record<string, string>;
}

export interface LibraryItem {
  id: string;
  kind: string;
  story: string | null;
  angles: string[];
  en?: string;
  de?: string;
  approved?: boolean;
  provisional?: boolean;
  sources?: string[];
  for_app?: string;
  place?: string;
  after?: string;
  basis?: string;
  part?: string;
  critical?: boolean;
}

export interface StoryDisplay {
  name?: Bilingual;
  subtitle?: Bilingual;
  link?: string;
  tech?: string;
  title?: string;
  meta?: { en?: string; de?: string };
}

export interface StoryCard {
  id: string;
  confirmed?: boolean;
  what_i_did?: string;
  facts_i_must_not_claim?: string[];
  parts?: { what_i_did?: string; tools?: string[]; facts_i_must_not_claim?: string[] }[];
}

export interface AngleConfig {
  accent: string;
  headline: string;
  summary: string;
  experience: { ref: string; story?: string; max: number; prefer?: string[]; include_if_jd?: string[] }[];
  projects: { max: number; per_project: number; prefer: string[] };
  thesis: { include: boolean; max?: number; prefer?: string[] };
  skills: { group: string; group_de?: string; items: string[] }[];
  certifications?: string[];
  awards?: string[];
  research?: boolean;
  letter: { prefer: string[] };
}

export interface SelectionConfig {
  angle: {
    order: string[];
    weights: Record<string, number>;
    keywords: Record<string, string[]>;
    force_by_role_type?: Record<string, string>;
  };
  min_score: number;
  generic_terms: string[];
  angles: Record<string, AngleConfig>;
  project_pool: string[];
  layout?: string;
  show: string[];
  commute_cities: string[];
  letter: {
    story_paragraphs: { max: number; max_with_opening?: number };
    adaptability?: { prefer?: string[]; skip_for_apps?: string[] };
    permit?: string | null;
    permit_fulltime?: string | null;
    closing: string;
    words: { min: number; max: number };
  };
  /** Extra truth-check rules for this user's facts. */
  truth?: {
    /** Phrases that must never appear: a regular expression (case-insensitive) and why. */
    banned?: { pattern: string; why: string }[];
    /** "N months" may only say one of these numbers (in digits or words). */
    months?: (number | string)[];
  };
}

export interface JobPosting {
  company: string;
  role: string;
  url?: string;
  company_website?: string;
  job_id?: string;
  city: string;
  work_mode: "on-site" | "hybrid" | "remote" | "unknown";
  role_type: "werkstudent" | "internship" | "thesis" | "full-time" | "part-time" | "freelance" | "unknown";
  internship_kind?: "mandatory" | "voluntary" | "either" | "unknown";
  hours_per_week?: number;
  start?: string;
  duration_months?: number;
  start_date?: string;
  start_text?: string;
  address?: string;
  posting_language: Lang;
  german_required: string;
  english_required: string;
  cv_lang: Lang;
  cover_letter: boolean;
  send_date?: string;
  must_haves: string[];
  nice_to_haves: string[];
  responsibilities: string[];
  screener: Record<string, unknown>;
  contact?: { name?: string; last_name?: string; gender?: string } | null;
}

/** A content reference: free text (legacy), or library ids with optional edit and slots. */
export type TextRef = string | { lib: string | string[]; text?: string; slots?: Record<string, unknown> };
