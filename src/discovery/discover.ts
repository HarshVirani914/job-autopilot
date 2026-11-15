// The discovery and selection phases: fetch boards, store and filter postings as
// jobs of the open run, then keep the top N.

import type { RunStore } from "../pipeline/store.ts";
import { hardFilterReason } from "./filters.ts";
import { fetchGreenhouseBoard, GREENHOUSE_API } from "./greenhouse.ts";
import { loadLogistics } from "./logistics.ts";
import type { Source } from "./posting.ts";

export const DEFAULT_SELECTION_SIZE = 15;

export interface DiscoveryConfig {
  /** Harsh's profile (Resumes/profile/personal_profile.yml), read for its logistics. */
  profilePath: string;
  greenhouseApi: string;
  now: () => Date;
}

export const defaultDiscoveryConfig: DiscoveryConfig = {
  profilePath: "../Resumes/profile/personal_profile.yml",
  greenhouseApi: GREENHOUSE_API,
  now: () => new Date(),
};

export interface SourceRef {
  system: Source;
  board: string;
}

export interface BoardReport {
  system: Source;
  board: string;
  /** Postings normalised from the board. */
  found: number;
  /** Jobs added to the run (postings the run did not have yet). */
  added: number;
  filtered: number;
  rejected: { entry: string; reason: string }[];
  error: string | null;
}

export async function runDiscovery(store: RunStore, sources: SourceRef[], config: DiscoveryConfig): Promise<BoardReport[]> {
  store.runningRunIn("discovery");
  const logistics = loadLogistics(config.profilePath);

  const reports: BoardReport[] = [];
  for (const source of sources) {
    const board = await fetchGreenhouseBoard(source.board, config.greenhouseApi);
    // Checked again after the fetch: a stop that arrived meanwhile wins.
    store.runningRunIn("discovery");
    const report: BoardReport = {
      ...source,
      found: board.postings.length,
      added: 0,
      filtered: 0,
      rejected: board.rejected,
      error: board.error,
    };
    store.transaction(() => {
      for (const posting of board.postings) {
        store.upsertPosting(posting);
        if (store.hasJob(posting.id)) continue;
        store.addJob(posting.id);
        report.added++;
        const reason = hardFilterReason(posting, logistics, config.now());
        if (reason) {
          store.moveJob(posting.id, "filtered", reason);
          report.filtered++;
        }
      }
    });
    reports.push(report);
  }
  return reports;
}

export interface SelectionReport {
  limit: number;
  selected: string[];
  skipped: string[];
}

/**
 * Keeps the top `limit` discovered jobs of the run and skips the rest. Until weighted
 * scoring lands (#6) the ranking is freshness: newest posted date first, then id.
 * Jobs already selected count toward the limit, so a repeated call changes nothing.
 */
export function selectJobs(store: RunStore, limit: number): SelectionReport {
  const run = store.runningRunIn("selection");
  return store.transaction(() => {
    const jobs = store.jobs(run.id);
    const already = jobs.filter((j) => j.state === "selected").length;
    const ranked = jobs
      .filter((j) => j.state === "discovered")
      .sort((a, b) => (b.postedAt ?? "").localeCompare(a.postedAt ?? "") || a.id.localeCompare(b.id));
    const room = Math.max(0, limit - already);
    const report: SelectionReport = { limit, selected: [], skipped: [] };
    for (const [i, job] of ranked.entries()) {
      if (i < room) {
        store.moveJob(job.id, "selected");
        report.selected.push(job.id);
      } else {
        store.moveJob(job.id, "skipped", `selection: ranked ${already + i + 1}, below the top ${limit}`);
        report.skipped.push(job.id);
      }
    }
    return report;
  });
}
