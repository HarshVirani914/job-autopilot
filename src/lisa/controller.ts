// The LISA controller: whether LISA is up, how many agents may work at once, and the
// retry and pause policy while it is down (spec "Models and resilience", issue #17).
//
// It learns about LISA from every model call the proxy forwards (proxy.ts) and from
// its own requests: the warm-up at the start of each run and the checks while LISA is
// down. It never asks the model for anything; the rules below decide.

import type { Clock } from "./clock.ts";
import type { ChainView } from "./models.ts";

export const LISA_POLICY = {
  /** Every request to LISA is given up after this long (LISA's cold start took 137 s). */
  callTimeoutMs: 300_000,
  /** While LISA is down it is checked after 30 s, then twice as long each time, at most 10 min apart. */
  backoffBaseMs: 30_000,
  backoffMaxMs: 600_000,
  /** An outage longer than this stops the running run. */
  outageLimitMs: 3_600_000,
  /** A model call that finds LISA down waits this long for it to recover, then is answered 503. */
  holdMs: 240_000,
  parallelMax: 8,
  parallelMin: 1,
  /** The median latency above which parallelism is halved. */
  latencyLimitMs: 30_000,
  /** Latencies kept for the median, and how many it needs after a change before it decides again. */
  latencyWindow: 10,
  latencySamples: 5,
  /** After one cut for a 429 or 5xx, further errors in this time cut no more (one burst, one cut). */
  cutCooldownMs: 30_000,
  /** What next_job tells an agent to wait when the parallelism limit is reached. */
  parallelWaitMs: 60_000,
} as const;

export type LisaPolicy = { readonly [K in keyof typeof LISA_POLICY]: number };

/**
 * What one request to LISA came to. `down`: no answer (timeout, connection error) or a
 * gateway error (502, 503, 504); LISA is treated as down. `busy`: 429 or another 5xx;
 * LISA answered but is overloaded. `rejected`: another 4xx, an answer about the request.
 */
export type Outcome =
  | { kind: "ok"; latencyMs: number }
  | { kind: "busy"; status: number }
  | { kind: "rejected"; status: number }
  | { kind: "down"; error: string };

export function classify(status: number): "ok" | "busy" | "rejected" | "down" {
  if (status >= 200 && status < 300) return "ok";
  if (status === 502 || status === 503 || status === 504) return "down";
  if (status === 429 || status >= 500) return "busy";
  return "rejected";
}

export type LisaState = "unknown" | "up" | "down";

export interface LisaSnapshot {
  state: LisaState;
  parallelism: { limit: number; max: number };
  medianLatencySeconds: number | null;
  samples: number;
  warmUp: { state: "pending" | "ok" | "failed"; latencySeconds: number | null; error: string | null } | null;
  outage: {
    forSeconds: number;
    checks: number;
    nextCheckInSeconds: number | null;
    lastError: string;
    stoppedRun: boolean;
  } | null;
  calls: { total: number; ok: number; busy: number; rejected: number; failed: number; fallbacks: number };
  /** The model chains (#83): which model text and image calls go to now. */
  models: { text: ChainView; vision: ChainView } | null;
}

export interface ControllerOptions {
  clock: Clock;
  /** Sends one small request to LISA (the warm-up and the checks while down). */
  probe: () => Promise<Outcome>;
  policy?: Partial<LisaPolicy>;
  /** Called once per outage when it passes the outage limit. */
  onOutageLimit?: (snapshot: LisaSnapshot) => void;
  /** The model chains' state, for the snapshot. */
  models?: () => { text: ChainView; vision: ChainView };
}

interface Outage {
  since: number;
  checks: number;
  attempt: number;
  nextCheckAt: number | null;
  lastError: string;
  limitReached: boolean;
}

export class LisaController {
  readonly policy: LisaPolicy;
  readonly #clock: Clock;
  readonly #probe: () => Promise<Outcome>;
  readonly #onOutageLimit: (snapshot: LisaSnapshot) => void;
  readonly #models: (() => { text: ChainView; vision: ChainView }) | null;

