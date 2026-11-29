// Run state persisted in SQLite (node:sqlite), so a restarted server picks up
// where it stopped. Every change is a single committed statement or transaction.

import { randomUUID } from "node:crypto";
import { DatabaseSync } from "node:sqlite";

import { StoreCore } from "./store/core.ts";
import { QueueStore } from "./store/queue.ts";
import { Takeover } from "./store/takeover.ts";
import { PostingStore } from "./store/postings.ts";
import { ApplicationStore } from "./store/applications.ts";
import { JobStore } from "./store/jobs.ts";
import { ProofStore } from "./store/proof.ts";
import { ProvisionalStore } from "./store/provisional.ts";
import { UsageStore } from "./store/usage.ts";
import { DiscoveryLog } from "./store/discovery-log.ts";
import { DraftStore } from "./store/drafts.ts";
import { RunLookup } from "./store/run-lookup.ts";
import { RegistryStore } from "./store/registry.ts";
import { ReplyStore } from "./store/replies.ts";
import { RetentionStore } from "./store/retention.ts";
import { errorMessage } from "../util/error.ts";
import {
  nextPhase,
  type JobState,
  type Phase,
} from "./states.ts";
import {
  type BoardRef,
  type BoardSystem,
  type RegistrySource,
} from "../discovery/registry.ts";
import {
  type Change,
  type NormalisedPosting,
  type Posting,
} from "../discovery/posting.ts";
import {
  type Run,
  type Job,
  type DiscoverySession,
  type RegistryEntry,
  type BoardCheck,
  type RegistryFilter,
  type Draft,
  type CvRun,
  type Proposal,
  type FormValue,
  type Application,
  type Landing,
  type Route,
  type Handoff,
  type SentApplication,
  type ReplyTracker,
  type Reply,
  type RunUsage,
  type RunAgent,
  type QueueDecision,
  type ApplyingJob,
  type QueuedJob,
  type ProvisionalDecision,
  StateError,
} from "./store/types.ts";
import {
  type RunRow,
  type JobRow,
  toRun,
} from "./store/rows.ts";
import {
  JOB_SELECT,
} from "./store/schema.ts";

export * from "./store/types.ts";
export { NOT_TAKEN_OVER, TAKEN_OVER } from "./store/schema.ts";

export class RunStore {
  readonly #core: StoreCore;
  readonly #queue: QueueStore;
  readonly #takeover: Takeover;
  readonly #postings: PostingStore;
  readonly #applications: ApplicationStore;
  readonly #jobs: JobStore;
  readonly #proof: ProofStore;
  readonly #provisional: ProvisionalStore;
  readonly #usage: UsageStore;
  readonly #discovery: DiscoveryLog;
  readonly #db: DatabaseSync;
  readonly #lookup: RunLookup;
  readonly #drafts: DraftStore;
  readonly #registry: RegistryStore;
  readonly #replies: ReplyStore;
  readonly #retention: RetentionStore;
  readonly #runEnd: ((run: Run) => void)[] = [];

  constructor(path: string, now: () => Date = () => new Date()) {
    this.#core = new StoreCore(path, now);
    this.#db = this.#core.db;
    this.#lookup = new RunLookup(this.#core);
    this.#drafts = new DraftStore(this.#core, this.#lookup);
    this.#registry = new RegistryStore(this.#core);
    this.#replies = new ReplyStore(this.#core);
    this.#retention = new RetentionStore(this.#core);
    this.#discovery = new DiscoveryLog(this.#core);
    this.#usage = new UsageStore(this.#core, this.#lookup);
    this.#provisional = new ProvisionalStore(this.#core);
    this.#proof = new ProofStore(this.#core);
    this.#jobs = new JobStore(this.#core, this.#lookup);
    this.#applications = new ApplicationStore(this.#core, this.#lookup, this.#jobs);
    this.#postings = new PostingStore(this.#core);
    this.#takeover = new Takeover(this.#core);
    this.#queue = new QueueStore(this.#core, this.#lookup, this.#jobs, this.#takeover, this.#retention, this.#drafts);
  }

