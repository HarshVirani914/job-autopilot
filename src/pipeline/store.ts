// Run state persisted in SQLite (node:sqlite), so a restarted server picks up
// where it stopped. Every change is a single committed statement or transaction.


import { StoreCore } from "./store/core.ts";
import { JobRemoval } from "./store/removal.ts";
import { TailoringClaims } from "./store/claims.ts";
import { RunLifecycle } from "./store/lifecycle.ts";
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
import {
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
} from "./store/types.ts";
import {
} from "./store/rows.ts";
import {
} from "./store/schema.ts";

export * from "./store/types.ts";
export { NOT_TAKEN_OVER, TAKEN_OVER } from "./store/schema.ts";

export class RunStore {
  readonly #core: StoreCore;
  readonly #removal: JobRemoval;
  readonly #claims: TailoringClaims;
  readonly #lifecycle: RunLifecycle;
  readonly #queue: QueueStore;
  readonly #takeover: Takeover;
  readonly #postings: PostingStore;
  readonly #applications: ApplicationStore;
  readonly #jobs: JobStore;
  readonly #proof: ProofStore;
  readonly #provisional: ProvisionalStore;
  readonly #usage: UsageStore;
  readonly #discovery: DiscoveryLog;
  readonly #lookup: RunLookup;
  readonly #drafts: DraftStore;
  readonly #registry: RegistryStore;
  readonly #replies: ReplyStore;
  readonly #retention: RetentionStore;

  constructor(path: string, now: () => Date = () => new Date()) {
    this.#core = new StoreCore(path, now);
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
    this.#lifecycle = new RunLifecycle(this.#core, this.#lookup, this.#takeover);
    this.#claims = new TailoringClaims(this.#core, this.#lookup, this.#jobs, this.#drafts);
    this.#removal = new JobRemoval(this.#core, this.#lookup, this.#jobs, this.#applications);
  }

  close(): void {
    this.#core.close();
  }

  /** The newest run, finished or not. */
  latestRun(): Run | undefined {
    return this.#lookup.latest();
  }

  startRun(dryRun: boolean, applyOnly = false): Run {
    return this.#lifecycle.startRun(dryRun, applyOnly);
  }

  stopRun(reason: string | null): Run {
    return this.#lifecycle.stopRun(reason);
  }

  resumeRun(): Run {
    return this.#lifecycle.resumeRun();
  }

  completePhase(phase: Phase): Run {
    return this.#lifecycle.completePhase(phase);
  }

  startRound(): Run {
    return this.#lifecycle.startRound();
  }

  onRunEnd(listener: (run: Run) => void): void {
    this.#lifecycle.onRunEnd(listener);
  }

  runs(): Run[] {
    return this.#lifecycle.runs();
  }

  run(id: string): Run | undefined {
    return this.#lifecycle.run(id);
  }

  runPhases(runId: string): { phase: Phase | "finished"; at: string }[] {
    return this.#lifecycle.runPhases(runId);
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

  claimJob(
    agent: string,
    folderFor: (job: Job, taken: Set<string>) => string,
  ): { job: Job; draft: Draft; resumed: boolean } | undefined {
    return this.#claims.claimJob(agent, folderFor);
  }

  heldDraft(jobId: string, agent: string): { job: Job; draft: Draft } {
    return this.#claims.heldDraft(jobId, agent);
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

  removeJob(jobId: string, reason: string): Job {
    return this.#removal.removeJob(jobId, reason);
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

  #openRun(): Run {
    return this.#lookup.open();
  }

}
