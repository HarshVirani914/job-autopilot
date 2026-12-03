// Reads search.yml: what discovery searches for and how it scores. An unreadable or
// invalid file stops the tool with an error naming the problem, the same way unanswered profile logistics do.

import { z } from "zod";

import { searchBoard } from "./bundesagentur.ts";
import { DEFAULT_LIMITS, type HostLimits } from "./limiter.ts";
import { SOURCES } from "./posting.ts";
import { readDocument, type ConfigSource } from "../settings/source.ts";
import { errorMessage } from "../util/error.ts";

export const GERMAN_LEVELS = ["A1", "A2", "B1", "B2", "C1", "C2", "native"] as const;
export type GermanLevel = (typeof GERMAN_LEVELS)[number];

const unit = z.number().min(0).max(1);
const terms = z.array(z.string().min(1));

/** The kinds of source a batch is divided between. */
export const SHARE_KINDS = ["portals", "agency", "company_boards"] as const;
export type ShareKind = (typeof SHARE_KINDS)[number];

const percent = z.number().int().min(0).max(100);
const most = z.number().int().min(1).optional();

const schema = z.object({
  shares: z.object({ portals: percent.default(70), agency: percent.default(20), company_boards: percent.default(10) }).prefault({}),
  budgets: z.object({ portals: most, agency: most, company_boards: most }).optional(),
  titles: z.object({ en: terms, de: terms }),
  exclusions: terms,
  locations: z.object({ inside: terms.min(1), remote_open_to: terms }),
  freshness_days: z.number().int().min(1),
  german: z.object({ max_level: z.enum(GERMAN_LEVELS) }),
  sources: z.array(z.object({ system: z.enum(SOURCES), board: z.string().min(1), company: z.string().min(1).optional() })),
  bundesagentur: z
    .object({
      // "@" and "+" separate the parts of a search written as its board.
      keywords: z.array(z.string().min(1).regex(/^[^@+]+$/, "must not contain @ or +")),
      places: z.array(z.string().min(1).regex(/^[^@+]+$/, "must not contain @ or +")).default([]),
      radius_km: z.number().int().min(0).max(200).optional(),
      germany_wide: z.boolean().default(false),
      max_pages: z.number().int().min(1).default(2),
    })
    .optional(),
  dealbreakers: z
    .object({
      work_permit: z.boolean().default(true),
      location: z.boolean().default(true),
      german: z.boolean().default(true),
      enrolment: z.boolean().default(true),
      max_hours: z.number().int().min(1).optional(),
    })
    .prefault({}),
  match: z
    .object({ apply_from: percent.default(80), ask_from: percent.default(60), gap_tolerance: z.number().int().min(0).default(2) })
    .prefault({})
    .refine((m) => m.ask_from <= m.apply_from, { message: "must not be above apply_from", path: ["ask_from"] }),
  scoring: z.object({
    weights: z
      .object({ must_haves: unit, role_type: unit, freshness: unit, angle: unit })
      .refine((w) => Math.abs(w.must_haves + w.role_type + w.freshness + w.angle - 1) < 1e-6, "must sum to 1"),
    role_type: z.object({ student: unit, full_time_after_study: unit, other: unit }),
    must_haves: z.object({ also_covered: terms, known_terms: terms }),
    angles: z.object({ full_at: z.number().positive(), keywords: z.record(z.string(), terms) }),
  }),
  dedupe: z.object({ title_similarity: unit }),
  registry: z
    .object({
      prune_after: z.number().int().min(1).default(3),
      validate_limit: z.number().int().min(1).default(50),
    })
    .optional(),
  batch_size: z.number().int().min(1),
  early_select_score: unit.optional(),
  route_board_jobs: z.boolean().default(false),
  discovery_budget_minutes: z.number().positive().default(75),
  rate_limit: z
    .object({
      concurrency: z.number().int().min(1),
      requests_per_second: z.number().positive(),
      max_attempts: z.number().int().min(1),
      base_delay_ms: z.number().int().min(0),
      max_delay_ms: z.number().int().min(0),
      timeout_ms: z.number().int().min(1),
      parallel_boards: z.number().int().min(1),
      details_max_age_days: z.number().min(0),
    })
    .partial()
    .optional(),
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
  /**
   * The Bundesagentur searches, written as boards: each keyword in each place within
   * the radius, and each keyword across Germany when germany_wide is set.
   */
  bundesagenturSearches: string[];
  /** Result pages read per Bundesagentur search at most. */
  bundesagenturMaxPages: number;
  /** Which of the user's conditions reject a job; maxHours null leaves weekly hours open. */
  dealbreakers: { workPermit: boolean; location: boolean; german: boolean; enrolment: boolean; maxHours: number | null };
  /** The match percentages from which a job is applied to or asked about, and the must-haves it may miss. */
  match: { applyFrom: number; askFrom: number; gapTolerance: number };
  weights: Raw["scoring"]["weights"];
  roleTypeScores: Raw["scoring"]["role_type"];
  alsoCovered: string[];
  knownTerms: string[];
  angleFullAt: number;
  angleKeywords: Record<string, string[]>;
  titleSimilarity: number;
  batchSize: number;
  /** The share of the batch each kind of source fills first. */
  shares: Record<ShareKind, number>;
  /** The most fresh postings a run takes from each kind; null is no limit. */
  budgets: Record<ShareKind, number | null>;
  /**
   * Running selection: a job scoring at least this is selected as soon as it is scored,
   * while discovery is still reading, until batch_size jobs are selected. null (the
   * default) selects only at the end of discovery.
   */
  earlySelectScore: number | null;
  /**
   * Selection follows each top job found on a job board to its application form before it
   * is selected, so only jobs that can be applied to are tailored. Off by default.
   */
  routeBoardJobs: boolean;
  /** Wall-clock minutes a discovery read may take; sources not read by then carry over to the next run. */
  discoveryBudgetMinutes: number;
  /** Per-host limits for every adapter's requests (rate_limit, each field defaulted). */
  limits: HostLimits;
  /** Boards on different hosts read at once; boards sharing a host are read in turn. */
  parallelBoards: number;
  /** How long a SmartRecruiters or Workday detail is reused before it is read again. */
  detailMaxAgeDays: number;
  /** Separate days a registry board must be not found in a row before it is pruned. */
  pruneAfter: number;
  /** Registry boards validate_registry reads per call when it is given no limit. */
  validateLimit: number;
}

export class SearchConfigError extends Error {}

/** Reads the search settings (or a search.yml at a path); throws SearchConfigError naming the problem when unreadable or invalid. */
export function loadSearch(source: ConfigSource): SearchConfig {
  let read: { doc: unknown; where: string };
  try {
    read = readDocument(source, "search", "search config");
  } catch (error) {
    throw new SearchConfigError(`Cannot read the search config ${String(source)}: ${errorMessage(error)}`);
  }
  return parseSearch(read.doc, read.where);
}

/** Validates a search document as loadSearch does; throws SearchConfigError naming `where` and every problem. */
export function parseSearch(doc: unknown, where: string): SearchConfig {
  const parsed = schema.safeParse(doc);
  if (!parsed.success) {
    const issues = parsed.error.issues.map((i) => `${i.path.join(".") || "(root)"}: ${i.message}`).join("; ");
    throw new SearchConfigError(`The ${where} is invalid: ${issues}`);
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
    bundesagenturSearches: bundesagenturSearches(s.bundesagentur),
    bundesagenturMaxPages: s.bundesagentur?.max_pages ?? 2,
    dealbreakers: { workPermit: s.dealbreakers.work_permit, location: s.dealbreakers.location, german: s.dealbreakers.german, enrolment: s.dealbreakers.enrolment, maxHours: s.dealbreakers.max_hours ?? null },
    match: { applyFrom: s.match.apply_from, askFrom: s.match.ask_from, gapTolerance: s.match.gap_tolerance },
    weights: s.scoring.weights,
    roleTypeScores: s.scoring.role_type,
    alsoCovered: s.scoring.must_haves.also_covered,
    knownTerms: s.scoring.must_haves.known_terms,
    angleFullAt: s.scoring.angles.full_at,
    angleKeywords: s.scoring.angles.keywords,
    titleSimilarity: s.dedupe.title_similarity,
    batchSize: s.batch_size,
    shares: s.shares,
    budgets: { portals: s.budgets?.portals ?? null, agency: s.budgets?.agency ?? null, company_boards: s.budgets?.company_boards ?? null },
    earlySelectScore: s.early_select_score ?? null,
    routeBoardJobs: s.route_board_jobs,
    discoveryBudgetMinutes: s.discovery_budget_minutes,
    limits: {
      concurrency: s.rate_limit?.concurrency ?? DEFAULT_LIMITS.concurrency,
      requestsPerSecond: s.rate_limit?.requests_per_second ?? DEFAULT_LIMITS.requestsPerSecond,
      maxAttempts: s.rate_limit?.max_attempts ?? DEFAULT_LIMITS.maxAttempts,
      baseDelayMs: s.rate_limit?.base_delay_ms ?? DEFAULT_LIMITS.baseDelayMs,
      maxDelayMs: s.rate_limit?.max_delay_ms ?? DEFAULT_LIMITS.maxDelayMs,
      timeoutMs: s.rate_limit?.timeout_ms ?? DEFAULT_LIMITS.timeoutMs,
    },
    parallelBoards: s.rate_limit?.parallel_boards ?? 4,
    detailMaxAgeDays: s.rate_limit?.details_max_age_days ?? 7,
    pruneAfter: s.registry?.prune_after ?? 3,
    validateLimit: s.registry?.validate_limit ?? 50,
  };
}

function bundesagenturSearches(config: Raw["bundesagentur"]): string[] {
  if (config === undefined) return [];
  const searches = config.keywords.flatMap((keywords) => [
    ...config.places.map((place) => searchBoard(keywords.trim(), place.trim(), config.radius_km ?? null)),
    ...(config.germany_wide ? [keywords.trim()] : []),
  ]);
  return [...new Set(searches)];
}
