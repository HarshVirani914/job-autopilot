// What a run read and when: sources read, jobs carried over from earlier runs, and discovery sessions.
// RunStore delegates here.

import { type DiscoverySession } from "./types.ts";
import type { StoreCore } from "./core.ts";

/** Records the sources and discovery reads of a run. */
export class DiscoveryLog {
  readonly core: StoreCore;

  constructor(core: StoreCore) {
    this.core = core;
  }

  /** Notes that discovery read a source in the run, and takes it off the carry-over list. */
  markSourceRead(runId: string, key: string): void {
    this.core.db
      .prepare(
        "INSERT OR IGNORE INTO discovery_reads (run_id, key, at) VALUES (?, ?, ?)",
      )
      .run(runId, key, this.core.timestamp());
    this.core.db.prepare("DELETE FROM discovery_carryover WHERE key = ?").run(key);
  }

  /** The sources discovery read in the run, by key. */
  sourcesRead(runId: string): Set<string> {
    const rows = this.core.db
      .prepare("SELECT key FROM discovery_reads WHERE run_id = ?")
      .all(runId) as unknown as { key: string }[];
    return new Set(rows.map((r) => r.key));
  }

  /**
   * Sources discovery did not read before its time budget ran out: the next run reads
   * them first. A source already on the list keeps its place.
   */
  carryOver(
    runId: string,
    sources: { key: string; system: string; board: string }[],
  ): void {
    const ts = this.core.timestamp();
    const top = (
      this.core.db
        .prepare("SELECT COALESCE(MAX(seq), 0) AS n FROM discovery_carryover")
        .get() as { n: number }
    ).n;
    const insert = this.core.db.prepare(
      "INSERT OR IGNORE INTO discovery_carryover (key, system, board, run_id, at, seq) VALUES (?, ?, ?, ?, ?, ?)",
    );
    for (const [i, s] of sources.entries())
      insert.run(s.key, s.system, s.board, runId, ts, top + i + 1);
  }

  /** The carried-over sources, oldest first. */
  carriedOver(): { key: string; system: string; board: string; at: string }[] {
    return this.core.db
      .prepare(
        "SELECT key, system, board, at FROM discovery_carryover ORDER BY seq",
      )
      .all() as unknown as {
      key: string;
      system: string;
      board: string;
      at: string;
    }[];
  }

  /** Opens a record of one discovery read (run_discovery or start_discovery) and returns its id. */
  startDiscoverySession(runId: string, sources: number): number {
    const res = this.core.db
      .prepare(
        "INSERT INTO discovery_sessions (run_id, started_at, sources) VALUES (?, ?, ?)",
      )
      .run(runId, this.core.timestamp(), sources);
    return Number(res.lastInsertRowid);
  }

  endDiscoverySession(
    id: number,
    end: { read: number; unread: number; outcome: string },
  ): void {
    this.core.db
      .prepare(
        "UPDATE discovery_sessions SET ended_at = ?, read = ?, unread = ?, outcome = ? WHERE seq = ?",
      )
      .run(this.core.timestamp(), end.read, end.unread, end.outcome, id);
  }

  discoverySessions(runId: string): DiscoverySession[] {
    const rows = this.core.db
      .prepare(
        "SELECT started_at, ended_at, sources, read, unread, outcome FROM discovery_sessions WHERE run_id = ? ORDER BY seq",
      )
      .all(runId) as unknown as {
      started_at: string;
      ended_at: string | null;
      sources: number;
      read: number;
      unread: number;
      outcome: string | null;
    }[];
    return rows.map((r) => ({
      startedAt: r.started_at,
      endedAt: r.ended_at,
      sources: r.sources,
      read: r.read,
      unread: r.unread,
      outcome: r.outcome,
    }));
  }
}