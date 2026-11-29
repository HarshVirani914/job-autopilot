// The board registry: which job boards Otium reads, where each came from, and how healthy it is.
// RunStore delegates its registry methods here.

import {
  boardKey,
  REGISTRY_SOURCES,
  type BoardRef,
  type BoardStatus,
  type BoardSystem,
  type RegistrySource,
} from "../../discovery/registry.ts";
import type { StoreCore } from "./core.ts";
import { type RegistryRow } from "./rows.ts";
import type { BoardCheck, RegistryEntry, RegistryFilter } from "./types.ts";

/** The board registry: entries, their sources and their health. */
export class RegistryStore {
  readonly core: StoreCore;

  constructor(core: StoreCore) {
    this.core = core;
  }

  /**
   * Makes `entries` the registry's entries from `source`: each is added (or gains the
   * source), and entries the source no longer lists lose it. An entry left with no
   * source is removed. Status and misses are kept for entries that stay.
   */
  syncRegistrySource(
    source: RegistrySource,
    entries: BoardRef[],
  ): { entries: number; added: number; dropped: number } {
    return this.core.transaction(() => {
      const ts = this.core.timestamp();
      const before = new Set(
        (
          this.core.db
            .prepare("SELECT key FROM registry_sources WHERE source = ?")
            .all(source) as unknown as { key: string }[]
        ).map((r) => r.key),
      );
      const insertEntry = this.core.db.prepare(
        "INSERT INTO registry (key, system, board, added_at) VALUES (?, ?, ?, ?) ON CONFLICT (key) DO NOTHING",
      );
      const upsertSource = this.core.db.prepare(
        `INSERT INTO registry_sources (key, source, company, added_at) VALUES (?, ?, ?, ?)
         ON CONFLICT (key, source) DO UPDATE SET company = excluded.company`,
      );
      const listed = new Set<string>();
      let added = 0;
      for (const e of entries) {
        const key = boardKey(e.system, e.board);
        if (listed.has(key)) continue;
        listed.add(key);
        insertEntry.run(key, e.system, e.board, ts);
        upsertSource.run(key, source, e.company, ts);
        if (!before.has(key)) added++;
      }
      const drop = this.core.db.prepare(
        "DELETE FROM registry_sources WHERE key = ? AND source = ?",
      );
      let dropped = 0;
      for (const key of before) {
        if (listed.has(key)) continue;
        drop.run(key, source);
        dropped++;
      }
      this.core.db.exec(
        "DELETE FROM registry WHERE key NOT IN (SELECT key FROM registry_sources)",
      );
      return { entries: listed.size, added, dropped };
    });
  }

  /**
   * Records a board seen in a posting's apply URL with source `discovered`. Returns
   * true when the board gained the source (it was new, or listed only by others).
   */
  addDiscoveredBoard(entry: BoardRef, postingId: string): boolean {
    const key = boardKey(entry.system, entry.board);
    const ts = this.core.timestamp();
    return this.core.transaction(() => {
      this.core.db
        .prepare(
          "INSERT INTO registry (key, system, board, added_at) VALUES (?, ?, ?, ?) ON CONFLICT (key) DO NOTHING",
        )
        .run(key, entry.system, entry.board, ts);
      const res = this.core.db
        .prepare(
          `INSERT INTO registry_sources (key, source, company, posting_id, added_at) VALUES (?, 'discovered', ?, ?, ?)
           ON CONFLICT (key, source) DO NOTHING`,
        )
        .run(key, entry.company, postingId, ts);
      return Number(res.changes) > 0;
    });
  }

  /**
   * Records a read of a registry board. A board that answers is live (and misses
   * reset); one not found is dead, with one more miss when its last miss was on
   * another day, and pruned at `pruneAfter` misses. A read that failed otherwise (a
   * bot wall, a timeout) keeps the status. Returns the entry, or undefined when the
   * board is not in the registry.
   */
  recordBoardCheck(
    system: BoardSystem,
    board: string,
    check: BoardCheck,
    pruneAfter: number,
  ): RegistryEntry | undefined {
    const key = boardKey(system, board);
    const row = this.core.db
      .prepare("SELECT * FROM registry WHERE key = ?")
      .get(key) as RegistryRow | undefined;
    if (!row) return undefined;
    const ts = this.core.timestamp();
    if (check.kind === "live") {
      this.core.db
        .prepare(
          "UPDATE registry SET status = 'live', misses = 0, last_miss_on = NULL, checked_at = ?, last_error = NULL WHERE key = ?",
        )
        .run(ts, key);
    } else if (check.kind === "not-found") {
      const day = ts.slice(0, 10);
      const misses = row.last_miss_on === day ? row.misses : row.misses + 1;
      this.core.db
        .prepare(
          "UPDATE registry SET status = ?, misses = ?, last_miss_on = ?, checked_at = ?, last_error = ? WHERE key = ?",
        )
        .run(
          misses >= pruneAfter ? "pruned" : "dead",
          misses,
          day,
          ts,
          check.error,
          key,
        );
    } else {
      this.core.db
        .prepare(
          "UPDATE registry SET checked_at = ?, last_error = ? WHERE key = ?",
        )
        .run(ts, check.error, key);
    }
    return this.registryEntry(system, board);
  }

