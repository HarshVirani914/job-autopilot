// The job boards' caps and stops as the core's tasks meet them: which boards hold back a
// route or an application just now, which jobs wait for that and why, counting one action, and
// stopping a board that blocked an agent. Owns asking the counters; the caps and the pacing are
// theirs.

import type { DatabaseSync } from "node:sqlite";
import { z } from "zod";

import { loadPipelineConfig, SITES, type PipelineConfig, type Site, type WarningKind } from "../pacing/config.ts";
import { PacingError, PERIOD_MS, SiteLimits, type SiteView } from "../pacing/limits.ts";
import { Settings } from "../settings/store.ts";
import type { Places } from "./command.ts";
import { Refusal } from "./refusal.ts";

export interface Boards {
  pacing: PipelineConfig;
  stateDb: string;
}

/** Reads the caps and where they are counted. */
export function boardsOf(places: Places): Boards {
  const settings = Settings.open(places.dataDir);
  try {
    return { pacing: loadPipelineConfig(settings), stateDb: places.stateDb };
  } finally {
    settings.close();
  }
}

function withLimits<T>(boards: Boards, at: string, work: (limits: SiteLimits) => T): T {
  const limits = new SiteLimits(boards.stateDb, () => new Date(at));
  try {
    return work(limits);
  } catch (error) {
    if (error instanceof PacingError) throw new Refusal(error.message);
    throw error;
  } finally {
    limits.close();
  }
}

/** Counts a page view or an application on a board; refused when it is stopped, capped or too soon. */
export const useBoard = (boards: Boards, at: string, site: Site, action: "view" | "apply"): void =>
  void withLimits(boards, at, (limits) => limits.use(boards.pacing, site, action));

/** Leaves a board alone for 24 hours. */
export const stopBoard = (boards: Boards, at: string, site: Site, kind: WarningKind, detail: string): void =>
  void withLimits(boards, at, (limits) => limits.report(boards.pacing, site, kind, detail));

/** The boards that are stopped, and those that take no more applications just now. */
export function boardsHeld(boards: Boards, at: string): { stopped: Site[]; full: Site[] } {
  return withLimits(boards, at, (limits) => {
    const views = SITES.map((site) => limits.view(boards.pacing, site));
    return {
      stopped: views.filter((v) => v.stopped).map((v) => v.site),
      full: views.filter((v) => v.stopped || (v.applications.remaining !== null && v.applications.remaining <= 0)).map((v) => v.site),
    };
  });
}

export const waitingJobShape = z.strictObject({ jobId: z.string(), why: z.string() });

const stoppedWhy = ({ site, stopped }: SiteView): string => `${site} is stopped until ${new Date(Date.parse(stopped!.at) + PERIOD_MS).toISOString()} (${stopped!.kind}: ${stopped!.detail})`;

const fullWhy = ({ site, applications }: SiteView): string =>
  applications.freeAt ? `${site} takes no more applications until ${applications.freeAt} (${applications.used} of ${applications.cap} in 24 hours)` : `${site} takes no applications: its cap is ${applications.cap}`;

/** The newest run's jobs whose next task a board's stop or cap holds back, with why and until when. */
export function jobsHeldByBoards(db: DatabaseSync, boards: Boards, at: string): z.infer<typeof waitingJobShape>[] {
  const queued = db
    .prepare(
      `SELECT t.job, t.kind, CASE t.kind WHEN 'apply' THEN u.site ELSE json_extract(p.posting, '$.source') END AS site
       FROM core_tasks t
       JOIN core_postings p ON p.run = t.run AND p.job = t.job AND p.outcome = 'selected'
       LEFT JOIN core_routes u ON u.job = t.job
       WHERE t.run = (SELECT MAX(number) FROM core_runs) AND t.state = 'queued' AND t.kind IN ('apply', 'route')
       ORDER BY t.job`,
    )
    .all() as { job: number; kind: string; site: string | null }[];
  if (queued.length === 0) return [];
  return withLimits(boards, at, (limits) => {
    const views = new Map<string, SiteView>(SITES.map((site) => [site, limits.view(boards.pacing, site)]));
    return queued.flatMap(({ job, kind, site }) => {
      const view = views.get(site ?? "");
      if (!view) return [];
      const full = kind === "apply" && view.applications.remaining !== null && view.applications.remaining <= 0;
      return view.stopped || full ? [{ jobId: `job-${job}`, why: view.stopped ? stoppedWhy(view) : fullWhy(view) }] : [];
    });
  });
}
