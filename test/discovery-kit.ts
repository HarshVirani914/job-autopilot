// Shared setup for the discovery tests: a fixture board server, the pipeline server with the test
// profile, search config and tracker, and short ways to call its tools.

import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { cpSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { JOB_STATES } from "../src/pipeline/states.ts";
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
  postedAt: string | null;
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
  discovered: { system: string; board: string }[];
  rejected: { entry: string; reason: string }[];
  error: string | null;
}

export const PROFILE = new URL("./fixtures/profile.yml", import.meta.url).pathname;
export const SEARCH = new URL("./fixtures/search.yml", import.meta.url).pathname;
export const TRACKER = new URL("./fixtures/tracker.yml", import.meta.url).pathname;
export const SEEDS = new URL("./fixtures/registry/seeds/", import.meta.url).pathname;
export const COMPANIES = new URL("./fixtures/registry/companies.yml", import.meta.url).pathname;
// Sunday 15 November 2026: the earliest start is 29 November (14 days' notice,
// before the cutoff day 21), and enrolment ends 31 May 2027.
export const NOW = "2026-11-15T20:00:00.000Z";

export const SYSTEMS = [
  "greenhouse",
  "lever",
  "ashby",
  "smartrecruiters",
  "workday",
  "personio",
  "recruitee",
  "join",
  "workable",
  "softgarden",
  "dvinci",
  "bundesagentur",
] as const;
export type System = (typeof SYSTEMS)[number];

/** The job id: a hash of the source and the source's own posting id (Greenhouse). */
export function expectedId(sourceId: string): string {
  return idIn("greenhouse", sourceId);
}

/** The job id for a posting of any system. */
export function idIn(system: System, sourceId: string): string {
  return `job-${createHash("sha256").update(`${system}:${sourceId}`).digest("hex").slice(0, 20)}`;
}

/** The environment variable that points each system's adapter at its fixture server. */
const API_ENV: Record<System, [string, string]> = {
  greenhouse: ["AUTOPILOT_GREENHOUSE_API", "/v1"],
  lever: ["AUTOPILOT_LEVER_API", ""],
  ashby: ["AUTOPILOT_ASHBY_API", ""],
  smartrecruiters: ["AUTOPILOT_SMARTRECRUITERS_API", ""],
  workday: ["AUTOPILOT_WORKDAY_API", ""],
  // Each account of these has a host of its own; the fixture server takes it as a path.
  personio: ["AUTOPILOT_PERSONIO_API", "/tenant/{board}"],
  recruitee: ["AUTOPILOT_RECRUITEE_API", "/tenant/{board}"],
  softgarden: ["AUTOPILOT_SOFTGARDEN_API", "/tenant/{board}"],
  dvinci: ["AUTOPILOT_DVINCI_API", "/tenant/{board}"],
  join: ["AUTOPILOT_JOIN_API", ""],
  workable: ["AUTOPILOT_WORKABLE_API", ""],
  bundesagentur: ["AUTOPILOT_BUNDESAGENTUR_API", ""],
};

export class DiscoveryKit {
  /** One fixture server per system, so each system has a host of its own. */
  readonly servers = Object.fromEntries(SYSTEMS.map((s) => [s, new FixtureServer()])) as Record<System, FixtureServer>;
  /** The Greenhouse fixture server. */
  readonly fixtures = this.servers.greenhouse;
  readonly #apis: Record<string, string> = {};
  #h: PipelineHarness | undefined;
  readonly #dirs: string[] = [];

  async before(): Promise<void> {
    for (const system of SYSTEMS) {
      const [name, path] = API_ENV[system];
      this.#apis[name] = `${await this.servers[system].start()}${path}`;
    }
  }

  async after(): Promise<void> {
    for (const server of Object.values(this.servers)) await server.stop();
  }

  async afterEach(): Promise<void> {
    for (const server of Object.values(this.servers)) server.reset();
    await this.#h?.dispose();
    this.#h = undefined;
    for (const dir of this.#dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
  }

  /** The AUTOPILOT_*_API variables that point every adapter at its fixture server. */
  get apiEnv(): Record<string, string> {
    return { ...this.#apis };
  }

  /** The user data directory of the running server, where its settings are. */
  dataDir = "";

  get h(): PipelineHarness {
    if (!this.#h) throw new Error("Call startServer() first.");
    return this.#h;
  }

  /** `transport: "http"` serves the pipeline over Streamable HTTP, as Hermes reaches it. */
  async startServer(env: Record<string, string> = {}, options: { transport?: "stdio" | "http" } = {}): Promise<void> {
    // The user data directory holds the old-format tracker.yml of the fixture: the first open of the
    // tracker imports it into otium.db (the tracker has no tool that adds rows without a run).
    const data = mkdtempSync(join(tmpdir(), "autopilot-discovery-data-"));
    this.#dirs.push(data);
    this.dataDir = data;
    mkdirSync(join(data, "applications"));
    cpSync(TRACKER, join(data, "applications", "tracker.yml"));
    this.#h = new PipelineHarness({
      AUTOPILOT_PROFILE: PROFILE,
      AUTOPILOT_SEARCH: SEARCH,
      AUTOPILOT_DATA: data,
      AUTOPILOT_REGISTRY_SEEDS: SEEDS,
      AUTOPILOT_COMPANIES: COMPANIES,
      ...this.#apis,
      AUTOPILOT_NOW: NOW,
      ...env,
    }, options);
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
    return this.discoverFrom(...boards.map((board) => ({ system: "greenhouse" as const, board })));
  }

  async discoverFrom(...sources: { system: System; board: string; company?: string }[]): Promise<BoardView[]> {
    const data = await this.ok("run_discovery", { sources });
    return data["boards"] as BoardView[];
  }

  async jobs(): Promise<Map<string, JobView>> {
    // Every job with its whole record: a bare get_status lists only short lines, without the filtered ones.
    const data = await this.ok("get_status", { states: [...JOB_STATES], detail: true });
    return new Map((data["jobs"] as JobView[]).map((j) => [j.id, j]));
  }

  async job(sourceId: string, system: System = "greenhouse"): Promise<JobView> {
    const job = (await this.jobs()).get(idIn(system, sourceId));
    assert.ok(job, `job for posting ${sourceId} is not in the run`);
    return job;
  }
}
