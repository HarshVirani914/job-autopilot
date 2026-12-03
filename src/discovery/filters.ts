// Hard filters: title and exclusions, freshness and the
// search area from search.yml; on-site rules, start date and study end from profile
// logistics; and the German level. Weekly hours are deliberately not a hard filter:
// the user is open to more than the semester hours and settles them with the company.
// A posting is filtered only on clear evidence in its own text; anything the filters
// cannot read passes on to scoring and the fit gate.
//
// The search area is Germany (search.yml `locations.inside`): the user's residence
// permit covers work in Germany, so a role tied to another country is filtered, while
// remote roles open to a region in `locations.remote_open_to` pass. Places search.yml
// does not name are looked up in a GeoNames place list (places.ts): a German town
// passes, a foreign city or country is filtered, and a location naming no known place
// passes on to scoring.

import { exceedsLevel, germanRequirement } from "./german.ts";
import { earliestStart, startOfDay, type Logistics } from "./logistics.ts";
import { placesIn } from "./places.ts";
import type { NormalisedPosting, Posting } from "./posting.ts";
import type { SearchConfig } from "./search.ts";

export type WorkMode = "remote" | "hybrid" | "onsite";
export type RoleType = "working-student" | "internship" | "part-time" | "full-time";
type Region = "inside" | "open" | "foreign" | "unknown";

const DAY_MS = 86_400_000;

/** Returns why the posting is filtered, or null when it passes every hard filter. */
export function hardFilterReason(p: Posting, l: Logistics, s: SearchConfig, now: Date): string | null {
  return (
    titleReason(p, s) ??
    exclusionReason(p, s) ??
    freshnessReason(p, s, now) ??
    locationReason(p, s) ??
    onsiteReason(p, l) ??
    startDateReason(p, l, now) ??
    studyEndReason(p, l, now) ??
    germanReason(p, s)
  );
}

// --- dealbreakers -----------------------------------------------------------------

export const DEALBREAKERS = ["work_permit", "location", "german", "enrolment", "hours"] as const;
export type Dealbreaker = (typeof DEALBREAKERS)[number];

export const DEALBREAKER_WORDS: Record<Dealbreaker, string> = {
  work_permit: "work permit",
  location: "place or relocation",
  german: "German level",
  enrolment: "enrolment",
  hours: "weekly hours",
};

/** The dealbreakers the user has set. */
export function activeDealbreakers(s: SearchConfig): Dealbreaker[] {
  const d = s.dealbreakers;
  const on: Record<Dealbreaker, boolean> = { work_permit: d.workPermit, location: d.location, german: d.german, enrolment: d.enrolment, hours: d.maxHours !== null };
  return DEALBREAKERS.filter((name) => on[name]);
}

/**
 * Why a posting is not taken on where only the user's dealbreakers may reject a job: it is
 * outside what is searched for (title, exclusion, freshness) or it breaks a dealbreaker the
 * user has set. Null when neither. A start date rejects nothing.
 */
export function rejectionReason(p: Posting, l: Logistics, s: SearchConfig, now: Date): string | null {
  const broken: Record<Dealbreaker, () => string | null> = {
    work_permit: () => locationReason(p, s),
    location: () => onsiteReason(p, l),
    german: () => germanReason(p, s),
    enrolment: () => studyEndReason(p, l, now),
    hours: () => hoursReason(p, s),
  };
  let reason = titleReason(p, s) ?? exclusionReason(p, s) ?? freshnessReason(p, s, now);
  for (const name of activeDealbreakers(s)) reason ??= broken[name]();
  return reason;
}

// --- title and exclusions -------------------------------------------------------

/** Whether a title names a search topic and no exclusion: the title filters it would pass. */
export function titlePasses(title: string, s: SearchConfig): boolean {
  return titleReason({ title }, s) === null && exclusionReason({ title }, s) === null;
}

function titleReason(p: Pick<NormalisedPosting, "title">, s: SearchConfig): string | null {
  if (s.titles.some((t) => startsWord(p.title, t))) return null;
  return "title: names none of the search topics";
}

function exclusionReason(p: Pick<NormalisedPosting, "title">, s: SearchConfig): string | null {
  const hit = s.exclusions.find((t) => mentions(p.title, t, true));
  return hit ? `exclusion: title contains "${hit}"` : null;
}

// --- freshness ----------------------------------------------------------------

/** Whole days since the posting went live (or was first seen, when the source gives no date). */
export function ageDays(p: Posting, now: Date): number {
  const since = Date.parse(p.postedAt ?? p.firstSeen);
  return Math.max(0, Math.floor((now.getTime() - since) / DAY_MS));
}

function freshnessReason(p: Posting, s: SearchConfig, now: Date): string | null {
  const age = ageDays(p, now);
  if (age <= s.freshnessDays) return null;
  return `freshness: ${p.postedAt ? "posted" : "first seen"} ${age} days ago, outside the ${s.freshnessDays}-day window`;
}

