// Reads search.yml: what discovery searches for and how it scores (spec user stories
// 8, 9 and 16). An unreadable or invalid file stops the tool with an error naming
// the problem, the same way unanswered profile logistics do.

import { readFileSync } from "node:fs";

import { parse } from "yaml";
import { z } from "zod";

import { SOURCES } from "./posting.ts";

export const GERMAN_LEVELS = ["A1", "A2", "B1", "B2", "C1", "C2", "native"] as const;
export type GermanLevel = (typeof GERMAN_LEVELS)[number];

const unit = z.number().min(0).max(1);
const terms = z.array(z.string().min(1));

const schema = z.object({
  titles: z.object({ en: terms, de: terms }),
  exclusions: terms,
  locations: z.object({ inside: terms.min(1), remote_open_to: terms }),
  freshness_days: z.number().int().min(1),
  german: z.object({ max_level: z.enum(GERMAN_LEVELS) }),
  sources: z.array(z.object({ system: z.enum(SOURCES), board: z.string().min(1) })),
  scoring: z.object({
    weights: z
      .object({ must_haves: unit, role_type: unit, freshness: unit, angle: unit })
      .refine((w) => Math.abs(w.must_haves + w.role_type + w.freshness + w.angle - 1) < 1e-6, "must sum to 1"),
    role_type: z.object({ student: unit, full_time_after_study: unit, other: unit }),
    must_haves: z.object({ also_covered: terms, known_terms: terms }),
    angles: z.object({ full_at: z.number().positive(), keywords: z.record(z.string(), terms) }),
  }),
  dedupe: z.object({ title_similarity: unit }),
  batch_size: z.number().int().min(1),
});

type Raw = z.infer<typeof schema>;

export interface SearchConfig {
  titles: string[];
  exclusions: string[];
  insidePlaces: string[];
  remoteOpenTo: string[];
  freshnessDays: number;
  germanMaxLevel: GermanLevel;
  sources: Raw["sources"];
  weights: Raw["scoring"]["weights"];
  roleTypeScores: Raw["scoring"]["role_type"];
  alsoCovered: string[];
  knownTerms: string[];
  angleFullAt: number;
  angleKeywords: Record<string, string[]>;
  titleSimilarity: number;
  batchSize: number;
}

export class SearchConfigError extends Error {}

export function loadSearch(path: string): SearchConfig {
  let doc: unknown;
  try {
    doc = parse(readFileSync(path, "utf8"));
  } catch (error) {
    throw new SearchConfigError(
      `Cannot read the search config ${path}: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
  const parsed = schema.safeParse(doc);
  if (!parsed.success) {
    const issues = parsed.error.issues.map((i) => `${i.path.join(".") || "(root)"}: ${i.message}`).join("; ");
    throw new SearchConfigError(`The search config ${path} is invalid: ${issues}`);
  }
  const s = parsed.data;
  return {
    titles: [...s.titles.en, ...s.titles.de],
    exclusions: s.exclusions,
    insidePlaces: s.locations.inside,
    remoteOpenTo: s.locations.remote_open_to,
    freshnessDays: s.freshness_days,
    germanMaxLevel: s.german.max_level,
    sources: s.sources,
    weights: s.scoring.weights,
    roleTypeScores: s.scoring.role_type,
    alsoCovered: s.scoring.must_haves.also_covered,
    knownTerms: s.scoring.must_haves.known_terms,
    angleFullAt: s.scoring.angles.full_at,
    angleKeywords: s.scoring.angles.keywords,
    titleSimilarity: s.dedupe.title_similarity,
    batchSize: s.batch_size,
  };
}