  close(): void {
    this.#core.close();
  }

  /** The newest run, finished or not. */
  latestRun(): Run | undefined {
    return this.#lookup.latest();
  }

  /**
   * Starts a run in phase warm-up, or, with `applyOnly` (#102), a live run in phase applying
   * that applies only the jobs the user approved or handed back (releaseApproved brings them in).
   */
  startRun(dryRun: boolean, applyOnly = false): Run {
    if (applyOnly && dryRun)
      throw new StateError(
        "An apply-only run is always live: it applies what the user approved or handed back.",
      );
    const open = this.latestRun();
    if (open && open.status !== "finished") {
      throw new StateError(
        `Run ${open.id} is ${open.status} in phase ${open.phase}; resume or finish it before starting a new run.`,
      );
    }
    const ts = this.#timestamp();
    const id = `run-${randomUUID()}`;
    const phase = applyOnly ? "applying" : "warm-up";
    this.transaction(() => {
      this.#db
        .prepare(
          "INSERT INTO runs (id, dry_run, apply_only, phase, status, started_at, updated_at) VALUES (?, ?, ?, ?, 'running', ?, ?)",
        )
        .run(id, dryRun ? 1 : 0, applyOnly ? 1 : 0, phase, ts, ts);
      this.#notePhase(id, phase, ts);
      this.#takeover.carryNeedsYou(id, dryRun, ts);
    });
    return this.#mustGetRun(id);
  }



