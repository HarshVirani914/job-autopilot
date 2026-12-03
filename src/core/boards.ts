// The job boards' caps and stops as the core's tasks meet them: which boards hold back a
// route or an application just now, counting one action, and stopping a board that blocked an
// agent. Owns asking the counters; the caps and the pacing are theirs.

import { loadPipelineConfig, SITES, type PipelineConfig, type Site, type WarningKind } from "../pacing/config.ts";
import { PacingError, SiteLimits } from "../pacing/limits.ts";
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
