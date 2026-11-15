// Normalisation for dedupe (spec user stories 13, 17a and 17b): company names, job
// titles and cities, so the same job is recognised across sources and against the
// tracker.

/** Lowercase, umlauts folded (ä -> ae), other accents dropped, non-alphanumerics as spaces. */
function fold(text: string): string {
  return text
    .toLowerCase()
    .replace(/ä/g, "ae")
    .replace(/ö/g, "oe")
    .replace(/ü/g, "ue")
    .replace(/ß/g, "ss")
    .normalize("NFKD")
    .replace(/\p{M}/gu, "")
    .replace(/[^a-z0-9+#]+/g, " ")
    .trim();
}

const LEGAL_FORMS = new Set([
  "gmbh", "mbh", "ag", "se", "kg", "kgaa", "co", "ug", "ev", "inc", "ltd", "llc", "plc", "corp", "corporation",
  "bv", "nv", "sa", "sarl", "ab", "oy", "group", "gruppe", "holding", "the", "und", "and",
]);

/** "BMW Group" and "BMW AG" are both "bmw"; "OKAPI:Orbits GmbH" is "okapi orbits". */
export function normaliseCompany(company: string): string {
  return fold(company)
    .split(" ")
    .filter((t) => t !== "" && !LEGAL_FORMS.has(t))
    .join(" ");
}

// Gender markers: (m/w/d), (w/m/x), (f/m/d), m/w/d, (all genders), (alle Geschlechter), :in, *in, /in.
const GENDER = /\(\s*(?:[mwfdx]\s*[/|,]\s*){1,3}[mwfdx]\s*\)|\b(?:[mwfdx]\s*\/\s*){2,3}[mwfdx]\b|\((?:all genders|alle geschlechter|gn)\)|[:*/_]in(?:nen)?\b/giu;

const TITLE_SYNONYMS: Record<string, string> = {
  werkstudent: "student", werkstudentin: "student", werkstudenten: "student", studentische: "student",
  studentin: "student", praktikant: "intern", praktikantin: "intern", praktikum: "intern",
  pflichtpraktikum: "intern", internship: "intern", interns: "intern", ki: "ai", kuenstliche: "ai",
  artificial: "ai", engineering: "engineer", engineers: "engineer", entwickler: "developer",
  entwicklerin: "developer", developers: "developer", automatisierung: "automation",
};
const TITLE_NOISE = new Set([
  "working", "hilfskraft", "intelligenz", "intelligence", "and", "und", "the", "of", "for", "in", "im", "at",
  "fuer", "mit", "with", "a", "an", "der", "die", "das", "team", "remote", "hybrid", "onsite", "on", "site",
  "fulltime", "full", "time", "parttime", "part", "teilzeit", "vollzeit", "m", "w", "d", "x", "f", "mwd",
  "wmd", "mfd", "fmd", "wmx", "all", "genders", "ab", "sofort", "asap", "immediately", "now", "new", "neu",
]);

/** The words of a title that say what the job is, normalised. */
export function titleWords(title: string): Set<string> {
  const words = fold(title.replace(GENDER, " "))
    .split(" ")
    .filter((t) => t !== "")
    .map((t) => TITLE_SYNONYMS[t] ?? t)
    .filter((t) => !TITLE_NOISE.has(t));
  return new Set(words);
}

// What follows a dash, bar, comma or colon, or sits in brackets, qualifies the role:
// "Werkstudent ML – Perception Team", "Software Engineer, Payments", "AI Intern (Robotics)".
const QUALIFIER = /\s[-–—|]\s|,|:\s|\(/u;

/** Words of the title's qualifier parts (team, department, focus). */
function qualifierWords(title: string): Set<string> {
  const parts = title.replace(GENDER, " ").split(QUALIFIER);
  return titleWords(parts.slice(1).join(" "));
}

/**
 * Whether two titles at the same company name the same role: at least `threshold`
 * of their words in common (Jaccard), and no differing word in a qualifier part, so
 * "Werkstudent ML – Perception Team" is not the same role as "Werkstudent ML".
 */
export function sameRole(a: string, b: string, threshold: number): boolean {
  const x = titleWords(a);
  const y = titleWords(b);
  const qualifiers = new Set([...qualifierWords(a), ...qualifierWords(b)]);
  let common = 0;
  for (const w of x) if (y.has(w)) common++;
  for (const w of [...x, ...y]) if (!(x.has(w) && y.has(w)) && qualifiers.has(w)) return false;
  const union = x.size + y.size - common;
  return union === 0 || common / union >= threshold;
}

const CITY_ALIASES: Record<string, string> = {
  muenchen: "munich", nuernberg: "nuremberg", koeln: "cologne", hannover: "hanover",
  "frankfurt am main": "frankfurt", "frankfurt main": "frankfurt", duesseldorf: "dusseldorf",
  wien: "vienna", zuerich: "zurich",
};
const WORK_MODES = /\b(?:remote|hybrid|on[- ]?site|home ?office|vor ort)\b/giu;

/** The first city a location names, normalised: "München, Bayern, Germany" is "munich". */
export function normaliseCity(location: string): string {
  for (const part of location.split(/[,;|/()]| - | – | or | oder |\n/)) {
    const city = fold(part.replace(WORK_MODES, " "));
    if (city !== "") return CITY_ALIASES[city] ?? city;
  }
  return "";
}

/** Cross-source duplicates share this key: normalised company, title and city. */
export function mergeKey(p: { company: string; title: string; location: string }): string {
  return [normaliseCompany(p.company), [...titleWords(p.title)].sort().join(" "), normaliseCity(p.location)].join("|");
}
