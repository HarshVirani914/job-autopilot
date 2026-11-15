// Shared setup for the discovery tests: a fixture board server, the pipeline server
// with the test profile, search config and tracker, and short ways to call its tools.

import assert from "node:assert/strict";
import { createHash } from "node:crypto";

import { FixtureServer } from "./fixture-server.ts";
import { PipelineHarness } from "./harness.ts";

export interface JobView {
  id: string;
  state: string;
  reason: string | null;
  title: string | null;
  company: string | null;
  location: string | null;
  firstSeen: string | null;
  lastSeen: string | null;
  change: "new" | "changed" | "unchanged" | null;
  score: number | null;
  scoreBreakdown: {
    total: number;
    mustHaves: { score: number; weight: number; covered: string[]; missing: string[] };
    roleType: { score: number; weight: number; type: string; tier: string };
    freshness: { score: number; weight: number; ageDays: number };
    angle: { score: number; weight: number; angle: string | null; keywords: string[] };
    german: { level: string | null; confidence: number; required: boolean; evidence: string | null };
  } | null;
  sources: { id: string; source: string; board: string; sourceId: string; applyUrl: string; removed: boolean }[];
}

export interface BoardView {
  system: string;
  board: string;
  found: number;
  added: number;
  changed: number;
  merged: number;
  tracked: number;
  filtered: number;
  removed: string[];
  rejected: { entry: string; reason: string }[];
  error: string | null;
}

export const PROFILE = new URL("./fixtures/profile.yml", import.meta.url).pathname;
export const SEARCH = new URL("./fixtures/search.yml", import.meta.url).pathname;
export const TRACKER = new URL("./fixtures/tracker.yml", import.meta.url).pathname;
// Sunday 15 November 2026: the earliest start is 29 November (14 days' notice,
// before the cutoff day 21), and enrolment ends 31 May 2027.
export const NOW = "2026-11-15T20:00:00.000Z";

/** The id the spec defines: a hash of the source and the source's own posting id. */
export function expectedId(sourceId: string): string {
  return `job-${createHash("sha256").update(`greenhouse:${sourceId}`).digest("hex").slice(0, 20)}`;
}

export class DiscoveryKit {
  readonly fixtures = new FixtureServer();
  #api = "";
  #h: PipelineHarness | undefined;

  async before(): Promise<void> {
    this.#api = await this.fixtures.start();
  }

  async after(): Promise<void> {
    await this.fixtures.stop();
  }

  async afterEach(): Promise<void> {
    this.fixtures.reset();
    await this.#h?.dispose();
    this.#h = undefined;
  }

  get h(): PipelineHarness {
    if (!this.#h) throw new Error("Call startServer() first.");
    return this.#h;
  }

  async startServer(env: Record<string, string> = {}): Promise<void> {
    this.#h = new PipelineHarness({
      AUTOPILOT_PROFILE: PROFILE,
      AUTOPILOT_SEARCH: SEARCH,
      AUTOPILOT_TRACKER: TRACKER,
      AUTOPILOT_GREENHOUSE_API: this.#api,
      AUTOPILOT_NOW: NOW,
      ...env,
    });
    await this.#h.start();
  }

  /** Restarts the server on the same state database with a later clock. */
  async restartAt(now: string): Promise<void> {
    this.h.env = { ...this.h.env, AUTOPILOT_NOW: now };
    await this.h.restart();
  }

  async ok(name: string, args: Record<string, unknown> = {}): Promise<Record<string, unknown>> {
    const res = await this.h.call(name, args);
    assert.equal(res.isError, false, res.text);
    return res.data;
  }

  async startInDiscovery(): Promise<void> {
    await this.ok("start_run");
    await this.ok("complete_phase", { phase: "warm-up" });
  }

  /** Completes the remaining phases, from discovery to reporting, so the run finishes. */
  async finishRun(): Promise<void> {
    for (const phase of ["discovery", "selection", "tailoring", "applying", "reporting"]) {
      await this.ok("complete_phase", { phase });
    }
  }

  async discover(...boards: string[]): Promise<BoardView[]> {
    const data = await this.ok("run_discovery", { sources: boards.map((board) => ({ system: "greenhouse", board })) });
    return data["boards"] as BoardView[];
  }

  async jobs(): Promise<Map<string, JobView>> {
    const data = await this.ok("get_status");
    return new Map((data["jobs"] as JobView[]).map((j) => [j.id, j]));
  }

  async job(sourceId: string): Promise<JobView> {
    const job = (await this.jobs()).get(expectedId(sourceId));
    assert.ok(job, `job for posting ${sourceId} is not in the run`);
    return job;
  }
}