  registryEntry(system: BoardSystem, board: string): RegistryEntry | undefined {
    const row = this.core.db
      .prepare("SELECT * FROM registry WHERE key = ?")
      .get(boardKey(system, board)) as RegistryRow | undefined;
    return row && this.#toEntry(row);
  }

  /** Registry entries matching the filter, by system and board; `limit` caps how many. */
  registryEntries(filter: RegistryFilter = {}, limit = -1): RegistryEntry[] {
    const { sql, params } = registryWhere(filter);
    const rows = this.core.db
      .prepare(
        `SELECT * FROM registry r ${sql} ORDER BY r.system, r.key LIMIT ?`,
      )
      .all(...params, limit) as unknown as RegistryRow[];
    return rows.map((r) => this.#toEntry(r));
  }

  /** How many entries match the filter, per status and per source. */
  registryCounts(filter: RegistryFilter = {}): {
    total: number;
    status: Record<string, number>;
    source: Record<string, number>;
  } {
    const { sql, params } = registryWhere(filter);
    const byStatus = this.core.db
      .prepare(
        `SELECT r.status AS name, COUNT(*) AS n FROM registry r ${sql} GROUP BY r.status`,
      )
      .all(...params) as unknown as { name: string; n: number }[];
    const bySource = this.core.db
      .prepare(
        `SELECT s.source AS name, COUNT(*) AS n FROM registry r JOIN registry_sources s ON s.key = r.key ${sql} GROUP BY s.source`,
      )
      .all(...params) as unknown as { name: string; n: number }[];
    const status = Object.fromEntries(
      byStatus.map((r) => [r.name, Number(r.n)]),
    );
    return {
      total: Object.values(status).reduce((a, b) => a + b, 0),
      status,
      source: Object.fromEntries(bySource.map((r) => [r.name, Number(r.n)])),
    };
  }

  /** Entries due for validation: never read first, then longest since their last read. Pruned ones only on request. */
  registryDue(
    limit: number,
    filter: RegistryFilter,
    includePruned: boolean,
  ): RegistryEntry[] {
    const { sql, params } = registryWhere(filter);
    const pruned = includePruned
      ? ""
      : `${sql === "" ? "WHERE" : "AND"} r.status != 'pruned'`;
    const rows = this.core.db
      .prepare(
        `SELECT * FROM registry r ${sql} ${pruned} ORDER BY r.checked_at IS NOT NULL, r.checked_at, r.key LIMIT ?`,
      )
      .all(...params, limit) as unknown as RegistryRow[];
    return rows.map((r) => this.#toEntry(r));
  }

  #toEntry(r: RegistryRow): RegistryEntry {
    const rows = this.core.db
      .prepare(
        "SELECT source, company, posting_id FROM registry_sources WHERE key = ?",
      )
      .all(r.key) as unknown as {
      source: string;
      company: string | null;
      posting_id: string | null;
    }[];
    const ordered = [...rows].sort(
      (a, b) =>
        REGISTRY_SOURCES.indexOf(sourceOrder(a.source)) -
        REGISTRY_SOURCES.indexOf(sourceOrder(b.source)),
    );
    return {
      system: r.system as BoardSystem,
      board: r.board,
      company:
        COMPANY_ORDER.map(
          (s) => ordered.find((o) => o.source === s)?.company,
        ).find((c) => c) ?? null,
      sources: ordered.map((o) => o.source as RegistrySource),
      status: r.status as BoardStatus,
      misses: r.misses,
      checkedAt: r.checked_at,
      lastError: r.last_error,
      addedAt: r.added_at,
      discoveredFrom:
        rows.find((o) => o.source === "discovered")?.posting_id ?? null,
    };
  }
}

/** Whose company name wins when several sources name one: The user's own first. */
const COMPANY_ORDER: RegistrySource[] = [
  "manual",
  "work-in-germany",
  "ats-scrapers",
  "discovered",
];

function sourceOrder(source: string): RegistrySource {
  return (REGISTRY_SOURCES as readonly string[]).includes(source)
    ? (source as RegistrySource)
    : "discovered";
}

function registryWhere(filter: RegistryFilter): {
  sql: string;
  params: string[];
} {
  const clauses: string[] = [];
  const params: string[] = [];
  if (filter.system !== undefined) {
    clauses.push("r.system = ?");
    params.push(filter.system);
  }
  if (filter.status !== undefined) {
    clauses.push("r.status = ?");
    params.push(filter.status);
  }
  if (filter.source !== undefined) {
    clauses.push(
      "r.key IN (SELECT key FROM registry_sources WHERE source = ?)",
    );
    params.push(filter.source);
  }
  return {
    sql: clauses.length === 0 ? "" : `WHERE ${clauses.join(" AND ")}`,
    params,
  };
}