// --- location ---------------------------------------------------------------

const FOREIGN_PLACES = [
  "United States", "USA", "U.S.", "US", "Canada", "Mexico", "Brazil", "Argentina",
  "United Kingdom", "UK", "England", "Ireland", "France", "Netherlands", "Belgium", "Spain",
  "Portugal", "Italy", "Poland", "Czech", "Romania", "Switzerland", "Austria", "Sweden",
  "Denmark", "Norway", "Finland", "Israel", "India", "Singapore", "Japan", "China",
  "Australia", "New Zealand", "London", "Paris", "Amsterdam", "Dublin", "Zurich", "Zürich",
  "Vienna", "Wien", "Warsaw", "Barcelona", "Madrid", "Lisbon", "Stockholm", "Copenhagen",
  "New York", "San Francisco", "Seattle", "Boston", "Austin", "Chicago", "Toronto",
  "Bangalore", "Bengaluru", "Tel Aviv", "United Arab Emirates", "UAE", "Dubai", "Abu Dhabi",
  "Saudi Arabia", "Riyadh", "Qatar", "Turkey", "Türkiye", "Istanbul", "Greece", "Hungary",
  "Budapest", "Bulgaria", "Serbia", "Croatia", "Slovakia", "Slovenia", "Ukraine", "Lithuania",
  "Latvia", "Estonia", "Luxembourg", "South Africa", "Egypt", "Nigeria", "Kenya", "Colombia",
  "Chile", "Peru", "Philippines", "Vietnam", "Indonesia", "Malaysia", "Thailand", "Korea",
  "Seoul", "Taiwan", "Hong Kong", "Tokyo", "Sydney", "Melbourne", "Prague", "Bucharest",
  "Krakow", "Kraków", "Milan", "Rome", "Brussels", "Oslo", "Helsinki", "Edinburgh",
  "Manchester", "Montreal", "Vancouver", "Los Angeles", "Denver", "Atlanta", "Washington",
  "Mountain View", "Palo Alto", "San Jose", "Sunnyvale", "Menlo Park", "San Diego", "Pittsburgh",
  // US states, for "City, State" locations without the two-letter code
  "Alabama", "Alaska", "Arizona", "Arkansas", "California", "Colorado", "Connecticut", "Delaware",
  "Florida", "Hawaii", "Idaho", "Illinois", "Indiana", "Iowa", "Kansas", "Kentucky", "Louisiana",
  "Maine", "Maryland", "Massachusetts", "Michigan", "Minnesota", "Mississippi", "Missouri", "Montana",
  "Nebraska", "Nevada", "New Hampshire", "New Jersey", "New Mexico", "North Carolina", "North Dakota",
  "Ohio", "Oklahoma", "Oregon", "Pennsylvania", "Rhode Island", "South Carolina", "South Dakota",
  "Tennessee", "Texas", "Utah", "Vermont", "Virginia", "West Virginia", "Wisconsin", "Wyoming",
];

/** Places reachable from each named area in the profile, for the relocation rule. */
const AREAS: Record<string, string[]> = {
  nuremberg: ["Nuremberg", "Nürnberg", "Fürth", "Erlangen", "Schwabach", "Herzogenaurach"],
  munich: ["Munich", "München", "Garching", "Unterföhring", "Ismaning", "Unterschleißheim"],
  cologne: ["Cologne", "Köln"],
  hof: ["Hof"],
};

/**
 * Whether `text` names `term` as a whole word. Short codes (US, UK, EU) must match in
 * capitals unless `anyCase`; longer names match in any case.
 */
function mentions(text: string, term: string, anyCase = false): boolean {
  const flags = term.length <= 3 && !anyCase ? "" : "i";
  return new RegExp(`(^|[^\\p{L}\\p{N}])${escape(term)}($|[^\\p{L}\\p{N}])`, `u${flags}`).test(text);
}

/** Whether `text` has a word starting with `term`; terms of three letters or fewer must be whole words. */
function startsWord(text: string, term: string): boolean {
  if (term.length <= 3) return mentions(text, term, true);
  return new RegExp(`(^|[^\\p{L}\\p{N}])${escape(term)}`, "iu").test(text);
}

/**
 * Where a location is. Each part ("Berlin | London", "Ditzingen; Shanghai") is placed on
 * its own and the location takes the best: inside, then open, then foreign. A part is
 * inside when it names a search.yml place, or a German place and nothing foreign
 * ("Bergen, Norway" is the Norwegian Bergen, "Fort Worth, TX" is not Worth).
 */
