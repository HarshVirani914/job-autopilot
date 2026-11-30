// Per-site counters over the last 24 hours, pacing and site stops, kept in the run state database
// so every server process sharing it sees the same counts. A cap counts the actions of the last
// 24 hours, not a calendar day or a night, so a run that starts at any hour (or two runs a few
// hours apart) can never take more from a board than one day's cap. The tables are this module's
// own; it opens its own connection to the database.

import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { DatabaseSync } from "node:sqlite";

import type { PipelineConfig, Site, SiteAction, WarningKind } from "./config.ts";

/** A request the caps, pacing or a site stop do not allow; reported to the agent as a tool error. */
export class PacingError extends Error {}

export interface Budget {
  used: number;
  /** null: no cap. */
  cap: number | null;
  remaining: number | null;
  /** When the cap has room again (the oldest action that counts leaves the 24 hours); null while there is room. */
  freeAt: string | null;
}

/** How far back an action counts against a cap, and how long a site stays stopped. */
export const PERIOD_MS = 24 * 60 * 60 * 1000;

export interface SiteStop {
  kind: WarningKind;
  detail: string;
  at: string;
}

export interface SiteView {
  site: Site;
  /** The start of the 24 hours the budgets count. */
  since: string;
  /** Job-page views. */
  views: Budget;
  /** Search results pages, a budget of their own. */
  searchViews: Budget;
  applications: Budget;
  /** Set when the site was stopped in the last 24 hours; the first report is kept. */
  stopped: SiteStop | null;
  /** The earliest time the next action on the site is allowed by pacing; null when it is now. */
  nextAt: string | null;
  /** When the last action on the site was counted, however long ago, or null when never. */
  lastAt: string | null;
}

const SCHEMA = `
CREATE TABLE IF NOT EXISTS site_actions (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  site TEXT NOT NULL,
  action TEXT NOT NULL,
  at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS site_actions_at ON site_actions (site, action, at);
CREATE TABLE IF NOT EXISTS site_activity (
  site TEXT PRIMARY KEY,
  last_at TEXT NOT NULL,
  next_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS site_permits (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  site TEXT NOT NULL,
  action TEXT NOT NULL,
  at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS site_warnings (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  site TEXT NOT NULL,
  kind TEXT NOT NULL,
  detail TEXT NOT NULL,
  at TEXT NOT NULL
);
`;

const NOUN: Record<SiteAction, string> = { view: "job-page views", search: "search-page views", apply: "applications" };

/** How long a permit from use_site stays good for the page open it was asked for. */
export const PERMIT_SECONDS = 120;

export class SiteLimits {
  readonly #db: DatabaseSync;
  readonly #now: () => Date;
  readonly #random: () => number;

  /** `random` gives a number in [0, 1) that places each pacing gap between its bounds. */
  constructor(path: string, now: () => Date = () => new Date(), random: () => number = Math.random) {
    if (path !== ":memory:") mkdirSync(dirname(path), { recursive: true });
    this.#db = new DatabaseSync(path);
    this.#db.exec("PRAGMA busy_timeout = 10000; PRAGMA journal_mode = WAL; PRAGMA synchronous = FULL;");
    this.#db.exec(SCHEMA);
    this.#now = now;
    this.#random = random;
  }

  close(): void {
    this.#db.close();
  }

  /**
   * Counts one action on a site before the agent does it. Refused while the site is
   * stopped (a warning in the last 24 hours), once the cap for the action is reached over the
   * last 24 hours, or before the pacing gap since the last action on the site has passed.
   */
  use(config: PipelineConfig, site: Site, action: SiteAction): SiteView {
    return this.#transaction(() => {
      const now = this.#now();
      this.#prune(now);
      const stop = this.#stop(site, now);
      if (stop) {
        throw new PacingError(
          `${site} is stopped for 24 hours after a ${stop.kind} at ${stop.at} (${stop.detail}); it opens again at ${new Date(Date.parse(stop.at) + PERIOD_MS).toISOString()}.`,
        );
      }
      const cap = config.caps[site][action];
      const used = this.#count(site, action, now);
      if (cap === 0) {
        throw new PacingError(`${site} takes no ${NOUN[action]} (cap 0 in the pipeline config).`);
      }
      if (cap !== null && used >= cap) {
        throw new PacingError(
          `Cap reached for ${site}: ${used} of ${cap} ${NOUN[action]} used in the last 24 hours; room again at ${this.#freeAt(site, action, cap, now)}.`,
        );
      }
      const next = this.#nextAt(site);
      if (next !== undefined && next > now) {
        throw new PacingError(
          `Too soon on ${site}: wait ${Math.ceil((next.getTime() - now.getTime()) / 1000)} s more, until ${next.toISOString()} (a pacing gap drawn between ${config.minGapSeconds} and ${config.maxGapSeconds} s).`,
        );
      }
      this.#db.prepare("INSERT INTO site_actions (site, action, at) VALUES (?, ?, ?)").run(site, action, now.toISOString());
      this.#db
        .prepare(
          `INSERT INTO site_activity (site, last_at, next_at) VALUES (?, ?, ?)
           ON CONFLICT (site) DO UPDATE SET last_at = excluded.last_at, next_at = excluded.next_at`,
        )
        .run(site, now.toISOString(), new Date(now.getTime() + this.#gapMs(config)).toISOString());
      // A counted page open is a permit for exactly one navigation of that kind: the browser
      // proxy takes it when the agent opens the page, so no page is opened uncounted.
      if (action !== "apply") this.#db.prepare("INSERT INTO site_permits (site, action, at) VALUES (?, ?, ?)").run(site, action, now.toISOString());
      return this.#view(config, site, now);
    });
  }