  #state: LisaState = "unknown";
  #limit: number;
  #samples: number[] = [];
  #lastCut: number | null = null;
  #outage: Outage | null = null;
  /** Bumped whenever an outage starts or ends, so a stale check loop stops. */
  #generation = 0;
  #waiters: (() => void)[] = [];
  #warmUp: LisaSnapshot["warmUp"] = null;
  #warming: Promise<void> | null = null;
  #calls = { total: 0, ok: 0, busy: 0, rejected: 0, failed: 0, fallbacks: 0 };

  constructor(options: ControllerOptions) {
    this.policy = { ...LISA_POLICY, ...options.policy };
    this.#clock = options.clock;
    this.#probe = options.probe;
    this.#onOutageLimit = options.onOutageLimit ?? (() => undefined);
    this.#models = options.models ?? null;
    this.#limit = this.policy.parallelMax;
  }

  get clock(): Clock {
    return this.#clock;
  }

  get state(): LisaState {
    return this.#state;
  }

  get limit(): number {
    return this.#limit;
  }

  /** Milliseconds until the next check while LISA is down, else null. */
  get nextCheckInMs(): number | null {
    const at = this.#outage?.nextCheckAt;
    return at == null ? null : Math.max(0, at - this.#clock.now());
  }

  /**
   * The warm-up request at the start (or resume) of a run. Parallelism starts again at
   * its maximum. When LISA is already down, the outage counts from now, so a resumed run
   * gets its full hour, and the warm-up is the first check.
   */
  warmUp(): Promise<void> {
    if (this.#warming) return this.#warming;
    this.#limit = this.policy.parallelMax;
    this.#samples = [];
    this.#lastCut = null;
    if (this.#outage) {
      this.#generation++;
      this.#outage = { ...this.#outage, since: this.#clock.now(), attempt: 0, nextCheckAt: null, limitReached: false };
    }
    this.#warmUp = { state: "pending", latencySeconds: null, error: null };
    const started = this.#clock.now();
    this.#warming = this.#probe()
      .then((outcome) => {
        this.#warmUp =
          outcome.kind === "down"
            ? { state: "failed", latencySeconds: null, error: outcome.error }
            : { state: "ok", latencySeconds: seconds(this.#clock.now() - started), error: null };
        if (outcome.kind === "down") this.#goDown(outcome.error, true);
        else this.#goUp();
      })
      .finally(() => {
        this.#warming = null;
      });
    return this.#warming;
  }

  /** Records a model call the proxy forwarded. */
  observe(outcome: Outcome): void {
    this.#calls.total++;
    switch (outcome.kind) {
      case "ok":
        this.#calls.ok++;
        this.#goUp();
        this.#sample(outcome.latencyMs);
        return;
      case "busy":
        this.#calls.busy++;
        if (this.#state === "unknown") this.#state = "up";
        this.#cut();
        return;
      case "rejected":
        this.#calls.rejected++;
        if (this.#state === "unknown") this.#state = "up";
        return;
      case "down":
        this.#calls.failed++;
        this.#cut();
        this.#goDown(outcome.error, false);
        return;
    }
  }

  /** Counts a call that was sent again to the vision model after an image error. */
  countFallback(): void {
    this.#calls.fallbacks++;
  }

  /** Resolves true as soon as LISA is not down, or false at `deadline` (clock time). */
  async waitUntilUp(deadline: number): Promise<boolean> {
    if (this.#state !== "down") return true;
    const remaining = deadline - this.#clock.now();
    if (remaining <= 0) return false;
    let release: () => void = () => undefined;
    const recovered = new Promise<boolean>((resolve) => {
      release = () => resolve(true);
      this.#waiters.push(release);
    });
    const timedOut = this.#clock.sleep(remaining).then(() => false);
    const up = await Promise.race([recovered, timedOut]);
    this.#waiters = this.#waiters.filter((w) => w !== release);
    return up || this.#state !== "down";
  }

  snapshot(): LisaSnapshot {
    const median = this.#samples.length > 0 ? medianOf(this.#samples) : null;
    const outage = this.#outage;
    const next = this.nextCheckInMs;
    return {
      state: this.#state,
      parallelism: { limit: this.#limit, max: this.policy.parallelMax },
      medianLatencySeconds: median === null ? null : seconds(median),
      samples: this.#samples.length,
      warmUp: this.#warmUp && { ...this.#warmUp },
      outage: outage && {
        forSeconds: seconds(this.#clock.now() - outage.since),
        checks: outage.checks,
        nextCheckInSeconds: next === null ? null : seconds(next),
        lastError: outage.lastError,
        stoppedRun: outage.limitReached,
      },
      calls: { ...this.#calls },
      models: this.#models ? this.#models() : null,
    };
  }

  #sample(latencyMs: number): void {
    this.#samples.push(latencyMs);
    if (this.#samples.length > this.policy.latencyWindow) this.#samples.shift();
    if (this.#samples.length < this.policy.latencySamples) return;
    if (medianOf(this.#samples) > this.policy.latencyLimitMs) {
      this.#setLimit(Math.floor(this.#limit / 2));
      this.#lastCut = this.#clock.now();
    } else if (this.#limit < this.policy.parallelMax) {
      this.#setLimit(this.#limit + 1);
    }
  }

  /** Halves parallelism for a 429 or 5xx, once per burst of errors. */
  #cut(): void {
    const now = this.#clock.now();
    if (this.#lastCut !== null && now - this.#lastCut < this.policy.cutCooldownMs) return;
    this.#lastCut = now;
    this.#setLimit(Math.floor(this.#limit / 2));
  }

  #setLimit(limit: number): void {
    this.#limit = Math.min(this.policy.parallelMax, Math.max(this.policy.parallelMin, limit));
    this.#samples = [];
  }

  #goUp(): void {
    this.#state = "up";
    if (!this.#outage) return;
    this.#outage = null;
    this.#generation++;
    for (const release of this.#waiters.splice(0)) release();
  }

  /** `fresh` starts the outage clock again even when LISA was already down (a failed warm-up). */
  #goDown(error: string, fresh: boolean): void {
    this.#state = "down";
    if (this.#outage && !fresh) {
      this.#outage.lastError = error;
      return;
    }
    const now = this.#clock.now();
    this.#outage = this.#outage
      ? { ...this.#outage, lastError: error, since: now, attempt: 0, nextCheckAt: null, limitReached: false }
      : { since: now, checks: 0, attempt: 0, nextCheckAt: null, lastError: error, limitReached: false };
    const generation = ++this.#generation;
    void this.#checkLoop(generation);
  }

  /**
   * Checks LISA after 30 s, 60 s, 120 s ... (at most 10 min apart) until it answers. The
   * check that falls at the outage limit is made on time, and when it fails too the
   * outage limit is reported once; checks go on at 10-minute steps after that.
   */
  async #checkLoop(generation: number): Promise<void> {
    const p = this.policy;
    for (;;) {
      const outage = this.#outage;
      if (!outage || generation !== this.#generation) return;
      const now = this.#clock.now();
      let delay = Math.min(p.backoffBaseMs * 2 ** outage.attempt, p.backoffMaxMs);
      if (!outage.limitReached) delay = Math.min(delay, Math.max(0, outage.since + p.outageLimitMs - now));
      outage.nextCheckAt = now + delay;
      await this.#clock.sleep(delay);
      if (generation !== this.#generation) return;
      outage.checks++;
      outage.attempt++;
      const outcome = await this.#probe();
      if (generation !== this.#generation) return;
      if (outcome.kind !== "down") {
        this.#goUp();
        return;
      }
      outage.lastError = outcome.error;
      if (!outage.limitReached && this.#clock.now() - outage.since >= p.outageLimitMs) {
        outage.limitReached = true;
        this.#onOutageLimit(this.snapshot());
      }
    }
  }
}

function medianOf(values: readonly number[]): number {
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1 ? (sorted[mid] as number) : ((sorted[mid - 1] as number) + (sorted[mid] as number)) / 2;
}

function seconds(ms: number): number {
  return Math.round(ms) / 1000;
}
