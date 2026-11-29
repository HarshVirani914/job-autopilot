// Applications: the one record of a job's attempt to apply (claim, route, landing, steps, flag, hand-back,
// held browser tab). RunStore delegates here.

import { type Job, type Application, type Landing, type Route, HOLD_LAPSE_MS, type Handoff, type ApplyingJob, StateError } from "./types.ts";
import { type ApplicationRow, type JobRow, toApplication } from "./rows.ts";
import { KEEP_LANDING, JOB_SELECT } from "./schema.ts";
import type { StoreCore } from "./core.ts";
import type { JobStore } from "./jobs.ts";
import type { RunLookup } from "./run-lookup.ts";

/** The application record of each job in a run: claims, routes, landing, steps, hand-backs and tab holds. */
export class ApplicationStore {
  readonly core: StoreCore;
  readonly lookup: RunLookup;
  readonly jobs: JobStore;

  constructor(core: StoreCore, lookup: RunLookup, jobs: JobStore) {
    this.core = core;
    this.lookup = lookup;
    this.jobs = jobs;
  }

  /** The applying job `agent` holds in the running run, if any. */
  heldApplication(agent: string): Application | undefined {
    const run = this.lookup.runningIn("applying");
    const row = this.core.db
      .prepare(
        `SELECT a.* FROM applications a JOIN jobs j ON j.run_id = a.run_id AND j.job_id = a.job_id
         WHERE a.run_id = ? AND a.agent = ? AND j.state = 'applying' ORDER BY a.claimed_at, a.job_id LIMIT 1`,
      )
      .get(run.id, agent) as ApplicationRow | undefined;
    return row && toApplication(row);
  }

  /**
   * The job being applied to now in the running run, whichever agent holds it (one
   * application runs at a time), or undefined: for the browser proxy's guard, which
   * never refuses a call because no run is going.
   */
  applyingNow(): Application | undefined {
    const run = this.lookup.latest();
    if (!run || run.status !== "running") return undefined;
    const row = this.core.db
      .prepare(
        `SELECT a.* FROM applications a JOIN jobs j ON j.run_id = a.run_id AND j.job_id = a.job_id
         WHERE a.run_id = ? AND j.state = 'applying' ORDER BY a.claimed_at, a.job_id LIMIT 1`,
      )
      .get(run.id) as ApplicationRow | undefined;
    return row && toApplication(row);
  }

  /** The applying job another agent than `agent` holds, if any: one application runs at a time. */
  otherApplication(agent: string): Application | undefined {
    const run = this.lookup.runningIn("applying");
    const row = this.core.db
      .prepare(
        `SELECT a.* FROM applications a JOIN jobs j ON j.run_id = a.run_id AND j.job_id = a.job_id
         WHERE a.run_id = ? AND a.agent <> ? AND j.state = 'applying' LIMIT 1`,
      )
      .get(run.id, agent) as ApplicationRow | undefined;
    return row && toApplication(row);
  }