  /**
   * Takes the oldest unused permit of `action` for the site (given by use_site within the
   * last PERMIT_SECONDS) for one page open; false when there is none. Older permits are
   * dropped.
   */
  takePermit(site: Site, action: Exclude<SiteAction, "apply">): boolean {
    return this.#transaction(() => {
      const now = this.#now();
      this.#db.prepare("DELETE FROM site_permits WHERE at < ?").run(new Date(now.getTime() - PERMIT_SECONDS * 1000).toISOString());
      const row = this.#db.prepare("SELECT id FROM site_permits WHERE site = ? AND action = ? ORDER BY id LIMIT 1").get(site, action) as { id: number } | undefined;
      if (row === undefined) return false;
      this.#db.prepare("DELETE FROM site_permits WHERE id = ?").run(row.id);
      return true;
    });
  }

  /** Stops a site for 24 hours. The first report is kept while it holds; later ones change nothing. */
  report(config: PipelineConfig, site: Site, kind: WarningKind, detail: string): { site: SiteView; first: boolean } {
    return this.#transaction(() => {
      const now = this.#now();
      const first = this.#stop(site, now) === undefined;
      if (first) this.#db.prepare("INSERT INTO site_warnings (site, kind, detail, at) VALUES (?, ?, ?, ?)").run(site, kind, detail, now.toISOString());
      return { site: this.#view(config, site, now), first };
    });
  }

  view(config: PipelineConfig, site: Site): SiteView {
    return this.#view(config, site, this.#now());
  }

  #view(config: PipelineConfig, site: Site, now: Date): SiteView {
    const budget = (action: SiteAction): Budget => {
      const used = this.#count(site, action, now);
      const cap = config.caps[site][action];
      return {
        used,
        cap,
        remaining: cap === null ? null : Math.max(0, cap - used),
        freeAt: cap !== null && cap > 0 && used >= cap ? this.#freeAt(site, action, cap, now) : null,
      };
    };
    const next = this.#nextAt(site);
    const last = this.#db.prepare("SELECT last_at FROM site_activity WHERE site = ?").get(site) as { last_at: string } | undefined;
    return {
      site,
      since: new Date(now.getTime() - PERIOD_MS).toISOString(),
      views: budget("view"),
      searchViews: budget("search"),
      applications: budget("apply"),
      stopped: this.#stop(site, now) ?? null,
      nextAt: next !== undefined && next > now ? next.toISOString() : null,
      lastAt: last?.last_at ?? null,
    };
  }

  #count(site: Site, action: SiteAction, now: Date): number {
    const row = this.#db
      .prepare("SELECT COUNT(*) AS n FROM site_actions WHERE site = ? AND action = ? AND at > ?")
      .get(site, action, new Date(now.getTime() - PERIOD_MS).toISOString()) as { n: number };
    return row.n;
  }

  /** When the cap has room again: the action that is the `cap`-th most recent leaves the 24 hours. */
  #freeAt(site: Site, action: SiteAction, cap: number, now: Date): string {
    const row = this.#db
      .prepare("SELECT at FROM site_actions WHERE site = ? AND action = ? AND at > ? ORDER BY at DESC LIMIT 1 OFFSET ?")
      .get(site, action, new Date(now.getTime() - PERIOD_MS).toISOString(), cap - 1) as { at: string } | undefined;
    return new Date((row ? Date.parse(row.at) : now.getTime()) + PERIOD_MS).toISOString();
  }

  /** Forgets what is older than two periods, so the tables do not grow for ever. */
  #prune(now: Date): void {
    const cutoff = new Date(now.getTime() - 2 * PERIOD_MS).toISOString();
    this.#db.prepare("DELETE FROM site_actions WHERE at < ?").run(cutoff);
    this.#db.prepare("DELETE FROM site_warnings WHERE at < ?").run(cutoff);
  }

  /** The next action time drawn when the last action was counted. */
  #nextAt(site: Site): Date | undefined {
    const row = this.#db.prepare("SELECT next_at FROM site_activity WHERE site = ?").get(site) as { next_at: string } | undefined;
    return row && new Date(row.next_at);
  }

  /** A random gap between the configured bounds, whole milliseconds. */
  #gapMs(config: PipelineConfig): number {
    const r = Math.min(Math.max(this.#random(), 0), 1);
    return Math.round((config.minGapSeconds + r * (config.maxGapSeconds - config.minGapSeconds)) * 1000);
  }

  /** The first warning still holding (within 24 hours), the one that stopped the site. */
  #stop(site: Site, now: Date): SiteStop | undefined {
    const row = this.#db
      .prepare("SELECT kind, detail, at FROM site_warnings WHERE site = ? AND at > ? ORDER BY at LIMIT 1")
      .get(site, new Date(now.getTime() - PERIOD_MS).toISOString()) as { kind: WarningKind; detail: string; at: string } | undefined;
    return row && { kind: row.kind, detail: row.detail, at: row.at };
  }

  /** Check and count in one write transaction, so two server processes never both take the last unit. */
  #transaction<T>(fn: () => T): T {
    this.#db.exec("BEGIN IMMEDIATE");
    try {
      const out = fn();
      this.#db.exec("COMMIT");
      return out;
    } catch (error) {
      this.#db.exec("ROLLBACK");
      throw error;
    }
  }
}