  stopRun(reason: string | null): Run {
    const run = this.#openRun();
    if (run.status === "stopped") return run;
    this.#db
      .prepare(
        "UPDATE runs SET status = 'stopped', stop_reason = ?, updated_at = ? WHERE id = ?",
      )
      .run(reason, this.#timestamp(), run.id);
    return this.#ended(this.#mustGetRun(run.id));
  }

  /** Continues the open run from its saved phase. A running run is returned unchanged. */
  resumeRun(): Run {
    const run = this.#openRun();
    if (run.status === "running") return run;
    this.#db
      .prepare(
        "UPDATE runs SET status = 'running', stop_reason = NULL, updated_at = ? WHERE id = ?",
      )
      .run(this.#timestamp(), run.id);
    return this.#mustGetRun(run.id);
  }

  /**
   * Marks `phase` done and moves to the next one; after reporting the run is finished.
   * The caller names the phase it finished, so a retried call cannot skip a phase.
   */
  completePhase(phase: Phase): Run {
    const run = this.#openRun();
    if (run.status !== "running") {
      throw new StateError(`Run ${run.id} is ${run.status}; resume it first.`);
    }
    if (run.phase !== phase) {
      throw new StateError(
        `Run ${run.id} is in phase ${run.phase}, not ${phase}.`,
      );
    }
    const next = nextPhase(phase);
    const ts = this.#timestamp();
    if (next) {
      this.#db
        .prepare("UPDATE runs SET phase = ?, updated_at = ? WHERE id = ?")
        .run(next, ts, run.id);
    } else {
      this.#db
        .prepare(
          "UPDATE runs SET status = 'finished', updated_at = ? WHERE id = ?",
        )
        .run(ts, run.id);
      return this.#ended(this.#mustGetRun(run.id));
    }
    this.#notePhase(run.id, next ?? "finished", ts);
    return this.#mustGetRun(run.id);
  }

  runningRunIn(...phases: Phase[]): Run {
    return this.#lookup.runningIn(...phases);
  }

  upsertPosting(
    p: NormalisedPosting,
    mergeKey: string,
    seen?: { firstSeen: string; lastSeen: string },
  ): { posting: Posting; change: Change } {
    return this.#postings.upsertPosting(p, mergeKey, seen);
  }

  posting(id: string): Posting | undefined {
    return this.#postings.posting(id);
  }

  markRemoved(source: string, board: string, seen: Set<string>): string[] {
    return this.#postings.markRemoved(source, board, seen);
  }

  jobRemoved(jobId: string): boolean {
    return this.#postings.jobRemoved(jobId);
  }

  addJob(jobId: string, change: Change | null = null): Job {
    return this.#jobs.addJob(jobId, change);
  }

  jobState(jobId: string): JobState | undefined {
    return this.#jobs.jobState(jobId);
  }

  setScore(jobId: string, score: number, breakdown: object): void {
    this.#jobs.setScore(jobId, score, breakdown);
  }

  reopenJob(jobId: string, change: Change): Job {
    return this.#jobs.reopenJob(jobId, change);
  }

  moveJob(jobId: string, to: JobState, reason: string | null = null): Job {
    return this.#jobs.moveJob(jobId, to, reason);
  }

  selectedCount(): number {
    return this.#jobs.selectedCount();
  }

  round(runId: string = this.#openRun().id): { round: number; since: number } {
    return this.#jobs.round(runId);
  }

  jobs(runId: string): Job[] {
    return this.#jobs.jobs(runId);
  }

  stateCounts(runId: string): Partial<Record<JobState, number>> {
    return this.#jobs.stateCounts(runId);
  }

  jobMoves(runId: string): { jobId: string; state: JobState; at: string }[] {
    return this.#jobs.jobMoves(runId);
  }

  /**
   * Starts another discovery round of the running run (#87): from phase applying back to
   * discovery, with a fresh batch and every source to read again. The jobs of earlier
   * rounds keep their states and are never selected again.
   */
  startRound(): Run {
    const run = this.runningRunIn("applying");
    if (run.phase !== "applying")
      throw new StateError(
        `Run ${run.id} is in phase ${run.phase}; a new round starts from phase applying.`,
      );
    const ts = this.#timestamp();
    this.transaction(() => {
      const top = (
        this.#db
          .prepare("SELECT COALESCE(MAX(seq), 0) AS n FROM job_moves")
          .get() as { n: number }
      ).n;
      this.#db
        .prepare(
          "UPDATE runs SET phase = 'discovery', round = round + 1, round_seq = ?, updated_at = ? WHERE id = ?",
        )
        .run(top, ts, run.id);
      this.#db
        .prepare("DELETE FROM discovery_reads WHERE run_id = ?")
        .run(run.id);
      this.#notePhase(run.id, "discovery", ts);
    });
    return this.#mustGetRun(run.id);
  }

  /** When a run entered each phase, and "finished" when reporting was completed. */
  runPhases(runId: string): { phase: Phase | "finished"; at: string }[] {
    return (
      this.#db
        .prepare(
          "SELECT phase, at FROM run_phases WHERE run_id = ? ORDER BY seq",
        )
        .all(runId) as unknown as {
        phase: Phase | "finished";
        at: string;
      }[]
    ).map((r) => ({ phase: r.phase, at: r.at }));
  }

  #notePhase(runId: string, phase: Phase | "finished", at: string): void {
    this.#db
      .prepare("INSERT INTO run_phases (run_id, phase, at) VALUES (?, ?, ?)")
      .run(runId, phase, at);
  }

  markSourceRead(runId: string, key: string): void {
    this.#discovery.markSourceRead(runId, key);
  }

  sourcesRead(runId: string): Set<string> {
    return this.#discovery.sourcesRead(runId);
  }

  carryOver(
    runId: string,
    sources: { key: string; system: string; board: string }[],
  ): void {
    this.#discovery.carryOver(runId, sources);
  }

  carriedOver(): { key: string; system: string; board: string; at: string }[] {
    return this.#discovery.carriedOver();
  }

  startDiscoverySession(runId: string, sources: number): number {
    return this.#discovery.startDiscoverySession(runId, sources);
  }

  endDiscoverySession(
    id: number,
    end: { read: number; unread: number; outcome: string },
  ): void {
    this.#discovery.endDiscoverySession(id, end);
  }

  discoverySessions(runId: string): DiscoverySession[] {
    return this.#discovery.discoverySessions(runId);
  }

  heldApplication(agent: string): Application | undefined {
    return this.#applications.heldApplication(agent);
  }

  applyingNow(): Application | undefined {
    return this.#applications.applyingNow();
  }

  otherApplication(agent: string): Application | undefined {
    return this.#applications.otherApplication(agent);
  }

  claimApplication(
    agent: string,
    target: (job: Job) => { system: string; applyUrl: string } | null,
  ): Application | undefined {
    return this.#applications.claimApplication(agent, target);
  }

  application(jobId: string): Application | undefined {
    return this.#applications.application(jobId);
  }

  setOpenCheck(jobId: string, check: object): Application {
    return this.#applications.setOpenCheck(jobId, check);
  }

  addStep(jobId: string, url: string, note: string | null): Application {
    return this.#applications.addStep(jobId, url, note);
  }

  markSubmitClicked(jobId: string): boolean {
    return this.#applications.markSubmitClicked(jobId);
  }

  setRoute(
    jobId: string,
    route: Partial<Omit<Route, "jobId" | "at">> & Pick<Route, "status">,
  ): Route {
    return this.#applications.setRoute(jobId, route);
  }

  route(jobId: string): Route | undefined {
    return this.#applications.route(jobId);
  }

  routes(runId: string): Route[] {
    return this.#applications.routes(runId);
  }

  setLanding(jobId: string, landing: Omit<Landing, "at"> | null): Application {
    return this.#applications.setLanding(jobId, landing);
  }

  switchApplication(
    jobId: string,
    system: string,
    applyUrl: string,
  ): Application {
    return this.#applications.switchApplication(jobId, system, applyUrl);
  }

  setSubmission(jobId: string, submission: object): Application {
    return this.#applications.setSubmission(jobId, submission);
  }

  setDocumentWarnings(jobId: string, warnings: string[]): Application {
    return this.#applications.setDocumentWarnings(jobId, warnings);
  }

  setFlag(jobId: string, flag: object): Application {
    return this.#applications.setFlag(jobId, flag);
  }

  setApplicationTracker(jobId: string, tracker: object): Application {
    return this.#applications.setApplicationTracker(jobId, tracker);
  }

  setHandoff(jobId: string, handoff: Omit<Handoff, "at"> | null): Application {
    return this.#applications.setHandoff(jobId, handoff);
  }

  handBack(
    jobId: string,
    handoff: Omit<Handoff, "at">,
    reason: string,
  ): Application {
    return this.#applications.handBack(jobId, handoff, reason);
  }

  holdTab(jobId: string): Application {
    return this.#applications.holdTab(jobId);
  }

  releaseTab(jobId: string): Application {
    return this.#applications.releaseTab(jobId);
  }

  heldTab(): Application | undefined {
    return this.#applications.heldTab();
  }

  applications(runId: string): Application[] {
    return this.#applications.applications(runId);
  }

  applyingJobs(runId: string): ApplyingJob[] {
    return this.#applications.applyingJobs(runId);
  }

  pendingHandbacks(): { jobId: string; runId: string; at: string }[] {
    return this.#applications.pendingHandbacks();
  }

  carryPending(): { approved: number; handedBack: number } {
    return this.#applications.carryPending();
  }

  /** The board registry (#131): RunStore's registry methods delegate to it. */
  syncRegistrySource(
    source: RegistrySource,
    entries: BoardRef[],
  ): { entries: number; added: number; dropped: number } {
    return this.#registry.syncRegistrySource(source, entries);
  }

  addDiscoveredBoard(entry: BoardRef, postingId: string): boolean {
    return this.#registry.addDiscoveredBoard(entry, postingId);
  }

  recordBoardCheck(
    system: BoardSystem,
    board: string,
    check: BoardCheck,
    pruneAfter: number,
  ): RegistryEntry | undefined {
    return this.#registry.recordBoardCheck(system, board, check, pruneAfter);
  }

  registryEntry(system: BoardSystem, board: string): RegistryEntry | undefined {
    return this.#registry.registryEntry(system, board);
  }

  registryEntries(filter: RegistryFilter = {}, limit = -1): RegistryEntry[] {
    return this.#registry.registryEntries(filter, limit);
  }

  registryCounts(filter: RegistryFilter = {}): {
    total: number;
    status: Record<string, number>;
    source: Record<string, number>;
  } {
    return this.#registry.registryCounts(filter);
  }

  registryDue(
    limit: number,
    filter: RegistryFilter,
    includePruned: boolean,
  ): RegistryEntry[] {
    return this.#registry.registryDue(limit, filter, includePruned);
  }

  /**
   * Hands `agent` a job to draft in the running run's tailoring phase: the job it
   * already holds (resumed), or else the best-ranked selected job, which moves to
   * drafting and is held by `agent` from then on. `folderFor` names the job's
   * application folder; it runs inside the claim, so two claims never pick the same
   * job or folder, even from two server processes. Undefined when no job is left.
   */
  claimJob(
    agent: string,
    folderFor: (job: Job, taken: Set<string>) => string,
  ): { job: Job; draft: Draft; resumed: boolean } | undefined {
    return this.transaction(() => {
      const run = this.runningRunIn("tailoring");
      const held = this.#db
        .prepare(
          `SELECT d.job_id FROM drafts d JOIN jobs j ON j.run_id = d.run_id AND j.job_id = d.job_id
           WHERE d.run_id = ? AND d.agent = ? AND j.state = 'drafting' ORDER BY d.claimed_at, d.job_id LIMIT 1`,
        )
        .get(run.id, agent) as { job_id: string } | undefined;
      if (held) {
        return {
          job: this.#jobs.mustGetJob(run.id, held.job_id),
          draft: this.#drafts.mustGet(run.id, held.job_id),
          resumed: true,
        };
      }
      const next = this.#db
        .prepare(
          `${JOB_SELECT} WHERE j.run_id = ? AND j.state = 'selected'
           ORDER BY j.score IS NULL, j.score DESC, p.posted_at IS NULL, p.posted_at DESC, j.job_id LIMIT 1`,
        )
        .get(run.id) as JobRow | undefined;
      if (!next) return undefined;
      const taken = new Set(
        (
          this.#db.prepare("SELECT app FROM drafts").all() as unknown as {
            app: string;
          }[]
        ).map((r) => r.app),
      );
      const app = folderFor(this.#jobs.toJob(next), taken);
      const job = this.moveJob(next.job_id, "drafting");
      this.#db
        .prepare(
          "INSERT INTO drafts (run_id, job_id, agent, app, claimed_at) VALUES (?, ?, ?, ?, ?)",
        )
        .run(run.id, next.job_id, agent, app, this.#timestamp());
      return {
        job,
        draft: this.#drafts.mustGet(run.id, next.job_id),
        resumed: false,
      };
    });
  }

  /**
   * The draft of a job the running run is tailoring, when `agent` holds it. Tools that
   * work on one draft call this first, so only the agent the job was handed to can.
   */
  heldDraft(jobId: string, agent: string): { job: Job; draft: Draft } {
    const run = this.runningRunIn("tailoring");
    const draft = this.#drafts.get(run.id, jobId);
    if (!draft)
      throw new StateError(
        `Job ${jobId} was not handed to an agent in run ${run.id}; ask next_job for one.`,
      );
    if (draft.agent !== agent)
      throw new StateError(
        `Job ${jobId} is held by agent ${draft.agent}, not ${agent}.`,
      );
    const job = this.#jobs.mustGetJob(run.id, jobId);
    if (job.state !== "drafting")
      throw new StateError(`Job ${jobId} is ${job.state}, no longer drafting.`);
    return { job, draft };
  }

  draft(jobId: string): Draft | undefined {
    return this.#drafts.draft(jobId);
  }

  setDraftPosting(jobId: string, frontMatter: object, intake: object): Draft {
    return this.#drafts.setDraftPosting(jobId, frontMatter, intake);
  }

  setDraftFit(jobId: string, fit: object): Draft {
    return this.#drafts.setDraftFit(jobId, fit);
  }

  addCvRun(
    jobId: string,
    command: string,
    exitCode: number,
    result: object,
  ): CvRun {
    return this.#drafts.addCvRun(jobId, command, exitCode, result);
  }

  addProposal(
    jobId: string,
    p: { id: string; kind: string; critical: boolean; reasons: string[] },
  ): Proposal {
    return this.#drafts.addProposal(jobId, p);
  }

  addFormValue(v: Omit<FormValue, "at">): FormValue {
    return this.#drafts.addFormValue(v);
  }

  formValues(jobId: string): FormValue[] {
    return this.#drafts.formValues(jobId);
  }

  drafts(runId: string): Draft[] {
    return this.#drafts.drafts(runId);
  }

  mismatchedFormValues(runId: string): FormValue[] {
    return this.#drafts.mismatchedFormValues(runId);
  }

  draftIn(runId: string, jobId: string): Draft | undefined {
    return this.#drafts.draftIn(runId, jobId);
  }

  proposal(
    itemId: string,
  ): (Proposal & { runId: string; jobId: string }) | undefined {
    return this.#drafts.proposal(itemId);
  }

  /**
   * The user removes a job from the review UI: one waiting for them (needs-you), or one they
   * handed back that no agent has picked up yet (released with a handoff). It ends
   * skipped, so no later run selects or hands it out again, and a pending carry into the
   * next run is dropped. A job an agent is applying to is refused.
   */
  removeJob(jobId: string, reason: string): Job {
    return this.transaction(() => {
      const run = this.#latestRun();
      const row = this.#db
        .prepare("SELECT state FROM jobs WHERE run_id = ? AND job_id = ?")
        .get(run.id, jobId) as { state: string } | undefined;
      const app = this.application(jobId);
      const handedBack = row?.state === "released" && app?.handoff != null;
      if (row?.state !== "needs-you" && !handedBack) {
        throw new StateError(
          `Job ${jobId} is ${row?.state ?? "not in the latest run"}; only a job waiting for you or handed back can be removed.`,
        );
      }
      const ts = this.#timestamp();
      this.#db
        .prepare(
          "UPDATE applications SET held_since = NULL WHERE run_id = ? AND job_id = ?",
        )
        .run(run.id, jobId);
      this.#db
        .prepare(
          "UPDATE jobs SET state = 'skipped', reason = ?, updated_at = ? WHERE run_id = ? AND job_id = ?",
        )
        .run(reason, ts, run.id, jobId);
      this.#db
        .prepare(
          "INSERT INTO job_moves (run_id, job_id, state, at) VALUES (?, ?, 'skipped', ?)",
        )
        .run(run.id, jobId, ts);
      this.#db
        .prepare(
          "DELETE FROM handbacks WHERE run_id = ? AND job_id = ? AND released_run_id IS NULL",
        )
        .run(run.id, jobId);
      return this.#jobs.mustGetJob(run.id, jobId);
    });
  }

  sentApplications(): SentApplication[] {
    return this.#proof.sentApplications();
  }

  unprovenApplications(): SentApplication[] {
    return this.#proof.unprovenApplications();
  }

  confirmSubmittedByMail(
    runId: string,
    jobId: string,
    mail: { id: string; from: string; receivedAt: string; subject: string },
  ): void {
    this.#proof.confirmSubmittedByMail(runId, jobId, mail);
  }

  clearScreenshot(runId: string, jobId: string): void {
    this.#proof.clearScreenshot(runId, jobId);
  }

  // ---- retention (issue #29) ----

  finishedJobIds(): Set<string> {
    return this.#retention.finishedJobIds();
  }

  flagScreenshots(): { runId: string; jobId: string; screenshot: string }[] {
    return this.#retention.flagScreenshots();
  }

  clearFlagScreenshot(runId: string, jobId: string): void {
    this.#retention.clearFlagScreenshot(runId, jobId);
  }

  failedDrafts(
    cutoff: string,
  ): { runId: string; jobId: string; app: string }[] {
    return this.#retention.failedDrafts(cutoff);
  }

  deleteUnselectedPostings(cutoff: string): string[] {
    return this.#retention.deleteUnselectedPostings(cutoff);
  }

  hasReply(id: string): boolean {
    return this.#replies.hasReply(id);
  }

  addReply(reply: Omit<Reply, "at">): Reply {
    return this.#replies.addReply(reply);
  }

  setReplyTracker(id: string, tracker: ReplyTracker): Reply {
    return this.#replies.setReplyTracker(id, tracker);
  }

  setReplyApplication(
    id: string,
    app: { runId: string; jobId: string; company: string; role: string },
  ): Reply {
    return this.#replies.setReplyApplication(id, app);
  }

  replies(): Reply[] {
    return this.#replies.replies();
  }

  // ---- morning review (issue #25) ----

  /**
   * Calls `listener` whenever a run ends in this process: stopped (stop_run, the review
   * UI, `autopilot stop`, the run window, a LISA outage) or finished. A failing listener
   * is logged and never keeps a run from stopping.
   */
  onRunEnd(listener: (run: Run) => void): void {
    this.#runEnd.push(listener);
  }

  #ended(run: Run): Run {
    for (const listener of this.#runEnd) {
      try {
        listener(run);
      } catch (error) {
        process.stderr.write(
          `run end: ${errorMessage(error)}\n`,
        );
      }
    }
    return run;
  }

  /** Every run, newest first. */
  runs(): Run[] {
    return (
      this.#db
        .prepare("SELECT * FROM runs ORDER BY started_at DESC, rowid DESC")
        .all() as unknown as RunRow[]
    ).map(toRun);
  }

  run(id: string): Run | undefined {
    const row = this.#db.prepare("SELECT * FROM runs WHERE id = ?").get(id) as
      | RunRow
      | undefined;
    return row && toRun(row);
  }

  addUsage(u: {
    promptTokens: number;
    completionTokens: number;
    totalTokens: number;
  }): void {
    this.#usage.addUsage(u);
  }

  noteAgent(name: string): void {
    this.#usage.noteAgent(name);
  }

  agents(runId: string): RunAgent[] {
    return this.#usage.agents(runId);
  }

  usage(runId: string): RunUsage {
    return this.#usage.usage(runId);
  }

  queuedJobs(): QueuedJob[] {
    return this.#queue.queuedJobs();
  }

  decideQueued(runId: string, jobId: string, decision: QueueDecision): void {
    this.#queue.decideQueued(runId, jobId, decision);
  }

  releaseApproved(): string[] {
    return this.#queue.releaseApproved();
  }

  addProvisionalDecision(
    d: Omit<ProvisionalDecision, "at">,
  ): ProvisionalDecision {
    return this.#provisional.addProvisionalDecision(d);
  }

  provisionalDecisions(): ProvisionalDecision[] {
    return this.#provisional.provisionalDecisions();
  }

  /** Runs `fn` in one transaction: all of its changes are committed, or none. */
  transaction<T>(fn: () => T): T {
    return this.#core.transaction(fn);
  }

  #latestRun(): Run {
    return this.#lookup.mustLatest();
  }

  #openRun(): Run {
    return this.#lookup.open();
  }

  #mustGetRun(id: string): Run {
    return this.#lookup.mustGet(id);
  }

  #timestamp(): string {
    return this.#core.timestamp();
  }
}