  /**
   * Moves the best released job to applying and hands it to `agent`, in one transaction
   * so two server processes never hand out one job. `target` names the job's system and
   * apply URL, or null to pass the job over for now (it stays released). A job handed out
   * before (released again after a flag) keeps the time Submit was clicked. Undefined
   * when no job is released or passed over, or another agent applies now.
   */
  claimApplication(
    agent: string,
    target: (job: Job) => { system: string; applyUrl: string } | null,
  ): Application | undefined {
    return this.core.transaction(() => {
      const run = this.lookup.runningIn("applying");
      if (this.otherApplication(agent) || this.heldApplication(agent))
        return undefined;
      const released = this.core.db
        .prepare(
          `${JOB_SELECT} LEFT JOIN applications a ON a.run_id = j.run_id AND a.job_id = j.job_id
           WHERE j.run_id = ? AND j.state = 'released'
           ORDER BY a.handoff IS NULL, j.score IS NULL, j.score DESC, p.posted_at IS NULL, p.posted_at DESC, j.job_id`,
        )
        .all(run.id) as unknown as JobRow[];
      // Another portal than the one the last application was on, when there is one: a board
      // that sees applications come one after the other from the same account looks like a
      // bot, and the per-site gaps then also fall on other boards' time. The score order holds
      // within each part.
      const last = this.core.db
        .prepare(
          "SELECT job_id FROM applications WHERE run_id = ? ORDER BY claimed_at DESC, rowid DESC LIMIT 1",
        )
        .get(run.id) as { job_id: string } | undefined;
      if (last && released.length > 1) {
        const portalOf = (row: JobRow): string | undefined =>
          this.jobs.toJob(row).sources[0]?.source;
        const lastRow = this.core.db
          .prepare(`${JOB_SELECT} WHERE j.run_id = ? AND j.job_id = ?`)
          .get(run.id, last.job_id) as unknown as JobRow | undefined;
        const lastPortal = lastRow ? portalOf(lastRow) : undefined;
        // The user's hand-backs keep their place at the front (ordered first above).
        const handed = new Set(
          (
            this.core.db
              .prepare(
                "SELECT job_id FROM applications WHERE run_id = ? AND handoff IS NOT NULL",
              )
              .all(run.id) as { job_id: string }[]
          ).map((r) => r.job_id),
        );
        const front = released.filter((row) => handed.has(row.job_id));
        const rest = released.filter((row) => !handed.has(row.job_id));
        if (lastPortal !== undefined) {
          rest.splice(
            0,
            rest.length,
            ...rest.filter((row) => portalOf(row) !== lastPortal),
            ...rest.filter((row) => portalOf(row) === lastPortal),
          );
        }
        released.splice(0, released.length, ...front, ...rest);
      }
      let next: JobRow | undefined;
      let picked: { system: string; applyUrl: string } | null = null;
      for (const row of released) {
        picked = target(this.jobs.toJob(row));
        if (picked) {
          next = row;
          break;
        }
      }
      if (!next || !picked) return undefined;
      const { system, applyUrl } = picked;
      this.jobs.moveJob(next.job_id, "applying");
      this.core.db
        .prepare(
          // A job the user handed back after its apply button was followed to a portal keeps that
          // portal: the agent continues there, under that runbook's step cap counted afresh,
          // instead of following the posting again under the landing cap.
          `INSERT INTO applications (run_id, job_id, agent, system, apply_url, claimed_at) VALUES (?, ?, ?, ?, ?, ?)
           ON CONFLICT (run_id, job_id) DO UPDATE SET agent = excluded.agent,
             system = CASE WHEN ${KEEP_LANDING} THEN applications.system ELSE excluded.system END,
             apply_url = CASE WHEN ${KEEP_LANDING} THEN applications.apply_url ELSE excluded.apply_url END,
             claimed_at = excluded.claimed_at, attempts = attempts + 1,
             open_check = NULL, steps = '[]', flag = NULL,
             landing = CASE WHEN ${KEEP_LANDING} THEN json_set(applications.landing, '$.steps', 0) ELSE NULL END,
             document_warnings = NULL`,
        )
        .run(run.id, next.job_id, agent, system, applyUrl, this.core.timestamp());
      return this.mustGetApplication(run.id, next.job_id);
    });
  }

  /** A job's application in the latest run, or undefined when it was never handed out. */
  application(jobId: string): Application | undefined {
    const run = this.lookup.latest();
    if (!run) return undefined;
    const row = this.core.db
      .prepare("SELECT * FROM applications WHERE run_id = ? AND job_id = ?")
      .get(run.id, jobId) as ApplicationRow | undefined;
    return row && toApplication(row);
  }

  setOpenCheck(jobId: string, check: object): Application {
    return this.updateApplication(
      jobId,
      "open_check = ?",
      JSON.stringify(check),
    );
  }

  addStep(jobId: string, url: string, note: string | null): Application {
    const app = this.mustGetApplication(this.lookup.open().id, jobId);
    const steps = [...app.steps, { url, note, at: this.core.timestamp() }];
    return this.updateApplication(jobId, "steps = ?", JSON.stringify(steps));
  }