function region(location: string, s: SearchConfig): Region {
  if (location.trim() === "") return "unknown";
  const parts = location.split(/[|;/\n]/).filter((p) => p.trim() !== "");
  const regions = parts.map((part) => partRegion(part, s));
  for (const r of ["inside", "open", "foreign"] as const) if (regions.includes(r)) return r;
  return "unknown";
}

function partRegion(part: string, s: SearchConfig): Region {
  if (s.insidePlaces.some((p) => mentions(part, p))) return "inside";
  const named = placesIn(part);
  // A foreign country named outright, a place from the foreign list, or "City, ST" (the
  // US state format) outweighs a German town of the same name ("Fort Worth, TX").
  const foreignNamed =
    [...named.countries].some((c) => c !== "DE") ||
    FOREIGN_PLACES.some((p) => mentions(part, p)) ||
    /,\s*[A-Z]{2}\s*$/.test(part);
  if (named.german && !foreignNamed) return "inside";
  if (s.remoteOpenTo.some((p) => mentions(part, p))) return "open";
  if (foreignNamed || named.foreign.size > 0) return "foreign";
  return "unknown";
}

/** Remote or hybrid when the location or title says so, else on-site. */
export function workMode(p: NormalisedPosting): WorkMode {
  const where = `${p.location} ${p.title}`;
  if (/\b(remote|home ?office|work from home)\b/i.test(where)) return "remote";
  if (/\bhybrid\b/i.test(where)) return "hybrid";
  return "onsite";
}

function locationReason(p: NormalisedPosting, s: SearchConfig): string | null {
  if (region(p.location, s) !== "foreign") return null;
  const mode = workMode(p);
  return mode === "remote"
    ? `location: remote role limited to ${p.location}, outside Germany`
    : `location: ${mode} in ${p.location}, outside Germany`;
}

// --- on-site rules ------------------------------------------------------------

function onsiteReason(p: NormalisedPosting, l: Logistics): string | null {
  const mode = workMode(p);
  const allowed: Record<Logistics["remotePreference"], WorkMode[]> = {
    any: ["remote", "hybrid", "onsite"],
    remote: ["remote"],
    hybrid: ["remote", "hybrid"],
    onsite: ["hybrid", "onsite"],
  };
  if (!allowed[l.remotePreference].includes(mode)) {
    return `on-site: ${mode} role, but the profile accepts ${allowed[l.remotePreference].join(" or ")} only`;
  }
  if (mode === "remote" || l.relocationWilling || p.location.trim() === "") return null;
  const places = mode === "onsite" ? l.onsiteWithoutRelocation : [...l.onsiteWithoutRelocation, ...l.reachableForOccasionalOfficeDays];
  const reachable = places.flatMap(expandPlace);
  if (reachable.some((place) => mentions(p.location, place))) return null;
  return `on-site: ${mode} in ${p.location} needs relocation, and the profile does not relocate`;
}

function expandPlace(place: string): string[] {
  const name = place.replace(/\s+area$/i, "").trim();
  const key = Object.keys(AREAS).find((k) => AREAS[k]?.some((alias) => alias.toLowerCase() === name.toLowerCase()));
  return key ? (AREAS[key] ?? [name]) : [name];
}

// --- role type ------------------------------------------------------------------

/** Read from the title only: descriptions mention student programmes in boilerplate. */
export function roleType(p: NormalisedPosting): RoleType {
  if (/werkstudent|working student|studentische|student assistant|student job/i.test(p.title)) return "working-student";
  if (/\bintern(ship)?\b|praktik/i.test(p.title)) return "internship";
  if (/part[- ]time|teilzeit/i.test(p.title)) return "part-time";
  return "full-time";
}

// --- start date and study end -----------------------------------------------------

const MONTHS: Record<string, number> = {
  january: 0, januar: 0, jan: 0, february: 1, februar: 1, feb: 1, march: 2, märz: 2, maerz: 2, mar: 2,
  april: 3, apr: 3, may: 4, mai: 4, june: 5, juni: 5, jun: 5, july: 6, juli: 6, jul: 6,
  august: 7, aug: 7, september: 8, sep: 8, sept: 8, october: 9, oktober: 9, oct: 9, okt: 9,
  november: 10, nov: 10, december: 11, dezember: 11, dec: 11, dez: 11,
};
// Word-bounded so "Startup founded in March 2015" names no start date.
const START_WORD = String.raw`\b(?:starting\s+(?:on|in|from)|start(?:ing)?(?:\s+date)?|beginn|eintritt(?:sdatum|stermin)?|ab)\b`;

