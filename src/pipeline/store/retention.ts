// What the retention sweep may delete: finished jobs, stale flag screenshots, failed drafts and
// postings nobody selected. These are read-and-forget queries; the files themselves are removed by the caller.
// RunStore delegates its retention methods here.

import type { StoreCore } from "./core.ts";

/** Queries behind the retention sweep; the caller deletes the files. */
export class RetentionStore {
  readonly core: StoreCore;

  constructor(core: StoreCore) {
    this.core = core;
  }

  /** Jobs whose application is over: the latest run holding the job has it submitted or skipped. */
  finishedJobIds(): Set<string> {
    const rows = this.core.db
      .prepare(
        `SELECT j.job_id FROM jobs j
         WHERE j.state IN ('submitted', 'skipped') AND j.rowid = (SELECT max(rowid) FROM jobs WHERE job_id = j.job_id)`,
      )
      .all() as unknown as { job_id: string }[];
    return new Set(rows.map((r) => r.job_id));
  }

  /** The flag screenshots the applications still point at. */
  flagScreenshots(): { runId: string; jobId: string; screenshot: string }[] {
    const rows = this.core.db
      .prepare(
        "SELECT run_id, job_id, flag FROM applications WHERE flag IS NOT NULL",
      )
      .all() as unknown as {
      run_id: string;
      job_id: string;
      flag: string;
    }[];
    const found: { runId: string; jobId: string; screenshot: string }[] = [];
    for (const r of rows) {
      const screenshot = (JSON.parse(r.flag) as Record<string, unknown>)[
        "screenshot"
      ];
      if (typeof screenshot === "string")
        found.push({ runId: r.run_id, jobId: r.job_id, screenshot });
    }
    return found;
  }

  /** Forgets the screenshot path of a flag whose file was deleted. */
  clearFlagScreenshot(runId: string, jobId: string): void {
    const row = this.core.db
      .prepare("SELECT flag FROM applications WHERE run_id = ? AND job_id = ?")
      .get(runId, jobId) as { flag: string | null } | undefined;
    if (!row?.flag) return;
    const flag = {
      ...(JSON.parse(row.flag) as Record<string, unknown>),
      screenshot: null,
    };
    this.core.db
      .prepare(
        "UPDATE applications SET flag = ? WHERE run_id = ? AND job_id = ?",
      )
      .run(JSON.stringify(flag), runId, jobId);
  }

  /** Drafts of jobs that failed while drafting (no application was ever started) since before `cutoff`. */
  failedDrafts(
    cutoff: string,
  ): { runId: string; jobId: string; app: string }[] {
    const rows = this.core.db
      .prepare(
        `SELECT d.run_id, d.job_id, d.app FROM drafts d
         JOIN jobs j ON j.run_id = d.run_id AND j.job_id = d.job_id
         WHERE j.state = 'failed' AND j.updated_at < ?
           AND NOT EXISTS (SELECT 1 FROM applications a WHERE a.run_id = d.run_id AND a.job_id = d.job_id)
           AND NOT EXISTS (
             SELECT 1 FROM drafts o JOIN jobs oj ON oj.run_id = o.run_id AND oj.job_id = o.job_id
             WHERE o.app = d.app AND oj.state != 'failed')`,
      )
      .all(cutoff) as unknown as {
      run_id: string;
      job_id: string;
      app: string;
    }[];
    return rows.map((r) => ({ runId: r.run_id, jobId: r.job_id, app: r.app }));
  }

  /**
   * Deletes the scraped postings of jobs that were never selected (no draft, no
   * application; discovered, filtered or skipped by discovery or selection) and that no
   * run touched and no board listed since before `cutoff`. Postings merged into one job
   * go together. Returns the job ids.
   */
  deleteUnselectedPostings(cutoff: string): string[] {
    const postings = this.core.db
      .prepare("SELECT id, canonical_id, last_seen FROM postings")
      .all() as unknown as {
      id: string;
      canonical_id: string | null;
      last_seen: string;
    }[];
    const jobs = new Map(
      (
        this.core.db
          .prepare(
            `SELECT job_id, max(updated_at) AS updated,
               sum(CASE WHEN state IN ('discovered', 'filtered', 'skipped') THEN 0 ELSE 1 END) AS progressed
             FROM jobs GROUP BY job_id`,
          )
          .all() as unknown as {
          job_id: string;
          updated: string;
          progressed: number;
        }[]
      ).map((r) => [r.job_id, r]),
    );
    const worked = new Set(
      (
        this.core.db
          .prepare(
            "SELECT job_id FROM drafts UNION SELECT job_id FROM applications",
          )
          .all() as unknown as { job_id: string }[]
      ).map((r) => r.job_id),
    );
    const groups = new Map<string, { ids: string[]; lastSeen: string }>();
    for (const p of postings) {
      const key = p.canonical_id ?? p.id;
      const group = groups.get(key) ?? { ids: [], lastSeen: "" };
      group.ids.push(p.id);
      if (p.last_seen > group.lastSeen) group.lastSeen = p.last_seen;
      groups.set(key, group);
    }
    const gone: string[] = [];
    const drop = this.core.db.prepare("DELETE FROM postings WHERE id = ?");
    for (const [key, group] of groups) {
      const job = jobs.get(key);
      if (group.lastSeen >= cutoff || worked.has(key)) continue;
      if (job && (job.progressed > 0 || job.updated >= cutoff)) continue;
      for (const id of group.ids) drop.run(id);
      gone.push(key);
    }
    return gone;
  }
}