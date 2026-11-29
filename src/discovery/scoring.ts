// Weighted scoring of the postings that pass the hard filters:
// must-have coverage, role type, freshness and angle match, each from 0 to 1,
// weighted by search.yml. The breakdown is kept with the job so the user can tune the
// weights.

import { readFileSync } from "node:fs";

import { parse } from "yaml";

import { ageDays, roleType, statedStart, type RoleType } from "./filters.ts";
import { germanRequirement, type GermanRequirement } from "./german.ts";
import type { Logistics } from "./logistics.ts";
import type { Posting } from "./posting.ts";
import type { SearchConfig } from "./search.ts";
import { errorMessage } from "../util/error.ts";

export interface ScoreBreakdown {
  total: number;
  mustHaves: { score: number; weight: number; covered: string[]; missing: string[] };
  roleType: { score: number; weight: number; type: RoleType; tier: "student" | "full-time after study" | "other" };
  freshness: { score: number; weight: number; ageDays: number };
  angle: { score: number; weight: number; angle: string | null; keywords: string[] };
  german: GermanRequirement;
}

export class ProfileSkillsError extends Error {}

/** the user's skills: every entry of the profile's `skills` groups, with a short form ("AWS (S3, …)" -> "aws"). */
export function loadSkills(profilePath: string): string[] {
  let doc: unknown;
  try {
    doc = parse(readFileSync(profilePath, "utf8"));
  } catch (error) {
    throw new ProfileSkillsError(
      `Cannot read profile skills from ${profilePath}: ${errorMessage(error)}`,
    );
  }
  const groups = typeof doc === "object" && doc !== null ? (doc as Record<string, unknown>)["skills"] : undefined;
  if (typeof groups !== "object" || groups === null) throw new ProfileSkillsError("Profile field skills is not answered.");
  const skills = new Set<string>();
  for (const list of Object.values(groups)) {
    if (!Array.isArray(list)) continue;
    for (const entry of list) {
      if (typeof entry !== "string") continue;
      skills.add(entry.toLowerCase());
      const short = entry.replace(/\s*\(.*\)$/, "").replace(/\s+\d.*$/, "").trim().toLowerCase();
      if (short.length > 1) skills.add(short);
    }
  }
  return [...skills];
}

/** Scores a posting that passed the hard filters; the breakdown keeps each part with its weight. */
export function scorePosting(p: Posting, l: Logistics, s: SearchConfig, skills: string[], now: Date): ScoreBreakdown {
  const w = s.weights;
  const mustHaves = { ...mustHaveCoverage(p.description, s, skills), weight: w.must_haves };
  const role = { ...roleTypeScore(p, l, s), weight: w.role_type };
  const age = ageDays(p, now);
  const freshness = { score: round(Math.max(0, 1 - age / s.freshnessDays)), weight: w.freshness, ageDays: age };
  const angle = { ...angleMatch(p, s), weight: w.angle };
  const total = round(
    mustHaves.score * w.must_haves + role.score * w.role_type + freshness.score * w.freshness + angle.score * w.angle,
  );
  return { total, mustHaves, roleType: role, freshness, angle, german: germanRequirement(p.description) };
}

// --- must-have coverage -----------------------------------------------------------

const REQUIREMENT_HEADING =
  /requirements|qualifications|what you bring|what you(?:'ll)? need|what we(?:'re| are) looking for|your profile|who you are|about you|you have|must[- ]haves?|your skills|anforderungen|qualifikationen|dein profil|ihr profil|das bringst du mit|was du mitbringst|was sie mitbringen|deine skills|du bringst mit/i;
const OTHER_HEADING =
  /nice[- ]to[- ]haves?|bonus|plus points|what we offer|we offer|benefits|why join|about us|your tasks|what you(?:'ll)? do|responsibilities|wir bieten|das bieten wir|deine aufgaben|ihre aufgaben|über uns|was dich erwartet|von vorteil/i;
const WISH = /\b(?:ideally|idealerweise|preferably|vorzugsweise|wünschenswert|von vorteil|(?:is|are|ist|sind) (?:a|ein) plus|ein plus|nice to have|bonus|optional)\b/i;

/** The requirement lines of a description: its requirements section, or all of it when it has none. */
function requirementLines(description: string): string[] {
  const lines = description.split("\n").map((l) => l.trim()).filter((l) => l !== "");
  const isHeading = (line: string, pattern: RegExp): boolean => line.length <= 80 && pattern.test(line);
  const section: string[] = [];
  let inside = false;
  let found = false;
  for (const line of lines) {
    if (isHeading(line, REQUIREMENT_HEADING) && !isHeading(line, OTHER_HEADING)) {
      inside = true;
      found = true;
      continue;
    }
    if (inside && isHeading(line, OTHER_HEADING)) inside = false;
    if (inside) section.push(line);
  }
  return (found ? section : lines).filter((l) => !WISH.test(l));
}

function mustHaveCoverage(description: string, s: SearchConfig, skills: string[]): { score: number; covered: string[]; missing: string[] } {
  const have = new Set([...skills, ...s.alsoCovered.map((t) => t.toLowerCase())]);
  const vocabulary = new Set([...have, ...s.knownTerms.map((t) => t.toLowerCase())]);
  const text = requirementLines(description).join("\n");
  const named = [...vocabulary].filter((t) => hasTerm(text, t));
  // "PostgreSQL" also names "SQL" only as a separate word, so drop terms inside a longer named term.
  const terms = named.filter((t) => !named.some((o) => o !== t && o.includes(t) && hasTerm(o, t)));
  const covered = terms.filter((t) => have.has(t)).sort();
  const missing = terms.filter((t) => !have.has(t)).sort();
  const score = terms.length === 0 ? 0.5 : round(covered.length / terms.length);
  return { score, covered, missing };
}

// --- role type ------------------------------------------------------------------

function roleTypeScore(p: Posting, l: Logistics, s: SearchConfig): { score: number; type: RoleType; tier: ScoreBreakdown["roleType"]["tier"] } {
  const type = roleType(p);
  if (type === "working-student" || type === "internship") return { score: s.roleTypeScores.student, type, tier: "student" };
  const start = statedStart(p.description);
  if (start && start > l.studentUntil) {
    return { score: s.roleTypeScores.full_time_after_study, type, tier: "full-time after study" };
  }
  return { score: s.roleTypeScores.other, type, tier: "other" };
}

// --- angle match ------------------------------------------------------------------

function angleMatch(p: Posting, s: SearchConfig): { score: number; angle: string | null; keywords: string[] } {
  let best: { points: number; angle: string; keywords: string[] } | null = null;
  for (const [angle, keywords] of Object.entries(s.angleKeywords)) {
    let points = 0;
    const hits: string[] = [];
    for (const k of keywords) {
      if (hasTerm(p.title, k)) points += 3;
      else if (hasTerm(p.description, k)) points += 1;
      else continue;
      hits.push(k);
    }
    if (points > 0 && (!best || points > best.points)) best = { points, angle, keywords: hits };
  }
  if (!best) return { score: 0, angle: null, keywords: [] };
  return { score: round(Math.min(1, best.points / s.angleFullAt)), angle: best.angle, keywords: best.keywords };
}

// --- helpers --------------------------------------------------------------------------

/** Whole-term match, ignoring case: not preceded or followed by a letter or digit. */
function hasTerm(text: string, term: string): boolean {
  const escaped = term.toLowerCase().replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return new RegExp(`(^|[^\\p{L}\\p{N}])${escaped}(?=$|[^\\p{L}\\p{N}])`, "iu").test(text);
}

function round(n: number): number {
  return Math.round(n * 1000) / 1000;
}