/** The start date the posting names, or null when it names none ("ab sofort" names none). */
export function statedStart(text: string): Date | null {
  const dotted = new RegExp(String.raw`${START_WORD}[^\n\d.]{0,20}?(\d{1,2})\.(\d{1,2})\.(\d{4})`, "iu").exec(text);
  if (dotted) return utc(Number(dotted[3]), Number(dotted[2]) - 1, Number(dotted[1]));
  const iso = new RegExp(String.raw`${START_WORD}[^\n\d]{0,20}?(\d{4})-(\d{2})-(\d{2})`, "iu").exec(text);
  if (iso) return utc(Number(iso[1]), Number(iso[2]) - 1, Number(iso[3]));
  const monthNames = Object.keys(MONTHS).join("|");
  const named = new RegExp(String.raw`${START_WORD}[^\n\d]{0,20}?\b(${monthNames})\.?\s+(\d{4})`, "iu").exec(text);
  if (named) {
    const month = MONTHS[named[1]!.toLowerCase()];
    if (month !== undefined) return utc(Number(named[2]), month, 1);
  }
  return null;
}

/** The fixed duration in months the posting names, or null. */
export function statedDurationMonths(text: string): number | null {
  const m =
    /(?:for|duration|dauer|für|zeitraum|period of|at least|mindestens|minimum(?: of)?)\s*:?\s*(?:a\s+)?(?:period of\s+)?(?:at least\s+|mindestens\s+)?(\d{1,2})\s*(?:months?|monate?n?)(?![\p{L}])/iu.exec(text) ??
    /\b(\d{1,2})[- ]?(?:months?|monats?)[- ](?:internship|praktikum|contract|position|role)/iu.exec(text);
  const months = m ? Number(m[1]) : null;
  return months && months > 0 && months <= 36 ? months : null;
}

function startDateReason(p: NormalisedPosting, l: Logistics, now: Date): string | null {
  const start = statedStart(p.description);
  const earliest = earliestStart(l, now);
  if (!start || start >= earliest) return null;
  return `start date: posting starts ${day(start)}, earliest possible start is ${day(earliest)}`;
}

function studyEndReason(p: NormalisedPosting, l: Logistics, now: Date): string | null {
  const type = roleType(p);
  if (type !== "working-student" && type !== "internship") return null;
  const stated = statedStart(p.description);
  if (stated && stated > l.studentUntil) {
    return `study end: starts ${day(stated)}, after enrolment ends ${day(l.studentUntil)}`;
  }
  const months = statedDurationMonths(`${p.title}\n${p.description}`);
  if (months === null) return null;
  const start = stated ?? earliestStart(l, now);
  const end = new Date(utc(start.getUTCFullYear(), start.getUTCMonth() + months, start.getUTCDate()).getTime() - DAY_MS);
  if (end <= l.studentUntil) return null;
  return `study end: ${months}-month role from ${day(start)} runs to ${day(end)}, past enrolment end ${day(l.studentUntil)}`;
}

// --- weekly hours -----------------------------------------------------------------

const HOURS_RANGE = String.raw`(\d{1,2})(?:\s*(?:-|–|to|bis)\s*\d{1,2})?`;
const HOURS_PATTERNS = [
  new RegExp(String.raw`${HOURS_RANGE}\s*(?:h|hrs?|hours?|stunden|std\.?)\s*(?:/|per|a|pro|in der|die)\s*(?:week|wk|woche|w)(?![\p{L}])`, "giu"),
  new RegExp(String.raw`${HOURS_RANGE}[- ](?:hour|stunden)[- ](?:week|woche)`, "giu"),
];
const UPPER_BOUND = /(?:up to|bis zu|max(?:imum|imal|\.)?(?: of)?|höchstens|no more than)\s*$/i;

/** The fewest weekly hours the posting asks for, or null when it names none; "up to 20 hours" asks for none. */
export function leastWeeklyHours(text: string): number | null {
  const asked = HOURS_PATTERNS.flatMap((pattern) => [...text.matchAll(pattern)])
    .filter((m) => !UPPER_BOUND.test(text.slice(Math.max(0, m.index - 20), m.index)))
    .map((m) => Number(m[1]));
  return asked.length > 0 ? Math.min(...asked) : null;
}

function hoursReason(p: NormalisedPosting, s: SearchConfig): string | null {
  const hours = leastWeeklyHours(`${p.title}\n${p.description}`);
  const most = s.dealbreakers.maxHours;
  if (hours === null || most === null || hours <= most) return null;
  return `hours: asks for at least ${hours} hours a week, above your ${most}`;
}

// --- German level ------------------------------------------------------------------

function germanReason(p: NormalisedPosting, s: SearchConfig): string | null {
  const german = germanRequirement(p.description);
  if (!exceedsLevel(german, s.germanMaxLevel)) return null;
  return `german: requires ${german.level} (confidence ${german.confidence}: "${german.evidence}"), above ${s.germanMaxLevel}`;
}

function utc(year: number, month: number, date: number): Date {
  return startOfDay(new Date(Date.UTC(year, month, date)));
}

function day(date: Date): string {
  return date.toISOString().slice(0, 10);
}

function escape(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}
