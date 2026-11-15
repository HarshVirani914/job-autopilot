// Hard filters from profile logistics (spec user story 14): location, on-site rules,
// hours, start date and study end. A posting is filtered only on clear evidence in
// its own text; anything the filters cannot read passes on to scoring and the fit
// gate. The Germany location signals are taken from ashishtiwari03/work-in-germany
// (MIT, config.yml `germany_signals`) and extended.
//
// The search area is Germany: Harsh's residence permit covers work in Germany, so a
// role tied to another country is filtered, while remote roles open to Germany, the
// EU, Europe, EMEA or DACH pass. search.yml (#6) will make the area configurable.

import { earliestStart, startOfDay, type Logistics } from "./logistics.ts";
import type { NormalisedPosting } from "./posting.ts";

export type WorkMode = "remote" | "hybrid" | "onsite";
export type RoleType = "working-student" | "internship" | "part-time" | "full-time";
type Region = "germany" | "europe" | "foreign" | "unknown";

/** Returns why the posting is filtered, or null when it passes every hard filter. */
export function hardFilterReason(p: NormalisedPosting, l: Logistics, now: Date): string | null {
  return (
    locationReason(p) ??
    onsiteReason(p, l) ??
    hoursReason(p, l) ??
    startDateReason(p, l, now) ??
    studyEndReason(p, l, now)
  );
}

// --- location ---------------------------------------------------------------

const GERMAN_PLACES = [
  // work-in-germany germany_signals.cities
  "Berlin", "Munich", "München", "Hamburg", "Frankfurt", "Stuttgart", "Cologne", "Köln",
  "Düsseldorf", "Dusseldorf", "Leipzig", "Dresden", "Nuremberg", "Nürnberg", "Hannover",
  "Hanover", "Bonn", "Mannheim", "Karlsruhe", "Aachen", "Heidelberg", "Darmstadt",
  "Paderborn", "Bielefeld", "Dortmund", "Essen", "Freiburg", "Erlangen", "Wolfsburg",
  "Walldorf", "Göppingen", "Regensburg", "Ingolstadt", "Potsdam", "Sindelfingen",
  "Gütersloh", "Espelkamp", "Lippstadt", "Augsburg", "Jena", "Garching", "Herzogenaurach",
  // work-in-germany germany_signals.regions (DACH counts as Europe below)
  "Germany", "Deutschland",
  // added
  "Hof", "Fürth", "Bamberg", "Bayreuth", "Würzburg", "Bavaria", "Bayern",
];
const EUROPE_WIDE = ["EMEA", "Europe", "European Union", "EU", "DACH", "Worldwide", "Anywhere", "Global"];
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
];

/** Places reachable from each named area in the profile, for the relocation rule. */
const AREAS: Record<string, string[]> = {
  nuremberg: ["Nuremberg", "Nürnberg", "Fürth", "Erlangen", "Schwabach", "Herzogenaurach"],
  munich: ["Munich", "München", "Garching", "Unterföhring", "Ismaning", "Unterschleißheim"],
  cologne: ["Cologne", "Köln"],
  hof: ["Hof"],
};

function mentions(text: string, place: string): boolean {
  // Short codes (US, UK, EU) must match in capitals; names match in any case.
  const flags = place.length <= 3 ? "" : "i";
  return new RegExp(`(^|[^\\p{L}])${escape(place)}($|[^\\p{L}])`, `u${flags}`).test(text);
}

function region(location: string): Region {
  if (location.trim() === "") return "unknown";
  if (GERMAN_PLACES.some((p) => mentions(location, p))) return "germany";
  if (EUROPE_WIDE.some((p) => mentions(location, p))) return "europe";
  // "City, ST" is the US state format.
  if (FOREIGN_PLACES.some((p) => mentions(location, p)) || /,\s*[A-Z]{2}\s*$/.test(location)) return "foreign";
  return "unknown";
}

export function workMode(p: NormalisedPosting): WorkMode {
  const where = `${p.location} ${p.title}`;
  if (/\b(remote|home ?office|work from home)\b/i.test(where)) return "remote";
  if (/\bhybrid\b/i.test(where)) return "hybrid";
  return "onsite";
}

function locationReason(p: NormalisedPosting): string | null {
  if (region(p.location) !== "foreign") return null;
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

// --- hours ----------------------------------------------------------------------

/** Read from the title only: descriptions mention student programmes in boilerplate. */
export function roleType(p: NormalisedPosting): RoleType {
  if (/werkstudent|working student|studentische|student assistant|student job/i.test(p.title)) return "working-student";
  if (/\bintern(ship)?\b|praktik/i.test(p.title)) return "internship";
  if (/part[- ]time|teilzeit/i.test(p.title)) return "part-time";
  return "full-time";
}

const HOURS_UNIT = String.raw`(?:hours|hrs|h|std\.?|stunden|wochenstunden)`;

/** The smallest weekly hours the posting asks for, or null when it states none. */
export function minimumWeeklyHours(text: string): number | null {
  const found: number[] = [];
  const patterns = [
    new RegExp(String.raw`(\d{1,2})\s*(?:-|–|to|bis)\s*\d{1,2}\s*${HOURS_UNIT}(?![\p{L}])`, "giu"),
    new RegExp(String.raw`(?:at least|mindestens|minimum(?: of)?|min\.)\s*(\d{1,2})\s*${HOURS_UNIT}(?![\p{L}])`, "giu"),
    new RegExp(String.raw`(\d{1,2})\s*${HOURS_UNIT}\s*(?:per|pro|a|/|in the|in der)\s*(?:week|woche)`, "giu"),
  ];
  for (const re of patterns) for (const m of text.matchAll(re)) found.push(Number(m[1]));
  const plausible = found.filter((h) => h > 0 && h <= 60);
  return plausible.length ? Math.min(...plausible) : null;
}

function hoursReason(p: NormalisedPosting, l: Logistics): string | null {
  const type = roleType(p);
  if (type !== "working-student" && type !== "part-time") return null;
  const hours = minimumWeeklyHours(`${p.title}\n${p.description}`);
  if (hours === null || hours <= l.semesterWeeklyHours) return null;
  return `hours: asks for at least ${hours} hours a week, above the ${l.semesterWeeklyHours} allowed during the semester`;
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
  const end = new Date(utc(start.getUTCFullYear(), start.getUTCMonth() + months, start.getUTCDate()).getTime() - 86_400_000);
  if (end <= l.studentUntil) return null;
  return `study end: ${months}-month role from ${day(start)} runs to ${day(end)}, past enrolment end ${day(l.studentUntil)}`;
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
