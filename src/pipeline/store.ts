// Run state persisted in SQLite (node:sqlite), so a restarted server picks up
// where it stopped. Every change is a single committed statement or transaction.
//
// RunStore is the entry point: it opens the database and builds one module per aggregate (src/pipeline/store/),
// each a public field. Callers use the aggregate that owns what they need: store.jobs.moveJob(...),
// store.applications.claimApplication(...). Only close, transaction and latestRun live here.

import { ApplicationStore } from "./store/applications.ts";
import { TailoringClaims } from "./store/claims.ts";
import { StoreCore } from "./store/core.ts";
import { DiscoveryLog } from "./store/discovery-log.ts";
import { DraftStore } from "./store/drafts.ts";
import { JobStore } from "./store/jobs.ts";
import { RunLifecycle } from "./store/lifecycle.ts";
import { PostingStore } from "./store/postings.ts";
import { ProofStore } from "./store/proof.ts";
import { ProvisionalStore } from "./store/provisional.ts";
import { QueueStore } from "./store/queue.ts";
import { RegistryStore } from "./store/registry.ts";
import { JobRemoval } from "./store/removal.ts";
import { ReplyStore } from "./store/replies.ts";
import { RetentionStore } from "./store/retention.ts";
import { RunLookup } from "./store/run-lookup.ts";
import { Takeover } from "./store/takeover.ts";
import { type Run } from "./store/types.ts";
import { UsageStore } from "./store/usage.ts";

export * from "./store/types.ts";
export { NOT_TAKEN_OVER, TAKEN_OVER } from "./store/schema.ts";

/** The run state database: opens it and exposes one module per aggregate. */
export class RunStore {
  readonly #core: StoreCore;
  /** Finding runs: the newest, the open one, one by id, and the run a tool may work in. */
  readonly lookup: RunLookup;
  /** Start, stop, resume, phases, rounds, run history. */
  readonly lifecycle: RunLifecycle;
  readonly jobs: JobStore;
  readonly postings: PostingStore;
  readonly applications: ApplicationStore;
  /** Jobs waiting for the user and the approvals that release them. */
  readonly queue: QueueStore;
  readonly drafts: DraftStore;
  /** Handing a job to an agent to draft. */
  readonly claims: TailoringClaims;
  readonly registry: RegistryStore;
  readonly replies: ReplyStore;
  readonly retention: RetentionStore;
  readonly usage: UsageStore;
  readonly discovery: DiscoveryLog;
  readonly provisional: ProvisionalStore;
  /** Proof that an application went out. */
  readonly proof: ProofStore;
  readonly removal: JobRemoval;

  constructor(path: string, now: () => Date = () => new Date()) {
    const core = new StoreCore(path, now);
    this.#core = core;
    this.lookup = new RunLookup(core);
    this.drafts = new DraftStore(core, this.lookup);
    this.registry = new RegistryStore(core);
    this.replies = new ReplyStore(core);
    this.retention = new RetentionStore(core);
    this.discovery = new DiscoveryLog(core);
    this.usage = new UsageStore(core, this.lookup);
    this.provisional = new ProvisionalStore(core);
    this.proof = new ProofStore(core);
    this.jobs = new JobStore(core, this.lookup);
    this.applications = new ApplicationStore(core, this.lookup, this.jobs);
    this.postings = new PostingStore(core);
    const takeover = new Takeover(core);
    this.queue = new QueueStore(core, this.lookup, this.jobs, takeover, this.retention, this.drafts);
    this.lifecycle = new RunLifecycle(core, this.lookup, takeover);
    this.claims = new TailoringClaims(core, this.lookup, this.jobs, this.drafts);
    this.removal = new JobRemoval(core, this.lookup, this.jobs, this.applications);
  }

  close(): void {
    this.#core.close();
  }

  /** The newest run, finished or not. */
  latestRun(): Run | undefined {
    return this.lookup.latest();
  }

  /** Runs `fn` in one transaction: all of its changes are committed, or none. */
  transaction<T>(fn: () => T): T {
    return this.#core.transaction(fn);
  }
}