  /**
   * Records that the agent is cleared to click Submit, once. Returns false when it was
   * recorded before (by an earlier attempt or before a crash), and changes nothing then.
   */
  markSubmitClicked(jobId: string): boolean {
    const run = this.lookup.open();
    const res = this.core.db
      .prepare(
        "UPDATE applications SET submit_clicked_at = ? WHERE run_id = ? AND job_id = ? AND submit_clicked_at IS NULL",
      )
      .run(this.core.timestamp(), run.id, jobId);
    return Number(res.changes) === 1;
  }

  /** Sets or clears a job-board posting's landing. */
  /** Sets (or updates) the open run's route of a job; fields left out keep their value. */
  setRoute(
    jobId: string,
    route: Partial<Omit<Route, "jobId" | "at">> & Pick<Route, "status">,
  ): Route {
    const run = this.lookup.open();
    const before = this.route(jobId);
    const next = {
      url: null,
      kind: null,
      description: null,
      detail: null,
      ...before,
      ...route,
    };
    this.core.db
      .prepare(
        `INSERT INTO routes (run_id, job_id, status, url, kind, description, detail, at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT (run_id, job_id) DO UPDATE SET status = excluded.status, url = excluded.url, kind = excluded.kind,
           description = excluded.description, detail = excluded.detail, at = excluded.at`,
      )
      .run(
        run.id,
        jobId,
        next.status,
        next.url,
        next.kind,
        next.description,
        next.detail,
        this.core.timestamp(),
      );
    return this.route(jobId) as Route;
  }

  /** A job's route in the open run, if it needed one. */
  route(jobId: string): Route | undefined {
    const run = this.lookup.open();
    return this.routes(run.id).find((r) => r.jobId === jobId);
  }

  /** A run's routes, oldest first. */
  routes(runId: string): Route[] {
    const rows = this.core.db
      .prepare(
        "SELECT job_id, status, url, kind, description, detail, at FROM routes WHERE run_id = ? ORDER BY at, job_id",
      )
      .all(runId) as unknown as {
      job_id: string;
      status: Route["status"];
      url: string | null;
      kind: string | null;
      description: string | null;
      detail: string | null;
      at: string;
    }[];
    return rows.map((r) => ({
      jobId: r.job_id,
      status: r.status,
      url: r.url,
      kind: r.kind,
      description: r.description,
      detail: r.detail,
      at: r.at,
    }));
  }

  setLanding(jobId: string, landing: Omit<Landing, "at"> | null): Application {
    const value =
      landing === null
        ? null
        : JSON.stringify({ ...landing, at: this.core.timestamp() });
    const run = this.lookup.open();
    this.core.db
      .prepare(
        "UPDATE applications SET landing = ? WHERE run_id = ? AND job_id = ?",
      )
      .run(value, run.id, jobId);
    return this.mustGetApplication(run.id, jobId);
  }

  /**
   * Moves an application to another system and apply URL: the page a job-board posting's
   * apply button led to, as classify_landing read it. The proof and account
   * checks (belongs) follow the job's system and apply URL, so only this switch lets them
   * accept the new site.
   */
  switchApplication(
    jobId: string,
    system: string,
    applyUrl: string,
  ): Application {
    const run = this.lookup.open();
    this.core.db
      .prepare(
        "UPDATE applications SET system = ?, apply_url = ? WHERE run_id = ? AND job_id = ?",
      )
      .run(system, applyUrl, run.id, jobId);
    return this.mustGetApplication(run.id, jobId);
  }

  setSubmission(jobId: string, submission: object): Application {
    return this.updateApplication(
      jobId,
      "submission = ?",
      JSON.stringify(submission),
    );
  }

  /** Records the warnings of the job's latest staging (replacing the earlier ones). */
  setDocumentWarnings(jobId: string, warnings: string[]): Application {
    return this.updateApplication(
      jobId,
      "document_warnings = ?",
      JSON.stringify(warnings),
    );
  }

  setFlag(jobId: string, flag: object): Application {
    return this.updateApplication(jobId, "flag = ?", JSON.stringify(flag));
  }

  setApplicationTracker(jobId: string, tracker: object): Application {
    return this.updateApplication(
      jobId,
      "tracker = ?",
      JSON.stringify(tracker),
    );
  }

