// Where a job found on a job board is applied to, as an agent followed it there: the system,
// the page and, when that is the board itself, the board whose cap holds it. Owns the route
// table and which postings need a route; deciding what a page is belongs to the applying rules.

import type { DatabaseSync } from "node:sqlite";

import { SITES, type Site } from "../pacing/config.ts";
import type { Posting } from "../discovery/posting.ts";
import { systemOf } from "./system.ts";

const LISTED: readonly string[] = [...SITES, "bundesagentur"];

/** Whether a posting only lists the job, so that where it is applied to has to be followed. */
export const needsRoute = (posting: Pick<Posting, "source">): boolean => LISTED.includes(posting.source);

export interface Route {
  system: string;
  url: string;
  /** The job board applied on, when the application is made on the board itself. */
  site: Site | null;
}

const numberOf = (jobId: string): number => Number(jobId.slice(4));

/** Where the job was found to be applied to; null before that. */
export function routeOf(db: DatabaseSync, jobId: string): Route | null {
  const row = db.prepare("SELECT system, url, site FROM core_routes WHERE job = ? AND url IS NOT NULL").get(numberOf(jobId)) as Route | undefined;
  return row ? { system: row.system, url: row.url, site: row.site } : null;
}

/** Counts one page looked at while following a job; returns the count. */
export function countRoutePage(db: DatabaseSync, jobId: string): number {
  const row = db
    .prepare("INSERT INTO core_routes (job, pages) VALUES (?, 1) ON CONFLICT (job) DO UPDATE SET pages = pages + 1 RETURNING pages")
    .get(numberOf(jobId)) as { pages: number };
  return row.pages;
}

/** Records where a job is applied to; its posting applies there from now on. */
export function keepRoute(db: DatabaseSync, jobId: string, route: Route): void {
  db.prepare(
    "INSERT INTO core_routes (job, system, url, site) VALUES (?, ?, ?, ?) ON CONFLICT (job) DO UPDATE SET system = excluded.system, url = excluded.url, site = excluded.site",
  ).run(numberOf(jobId), route.system, route.url, route.site);
  db.prepare("UPDATE core_postings SET posting = json_set(posting, '$.applyUrl', ?) WHERE job = ?").run(route.url, numberOf(jobId));
}

/** Another job still under way that is applied to on this page, if any: by its route, or by what its posting links to. */
export function appliedElsewhere(db: DatabaseSync, jobId: string, same: (page: { source: string; url: string }) => boolean): string | null {
  const rows = db
    .prepare(
      `SELECT j.number AS job, '' AS source, r.url AS url FROM core_routes r JOIN core_jobs j ON j.number = r.job
       WHERE r.url IS NOT NULL AND j.number <> ?1 AND j.state NOT IN ('skipped', 'closed')
       UNION ALL
       SELECT j.number, json_extract(p.posting, '$.source'), json_extract(p.posting, '$.applyUrl') FROM core_postings p JOIN core_jobs j ON j.number = p.job
       WHERE j.number <> ?1 AND j.state NOT IN ('skipped', 'closed')`,
    )
    .all(numberOf(jobId)) as { job: number; source: string; url: string }[];
  const twin = rows.find(same);
  return twin ? `job-${twin.job}` : null;
}

/** Replaces the board's description of a job with the employer's own. */
export function keepDescription(db: DatabaseSync, jobId: string, description: string): void {
  db.prepare("UPDATE core_postings SET posting = json_set(posting, '$.description', ?) WHERE job = ?").run(description, numberOf(jobId));
}

/** The system a job is applied on: its route's, else what its posting says. */
export const systemFor = (db: DatabaseSync, runbooksDir: string, jobId: string, posting: Pick<Posting, "source" | "applyUrl">): string =>
  routeOf(db, jobId)?.system ?? systemOf(runbooksDir, posting.source, posting.applyUrl);
