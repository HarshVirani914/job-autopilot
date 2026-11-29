// Proof that an application went out: the ones sent, the ones nothing confirms yet, the mail that confirms
// one, and the screenshot that is cleared once it is no longer needed. RunStore delegates here.

import { type SentApplication } from "./types.ts";
import { toSent } from "./rows.ts";
import type { StoreCore } from "./core.ts";

/** Submitted applications and the proof that they went out. */
export class ProofStore {
  readonly core: StoreCore;

  constructor(core: StoreCore) {
    this.core = core;
  }

  /** Every submitted application of every run, oldest submission first. */
  sentApplications(): SentApplication[] {
    const rows = this.core.db
      .prepare(
        `SELECT a.run_id, a.job_id, a.system, a.apply_url, a.submission, d.app, d.front_matter, p.company AS posting_company, p.title AS posting_title
         FROM applications a
         JOIN jobs j ON j.run_id = a.run_id AND j.job_id = a.job_id AND j.state = 'submitted'
         LEFT JOIN drafts d ON d.run_id = a.run_id AND d.job_id = a.job_id
         LEFT JOIN postings p ON p.id = a.job_id`,
      )
      .all() as unknown as {
      run_id: string;
      job_id: string;
      system: string;
      apply_url: string;
      submission: string | null;
      app: string | null;
      front_matter: string | null;
      posting_company: string | null;
      posting_title: string | null;
    }[];
    const sent: SentApplication[] = [];
    for (const r of rows) {
      const submission = r.submission
        ? (JSON.parse(r.submission) as Record<string, unknown>)
        : {};
      const at = submission["at"];
      if (typeof at !== "string") continue;
      const screenshot =
        typeof submission["screenshot"] === "string"
          ? submission["screenshot"]
          : null;
      const one = toSent(r, at, screenshot);
      if (one) sent.push(one);
    }
    return sent.sort((a, b) => a.submittedAt.localeCompare(b.submittedAt));
  }

  /**
   * Applications of live runs not recorded as submitted though they may have gone out: the
   * job still needs the user (flagged after its Submit, or one they sent themselves) or is still
   * applying in a run that ended. A confirmation mail for one of them is the proof.
   * The latest run's row per job; submittedAt is when any run first handed it
   * out (its first move to applying; a claim is renewed when the job comes back), since
   * the user may have sent it themselves from an earlier run's tab.
   */
  unprovenApplications(): SentApplication[] {
    const rows = this.core.db
      .prepare(
        `SELECT a.run_id, a.job_id, a.system, a.apply_url,
                MIN(
                  COALESCE((SELECT MIN(e.claimed_at) FROM applications e WHERE e.job_id = a.job_id), a.claimed_at),
                  COALESCE((SELECT MIN(m.at) FROM job_moves m WHERE m.job_id = a.job_id AND m.state = 'applying'), a.claimed_at)
                ) AS claimed_at, r.started_at, d.app, d.front_matter, p.company AS posting_company, p.title AS posting_title
         FROM applications a
         JOIN runs r ON r.id = a.run_id AND r.dry_run = 0
         JOIN jobs j ON j.run_id = a.run_id AND j.job_id = a.job_id AND j.state IN ('needs-you', 'applying')
         LEFT JOIN drafts d ON d.run_id = a.run_id AND d.job_id = a.job_id
         LEFT JOIN postings p ON p.id = a.job_id
         WHERE a.submission IS NULL
           AND NOT EXISTS (SELECT 1 FROM jobs s WHERE s.job_id = a.job_id AND s.state = 'submitted')
         ORDER BY r.started_at DESC`,
      )
      .all() as unknown as {
      run_id: string;
      job_id: string;
      system: string;
      apply_url: string;
      claimed_at: string;
      app: string | null;
      front_matter: string | null;
      posting_company: string | null;
      posting_title: string | null;
    }[];
    const out: SentApplication[] = [];
    const seen = new Set<string>();
    for (const r of rows) {
      if (seen.has(r.job_id)) continue;
      seen.add(r.job_id);
      const one = toSent(r, r.claimed_at, null);
      if (one) out.push(one);
    }
    return out.sort((a, b) => a.submittedAt.localeCompare(b.submittedAt));
  }

  /** Records a job of `runId` as submitted on the proof of a confirmation mail, wherever it stood. */
  confirmSubmittedByMail(
    runId: string,
    jobId: string,
    mail: { id: string; from: string; receivedAt: string; subject: string },
  ): void {
    this.core.transaction(() => {
      const ts = this.core.timestamp();
      const submission = {
        url: null,
        by: "mail",
        folder: null,
        screenshot: null,
        page: null,
        at: mail.receivedAt,
        mail,
        confirmedAt: ts,
      };
      this.core.db
        .prepare(
          "UPDATE applications SET submission = ?, held_since = NULL WHERE run_id = ? AND job_id = ?",
        )
        .run(JSON.stringify(submission), runId, jobId);
      this.core.db
        .prepare(
          "UPDATE jobs SET state = 'submitted', reason = ?, updated_at = ? WHERE run_id = ? AND job_id = ?",
        )
        .run("submitted: confirmed by the employer's mail", ts, runId, jobId);
      this.core.db
        .prepare(
          "INSERT INTO job_moves (run_id, job_id, state, at) VALUES (?, ?, 'submitted', ?)",
        )
        .run(runId, jobId, ts);
      this.core.db
        .prepare(
          "DELETE FROM handbacks WHERE job_id = ? AND released_run_id IS NULL",
        )
        .run(jobId);
    });
  }

  /** Forgets the screenshot path of a submission whose file was deleted. */
  clearScreenshot(runId: string, jobId: string): void {
    const row = this.core.db
      .prepare(
        "SELECT submission FROM applications WHERE run_id = ? AND job_id = ?",
      )
      .get(runId, jobId) as { submission: string | null } | undefined;
    if (!row?.submission) return;
    const submission = {
      ...(JSON.parse(row.submission) as Record<string, unknown>),
      screenshot: null,
      screenshotDeletedAt: this.core.timestamp(),
    };
    this.core.db
      .prepare(
        "UPDATE applications SET submission = ? WHERE run_id = ? AND job_id = ?",
      )
      .run(JSON.stringify(submission), runId, jobId);
  }
}