  /** Sets or clears what the user left for the agent when it takes the job back. */
  setHandoff(jobId: string, handoff: Omit<Handoff, "at"> | null): Application {
    const value =
      handoff === null
        ? null
        : JSON.stringify({ ...handoff, at: this.core.timestamp() });
    const run = this.lookup.open();
    this.core.db
      .prepare(
        "UPDATE applications SET handoff = ? WHERE run_id = ? AND job_id = ?",
      )
      .run(value, run.id, jobId);
    return this.mustGetApplication(run.id, jobId);
  }

  /**
   * The user hands a needs-you job of the latest run back: its tab is released, the
   * handoff recorded and the job released. In an open run the agent takes it next; in a
   * finished run it is recorded as a handback, and the next live run takes it over with its
   * draft and application (releaseApproved), so Apply now can finish it the same morning.
   */
  handBack(
    jobId: string,
    handoff: Omit<Handoff, "at">,
    reason: string,
  ): Application {
    return this.core.transaction(() => {
      const run = this.lookup.mustLatest();
      const row = this.core.db
        .prepare("SELECT state FROM jobs WHERE run_id = ? AND job_id = ?")
        .get(run.id, jobId) as { state: string } | undefined;
      if (row?.state !== "needs-you")
        throw new StateError(
          `Job ${jobId} is ${row?.state ?? "not in the latest run"}, not waiting for you.`,
        );
      const ts = this.core.timestamp();
      this.core.db
        .prepare(
          "UPDATE applications SET held_since = NULL, handoff = ? WHERE run_id = ? AND job_id = ?",
        )
        .run(JSON.stringify({ ...handoff, at: ts }), run.id, jobId);
      this.core.db
        .prepare(
          "UPDATE jobs SET state = 'released', reason = ?, updated_at = ? WHERE run_id = ? AND job_id = ?",
        )
        .run(reason, ts, run.id, jobId);
      this.core.db
        .prepare(
          "INSERT INTO job_moves (run_id, job_id, state, at) VALUES (?, ?, 'released', ?)",
        )
        .run(run.id, jobId, ts);
      // The run can no longer hand the job out once it is finished or past applying (in
      // reporting, about to finish): carry it into the next live run, or the apply-only run
      // Apply now starts. A job handed back from a dry run is carried too: handing it back is
      // the user's go to apply to it for real. Every other job of a dry run still never
      // reaches a live run.
      if (run.status === "finished" || run.phase === "reporting") {
        this.core.db
          .prepare(
            "INSERT INTO handbacks (job_id, run_id, at) VALUES (?, ?, ?) ON CONFLICT (run_id, job_id) DO UPDATE SET at = excluded.at, released_run_id = NULL, released_at = NULL",
          )
          .run(jobId, run.id, ts);
      }
      return this.mustGetApplication(run.id, jobId);
    });
  }

  /** Marks the job's browser tab as held by the user, from now; agents leave the browser alone until releaseTab. */
  holdTab(jobId: string): Application {
    const run = this.lookup.mustLatest();
    this.core.db
      .prepare(
        "UPDATE applications SET held_since = coalesce(held_since, ?) WHERE run_id = ? AND job_id = ?",
      )
      .run(this.core.timestamp(), run.id, jobId);
    return this.mustGetApplication(run.id, jobId);
  }

  releaseTab(jobId: string): Application {
    const run = this.lookup.mustLatest();
    this.core.db
      .prepare(
        "UPDATE applications SET held_since = NULL WHERE run_id = ? AND job_id = ?",
      )
      .run(run.id, jobId);
    return this.mustGetApplication(run.id, jobId);
  }

