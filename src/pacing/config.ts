// Reads pipeline.yml: the run window, the per-site daily caps and pacing (spec user
// stories 2, 47, 48 and 49; "Configuration files"). A missing file or key takes the
// spec's value; an invalid file stops the tool with an error naming the problem.

import { existsSync, readFileSync } from "node:fs";

import { parse } from "yaml";
import { z } from "zod";
import { errorMessage } from "../util/error.ts";

/** The job boards the logged-in browser works on, each under its own daily caps. */
export const SITES = ["linkedin", "xing", "stepstone", "indeed"] as const;
export type Site = (typeof SITES)[number];

/**
 * What an agent does on a site: open a search results page (search), open a job page (view),
 * or submit an application there (apply). Search pages have a budget of their own so they
 * cannot use up the job-page views (LinkedIn's 40).
 */
export const SITE_ACTIONS = ["view", "search", "apply"] as const;
export type SiteAction = (typeof SITE_ACTIONS)[number];

/**
 * What a site showed that stops it for the rest of the night. login: a login wall, the
 * logged-in session is gone (logging in is never automated).
 */
export const WARNING_KINDS = ["warning", "checkpoint", "verification", "login"] as const;
export type WarningKind = (typeof WARNING_KINDS)[number];

/** Daily caps per action; null means no cap. */
export interface SiteCaps {
  view: number | null;
  search: number | null;
  apply: number | null;
}

export interface PipelineConfig {
  /** The time zone the window and nights are reckoned in. */
  timezone: string;
  runWindow: {
    /** false lets every tool work at any hour (acceptance runs, tests). */
    enabled: boolean;
    /** Minutes after local midnight. */
    start: number;
    end: number;
  };
  caps: Record<Site, SiteCaps>;
  /** The gap after an action on a site before the next one is drawn between these. */
  minGapSeconds: number;
  maxGapSeconds: number;
  /**
   * The Mailflare addresses ATS accounts are created with (spec "Accounts and email"):
   * address for every site ("" until the user sets one: no accounts are made), reserve
   * (null until the user creates it) for a site that blocks the first. CVs, letters and
   * application forms keep the profile's own address.
   */
  accounts: { address: string; reserve: string | null };
  /** Discovery rounds a run may have (#87): after applying drains a round, start_round reads again. */
  maxRounds: number;
}

/** The spec's values: 22:00 to 07:00 in Germany, LinkedIn 40 job-page views, 16 search pages and 5 Easy Apply applications (#71), XING 5, StepStone and Indeed 10 each. */
export const DEFAULT_PIPELINE_CONFIG: PipelineConfig = {
  timezone: "Europe/Berlin",
  runWindow: { enabled: true, start: 22 * 60, end: 7 * 60 },
  caps: {
    linkedin: { view: 40, search: 16, apply: 5 },
    xing: { view: null, search: null, apply: 5 },
    stepstone: { view: null, search: null, apply: 10 },
    indeed: { view: null, search: null, apply: 10 },
  },
  minGapSeconds: 20,
  maxGapSeconds: 60,
  accounts: { address: "", reserve: null },
  maxRounds: 4,
};

export class PipelineConfigError extends Error {}

const clock = z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/, 'must be "HH:MM"');
const cap = z.number().int().min(0).nullable();

const schema = z.object({
  timezone: z
    .string()
    .refine((tz) => {
      try {
        new Intl.DateTimeFormat("en", { timeZone: tz });
        return true;
      } catch {
        return false;
      }
    }, "is not a known time zone")
    .optional(),
  run_window: z
    .object({ enabled: z.boolean().optional(), start: clock.optional(), end: clock.optional() })
    .optional(),
  caps: z
    .object(Object.fromEntries(SITES.map((s) => [s, z.object({ views: cap.optional(), searches: cap.optional(), applications: cap.optional() }).optional()])))
    .optional(),
  pacing: z
    .object({ min_gap_seconds: z.number().min(0).optional(), max_gap_seconds: z.number().min(0).optional() })
    .optional(),
  accounts: z.object({ address: z.email().optional(), reserve: z.email().nullable().optional() }).optional(),
  max_rounds: z.number().int().min(1).optional(),
});

/** Reads the config at `path`; a file that does not exist gives the defaults. */
export function loadPipelineConfig(path: string): PipelineConfig {
  if (!existsSync(path)) return DEFAULT_PIPELINE_CONFIG;
  let doc: unknown;
  try {
    doc = parse(readFileSync(path, "utf8")) ?? {};
  } catch (error) {
    throw new PipelineConfigError(
      `Cannot read the pipeline config ${path}: ${errorMessage(error)}`,
    );
  }
  const parsed = schema.safeParse(doc);
  if (!parsed.success) {
    const issues = parsed.error.issues.map((i) => `${i.path.join(".") || "(root)"}: ${i.message}`).join("; ");
    throw new PipelineConfigError(`The pipeline config ${path} is invalid: ${issues}`);
  }
  const raw = parsed.data;
  const d = DEFAULT_PIPELINE_CONFIG;
  const runWindow = {
    enabled: raw.run_window?.enabled ?? d.runWindow.enabled,
    start: raw.run_window?.start === undefined ? d.runWindow.start : minutes(raw.run_window.start),
    end: raw.run_window?.end === undefined ? d.runWindow.end : minutes(raw.run_window.end),
  };
  if (runWindow.start === runWindow.end) {
    throw new PipelineConfigError(`The pipeline config ${path} is invalid: run_window: start and end must differ`);
  }
  const caps = Object.fromEntries(
    SITES.map((site) => {
      const given = raw.caps?.[site];
      return [
        site,
        {
          view: given?.views === undefined ? d.caps[site].view : given.views,
          search: given?.searches === undefined ? d.caps[site].search : given.searches,
          apply: given?.applications === undefined ? d.caps[site].apply : given.applications,
        },
      ];
    }),
  ) as Record<Site, SiteCaps>;
  const minGapSeconds = raw.pacing?.min_gap_seconds ?? d.minGapSeconds;
  const maxGapSeconds = raw.pacing?.max_gap_seconds ?? d.maxGapSeconds;
  if (maxGapSeconds < minGapSeconds) {
    throw new PipelineConfigError(
      `The pipeline config ${path} is invalid: pacing: max_gap_seconds (${maxGapSeconds}) is less than min_gap_seconds (${minGapSeconds})`,
    );
  }
  const accounts = {
    address: raw.accounts?.address ?? d.accounts.address,
    reserve: raw.accounts?.reserve === undefined ? d.accounts.reserve : raw.accounts.reserve,
  };
  if (accounts.reserve !== null && accounts.reserve.toLowerCase() === accounts.address.toLowerCase()) {
    throw new PipelineConfigError(`The pipeline config ${path} is invalid: accounts: reserve must differ from address`);
  }
  return {
    timezone: raw.timezone ?? d.timezone,
    runWindow,
    caps,
    minGapSeconds,
    maxGapSeconds,
    accounts,
    maxRounds: raw.max_rounds ?? d.maxRounds,
  };
}

function minutes(hhmm: string): number {
  const [h, m] = hhmm.split(":").map(Number);
  return (h ?? 0) * 60 + (m ?? 0);
}

export function formatMinutes(total: number): string {
  return `${String(Math.floor(total / 60)).padStart(2, "0")}:${String(total % 60).padStart(2, "0")}`;
}
