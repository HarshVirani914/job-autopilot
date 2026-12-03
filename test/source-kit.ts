// Reads boards the way a run's sourcing does (the core's sources, its read context and the
// dealbreaker filters) against fixture board servers, keeping what was read so a later read can
// reuse it. No store, run or server is involved.

import assert from "node:assert/strict";

import { boardSource } from "../src/core/sources/board.ts";
import { readContext } from "../src/core/sourcing.ts";
import { rejectionReason } from "../src/discovery/filters.ts";
import { apisFromEnv, boardHost } from "../src/discovery/adapters.ts";
import { HostLimiter } from "../src/discovery/limiter.ts";
import { loadLogistics } from "../src/discovery/logistics.ts";
import { fetchInParallel } from "../src/discovery/parallel.ts";
import type { Posting } from "../src/discovery/posting.ts";
import { loadSearch, type SearchConfig } from "../src/discovery/search.ts";
import { API_ENV, idIn, NOW, PROFILE, SEARCH, SYSTEMS, type System } from "./fixture-boards.ts";
import { FixtureServer } from "./fixture-server.ts";

export interface BoardView {
  system: System;
  board: string;
  found: number;
  /** Postings read before whose content is different now. */
  changed: number;
  rejected: { entry: string; reason: string }[];
  error: string | null;
}

/** A posting as it was read, with why a run would not take it on. */
export type JobView = Posting & { state: "discovered" | "filtered"; reason: string | null; sourceId: string };

interface Asked {
  system: System;
  board: string;
  company?: string;
}

export class SourceKit {
  /** One fixture server per system, so each system has a host of its own. */
  readonly servers = Object.fromEntries(SYSTEMS.map((s) => [s, new FixtureServer()])) as Record<System, FixtureServer>;
  /** The Greenhouse fixture server. */
  readonly fixtures = this.servers.greenhouse;
  readonly #env: Record<string, string> = {};
  readonly #jobs = new Map<string, Posting>();
  #search: SearchConfig | undefined;
  #limiter: HostLimiter | undefined;
  #now = new Date(NOW);

  /** The AUTOPILOT_*_API variables that point every adapter at its fixture server. */
  get apiEnv(): Record<string, string> {
    return { ...this.#env };
  }

  async before(): Promise<void> {
    for (const system of SYSTEMS) {
      const [name, path] = API_ENV[system];
      this.#env[name] = `${await this.servers[system].start()}${path}`;
    }
  }

  async after(): Promise<void> {
    for (const server of Object.values(this.servers)) await server.stop();
  }

  afterEach(): void {
    for (const server of Object.values(this.servers)) server.reset();
    this.#jobs.clear();
    this.#limiter = undefined;
  }

  /** Begins a run: every host is open again. `search` is a search.yml other than the test one. */
  startRun(options: { search?: string; now?: string } = {}): void {
    this.#search = loadSearch(options.search ?? SEARCH);
    this.#limiter = new HostLimiter(this.#search.limits);
    this.#now = new Date(options.now ?? NOW);
  }

  async discover(...boards: string[]): Promise<BoardView[]> {
    return this.discoverFrom(...boards.map((board) => ({ system: "greenhouse" as const, board })));
  }

  /** Reads the sources, hosts at once and one host's boards in turn; reports keep the order asked for. */
  async discoverFrom(...asked: Asked[]): Promise<BoardView[]> {
    const search = this.#search;
    const limiter = this.#limiter;
    assert.ok(search && limiter, "call startRun() first");
    const apis = apisFromEnv(this.#env);
    const context = readContext(search, limiter, apis, this.#now, (id) => this.#jobs.get(id));
    const host = (a: Asked): string => {
      try {
        return boardHost(a.system, a.board, apis);
      } catch {
        return a.board;
      }
    };
    const { results } = fetchInParallel(asked, 8, host, async (a) => ({ asked: a, read: await boardSource(a).read(context) }));
    return Promise.all(
      results.map(async (result) => {
        const { asked: a, read } = await result;
        let changed = 0;
        for (const p of read.postings) {
          const before = this.#jobs.get(p.id);
          if (before && before.contentHash !== p.contentHash) changed++;
          this.#jobs.set(p.id, { ...p, firstSeen: before?.firstSeen ?? this.#now.toISOString(), lastSeen: this.#now.toISOString(), mergeKey: "", canonicalId: null, removedAt: null });
        }
        return { system: a.system, board: read.board, found: read.postings.length, changed, rejected: read.rejected, error: read.error };
      }),
    );
  }

  jobs(): Map<string, JobView> {
    const search = this.#search;
    assert.ok(search, "call startRun() first");
    const logistics = loadLogistics(PROFILE);
    return new Map(
      [...this.#jobs].map(([id, p]) => {
        const reason = rejectionReason(p, logistics, search, this.#now);
        return [id, { ...p, state: reason === null ? "discovered" : "filtered", reason }];
      }),
    );
  }

  job(sourceId: string, system: System = "greenhouse"): JobView {
    const job = this.jobs().get(idIn(system, sourceId));
    assert.ok(job, `posting ${sourceId} was not read`);
    return job;
  }
}