  /**
   * The application whose tab the user holds in the latest run, if any. A hold older than
   * HOLD_LAPSE_MS has lapsed: The user walked away from it (they pressed Resolve and went to
   * bed), so it is cleared here and the agents have the browser again. The job stays
   * needs-you with its tab open, and Resolve takes it over afresh.
   */
  heldTab(): Application | undefined {
    const run = this.lookup.latest();
    if (!run) return undefined;
    const lapsed = new Date(
      new Date(this.core.timestamp()).getTime() - HOLD_LAPSE_MS,
    ).toISOString();
    this.core.db
      .prepare(
        "UPDATE applications SET held_since = NULL WHERE run_id = ? AND held_since IS NOT NULL AND held_since < ?",
      )
      .run(run.id, lapsed);
    const row = this.core.db
      .prepare(
        "SELECT * FROM applications WHERE run_id = ? AND held_since IS NOT NULL ORDER BY held_since LIMIT 1",
      )
      .get(run.id) as ApplicationRow | undefined;
    return row && toApplication(row);
  }

  /** The applications of one run, in the order they were handed out. */
  inRun(runId: string): Application[] {
    const rows = this.core.db
      .prepare(
        "SELECT * FROM applications WHERE run_id = ? ORDER BY claimed_at, job_id",
      )
      .all(runId);
    return (rows as unknown as ApplicationRow[]).map(toApplication);
  }

  /** The jobs of the run being applied to, each with the page and note of its last step: one query. */
  applyingJobs(runId: string): ApplyingJob[] {
    const rows = this.core.db
      .prepare(
        `SELECT j.job_id, p.company, p.title, a.apply_url, a.claimed_at, a.handoff IS NOT NULL AS handed_back,
                json_extract(a.steps, '$[#-1].url') AS step_url, json_extract(a.steps, '$[#-1].note') AS step_note,
                json_extract(a.steps, '$[#-1].at') AS step_at
         FROM jobs j
         LEFT JOIN postings p ON p.id = j.job_id
         LEFT JOIN applications a ON a.run_id = j.run_id AND a.job_id = j.job_id
         WHERE j.run_id = ? AND j.state = 'applying'
         ORDER BY j.rowid`,
      )
      .all(runId) as unknown as {
      job_id: string;
      company: string | null;
      title: string | null;
      apply_url: string | null;
      claimed_at: string | null;
      handed_back: number | null;
      step_url: string | null;
      step_note: string | null;
      step_at: string | null;
    }[];
    return rows.map((r) => ({
      id: r.job_id,
      company: r.company,
      title: r.title,
      page: r.step_url ?? r.apply_url ?? null,
      step: r.step_note,
      at: r.step_at ?? r.claimed_at ?? null,
      handedBack: r.handed_back === 1,
    }));
  }

  /** What the next live run would take over now: approved queued jobs and jobs handed back after their run finished. */
  /** The hand-backs waiting for a later run, oldest first: job, its run and when the user handed it back. */
  pendingHandbacks(): { jobId: string; runId: string; at: string }[] {
    const rows = this.core.db
      .prepare(
        "SELECT job_id, run_id, at FROM handbacks WHERE released_run_id IS NULL ORDER BY at, job_id",
      )
      .all() as unknown as { job_id: string; run_id: string; at: string }[];
    return rows.map((r) => ({ jobId: r.job_id, runId: r.run_id, at: r.at }));
  }

  carryPending(): { approved: number; handedBack: number } {
    const n = (sql: string): number =>
      (this.core.db.prepare(sql).get() as { n: number }).n;
    return {
      approved: n(
        "SELECT count(*) AS n FROM queue_decisions WHERE decision = 'approved' AND released_run_id IS NULL",
      ),
      handedBack: n(
        "SELECT count(*) AS n FROM handbacks WHERE released_run_id IS NULL",
      ),
    };
  }

  mustGetApplication(runId: string, jobId: string): Application {
    const row = this.core.db
      .prepare("SELECT * FROM applications WHERE run_id = ? AND job_id = ?")
      .get(runId, jobId) as ApplicationRow | undefined;
    if (!row)
      throw new StateError(
        `Job ${jobId} was not handed out for applying in run ${runId}.`,
      );
    return toApplication(row);
  }

  updateApplication(jobId: string, set: string, value: string): Application {
    const run = this.lookup.open();
    this.core.db
      .prepare(`UPDATE applications SET ${set} WHERE run_id = ? AND job_id = ?`)
      .run(value, run.id, jobId);
    return this.mustGetApplication(run.id, jobId);
  }
}