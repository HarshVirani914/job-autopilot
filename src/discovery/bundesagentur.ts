// Bundesagentur für Arbeit adapter: runs one Jobsuche search and normalises the
// postings it finds. Written from the OpenAPI description in bundesAPI/jobsuche-api;
// the API is unofficial and undocumented by the Bundesagentur, so any failure is
// reported as the search's error and never fails the run.
//
// The "board" is a search: `{keywords}` (all of Germany), `{keywords} @ {place}` or
// `{keywords} @ {place} +{radius}km`. A posting that allows home office is marked
// hybrid in its location.
//
// Every request sends the public client id as X-API-Key. The search,
// GET {api}/pc/v6/jobs?was&wo&umkreis&angebotsart=1;34&veroeffentlichtseit&page&size,
// pages from 1 by 100 up to maxErgebnisse, for jobs and internships published within
// the freshness window. When v6 fails, the search is read from v4
// (GET {api}/pc/v4/app/jobs, the older response shape), and the rest of the run's
// searches go straight to v4. Each posting's description comes from
// GET {api}/pc/v4/jobdetails/{base64(refnr)}, read only for postings whose title passes
// the search titles and exclusions (the others are filtered on their title anyway),
// and reused for details_max_age_days like SmartRecruiters and Workday details.

import { fetchDetails, reusableDetail } from "./details.ts";
import { normalised, stableId, type AdapterContext, type BoardResult, type NormalisedPosting } from "./posting.ts";
import { isoDate, joined, preview, text, withWorkMode } from "./text.ts";
import { errorMessage } from "../util/error.ts";
import { isRecord } from "../util/record.ts";

export const BUNDESAGENTUR_API = "https://rest.arbeitsagentur.de/jobboerse/jobsuche-service";
const HEADERS = { "x-api-key": "jobboerse-jobsuche" };
const PAGE = 100;
/** Jobs (1) and internships or trainee programmes (34); not apprenticeships or self-employment. */
const OFFER_TYPES = "1;34";
const JOB_PAGE = "https://www.arbeitsagentur.de/jobsuche/jobdetail/";

type Version = "v6" | "v4";
/** The fallback key under which a run remembers that v6 failed and v4 answered: later searches use v4. */
const V4_FALLBACK = "bundesagentur:v4";

export interface Search {
  keywords: string;
  place: string | null;
  radiusKm: number | null;
}

/** Reads a search written as `{keywords}[ @ {place}[ +{radius}km]]`. */
export function parseSearch(board: string): Search | null {
  const m = /^([^@+]+?)(?:\s+@\s+([^@+]+?)(?:\s+\+(\d+)\s*km)?)?$/iu.exec(board.trim());
  const keywords = m?.[1]?.trim();
  if (!m || !keywords) return null;
  return { keywords, place: m[2]?.trim() ?? null, radiusKm: m[3] === undefined ? null : Number(m[3]) };
}

/** Writes a search the way parseSearch reads it; no place searches all of Germany. */
export function searchBoard(keywords: string, place: string | null, radiusKm: number | null): string {
  if (place === null) return keywords;
  return radiusKm === null ? `${keywords} @ ${place}` : `${keywords} @ ${place} +${radiusKm}km`;
}

interface Listed {
  refnr: string;
  title: string;
  entry: Record<string, unknown>;
}

/** Runs the search written as the board. Any failure is reported in the result's error, never thrown. */
export async function fetchBundesagenturSearch(board: string, ctx: AdapterContext): Promise<BoardResult> {
  try {
    return await readSearch(board, ctx);
  } catch (error) {
    // Unofficial API: an unexpected answer must not fail the run.
    return { board, postings: [], rejected: [], error: `unexpected failure: ${errorMessage(error)}` };
  }
}

async function readSearch(board: string, ctx: AdapterContext): Promise<BoardResult> {
  const result: BoardResult = { board, postings: [], rejected: [], error: null };
  const search = parseSearch(board);
  if (search === null) {
    result.error = 'not a search: write "{keywords}" or "{keywords} @ {place} +{radius}km"';
    return result;
  }

  const listed: Listed[] = [];
  const seen = new Set<string>();
  let version: Version = ctx.limiter.fallbacks.has(V4_FALLBACK) ? "v4" : "v6";
  let v6Error: string | null = null;
  for (let page = 1; page <= ctx.search.maxPages; page++) {
    let res = await ctx.limiter.json(searchUrl(ctx, version, search, page), { headers: HEADERS });
    let list = res.ok ? listOf(res.body) : null;
    if (page === 1 && version === "v6" && (!res.ok || list === null)) {
      v6Error = res.ok ? "response has no result list" : res.error;
      version = "v4";
      res = await ctx.limiter.json(searchUrl(ctx, version, search, page), { headers: HEADERS });
      list = res.ok ? listOf(res.body) : null;
      if (list !== null) ctx.limiter.fallbacks.add(V4_FALLBACK);
    }
    if (!res.ok || list === null) {
      const failure = res.ok ? "response has no result list" : res.error;
      result.error = v6Error === null ? `${version} search: ${failure}` : `v6 search: ${v6Error}; v4 search: ${failure}`;
      break;
    }
    for (const entry of list.entries) {
      const item = readListed(entry);
      if ("reason" in item) {
        result.rejected.push(item);
      } else if (!seen.has(item.refnr)) {
        seen.add(item.refnr);
        listed.push(item);
      }
    }
    const read = (page - 1) * PAGE + list.entries.length;
    if (list.entries.length < PAGE || (list.total !== null && read >= list.total)) break;
    if (page === ctx.search.maxPages) {
      result.error = `incomplete: read ${read} of ${list.total ?? "more"} results (max_pages ${ctx.search.maxPages})`;
    }
  }

  // Details only for titles discovery would keep; the rest are filtered on the title.
  const ready = new Map<string, NormalisedPosting>();
  const toRead = listed.filter((item) => {
    if (!ctx.search.relevant(item.title)) {
      ready.set(item.refnr, posting(item, null, board));
      return false;
    }
    const reused = reusableDetail(ctx, stableId("bundesagentur", item.refnr), board, item.title);
    if (reused) ready.set(item.refnr, reused);
    return !reused;
  });
  const details = await fetchDetails(
    ctx.limiter,
    toRead,
    (item) => `${ctx.apis.bundesagentur}/pc/v4/jobdetails/${encodeURIComponent(Buffer.from(item.refnr).toString("base64"))}`,
    { headers: HEADERS },
  );
  for (const { item, detail } of details.read) {
    const p = posting(item, isRecord(detail) ? detail : null, board);
    ready.set(item.refnr, isRecord(detail) ? { ...p, detailReadAt: ctx.now.toISOString() } : p);
  }
  result.postings = listed.flatMap((item) => ready.get(item.refnr) ?? []);
  result.error ??= details.error === null ? null : `details: ${details.error}`;
  return result;
}

function searchUrl(ctx: AdapterContext, version: Version, search: Search, page: number): string {
  const q = new URLSearchParams({ was: search.keywords });
  if (search.place !== null) q.set("wo", search.place);
  if (search.place !== null && search.radiusKm !== null) q.set("umkreis", String(search.radiusKm));
  q.set("angebotsart", OFFER_TYPES);
  q.set("veroeffentlichtseit", String(ctx.search.publishedWithinDays));
  q.set("page", String(page));
  q.set("size", String(PAGE));
  const path = version === "v6" ? "/pc/v6/jobs" : "/pc/v4/app/jobs";
  // The API reads `;` as the separator of several values, so it stays unescaped; a
  // space is sent as %20, the way the bundesAPI examples send it.
  return `${ctx.apis.bundesagentur}${path}?${q.toString().replaceAll("%3B", ";").replaceAll("+", "%20")}`;
}

/**
 * The entries of a search page and the total the search found: `ergebnisliste` in
 * v6, `stellenangebote` in v4. v6 leaves the list out when it found nothing.
 */
function listOf(body: unknown): { entries: unknown[]; total: number | null } | null {
  if (!isRecord(body)) return null;
  const total = Number(body["maxErgebnisse"]);
  const known = Number.isFinite(total) ? total : null;
  for (const key of ["ergebnisliste", "stellenangebote"]) {
    if (Array.isArray(body[key])) return { entries: body[key] as unknown[], total: known };
  }
  return known === 0 ? { entries: [], total: 0 } : null;
}

function readListed(entry: unknown): Listed | { entry: string; reason: string } {
  if (!isRecord(entry)) return { entry: preview(entry), reason: "entry is not an object" };
  const refnr = text(entry["referenznummer"]) ?? text(entry["refnr"]);
  if (refnr === null) return { entry: preview(entry), reason: "missing referenznummer" };
  const title = text(entry["stellenangebotsTitel"]) ?? text(entry["titel"]);
  if (!title) return { entry: refnr, reason: "missing title" };
  return { refnr, title, entry };
}

/** The posting from its search entry, its detail's fields first when there is one. */
function posting(item: Listed, detail: Record<string, unknown> | null, board: string): NormalisedPosting {
  const field = (key: string): unknown => detail?.[key] ?? item.entry[key];
  const company = text(field("firma")) ?? text(field("arbeitgeber")) ?? "";
  const description = text(detail?.["stellenangebotsBeschreibung"]) ?? text(detail?.["stellenbeschreibung"]) ?? "";
  const homeOffice = field("homeofficemoeglich") === true;
  const external = text(field("externeUrl"));
  return normalised(
    "bundesagentur",
    item.refnr,
    board,
    { company, title: text(detail?.["stellenangebotsTitel"]) ?? item.title, location: withWorkMode((detail && location(detail)) || location(item.entry), homeOffice ? "hybrid" : null), description },
    (detail && postedAt(detail)) ?? postedAt(item.entry),
    external !== null && /^https?:\/\//i.test(external) ? external : `${JOB_PAGE}${encodeURIComponent(item.refnr)}`,
  );
}

/** "Ort, Region, Land" per place, places joined by "; ": `stellenlokationen` (v6) or `arbeitsort` (v4). */
function location(entry: Record<string, unknown>): string {
  const places = Array.isArray(entry["stellenlokationen"])
    ? (entry["stellenlokationen"] as unknown[]).map((l) => (isRecord(l) && isRecord(l["adresse"]) ? l["adresse"] : null))
    : [isRecord(entry["arbeitsort"]) ? entry["arbeitsort"] : null];
  const named = places
    .filter((a): a is Record<string, unknown> => a !== null)
    .map((a) => joined([text(a["ort"]), name(text(a["region"])), name(text(a["land"]))]))
    .filter((p) => p !== "");
  return [...new Set(named)].join("; ");
}

/** "BADEN_WUERTTEMBERG" as "Baden-Wuerttemberg", "DEUTSCHLAND" as "Deutschland"; mixed case is kept. */
function name(value: string | null): string | null {
  if (value === null || value !== value.toUpperCase()) return value;
  return value
    .toLowerCase()
    .replaceAll("_", "-")
    .replace(/(^|[\s-])(\p{L})/gu, (_, sep: string, letter: string) => sep + letter.toUpperCase());
}

/**
 * The latest publication date: employers re-publish a role that is still open, and the
 * search itself selects by it, so a role first published long ago but re-published
 * this month counts as fresh. The first publication is the fallback.
 */
function postedAt(entry: Record<string, unknown>): string | null {
  const current = isRecord(entry["veroeffentlichungszeitraum"]) ? entry["veroeffentlichungszeitraum"]["von"] : undefined;
  for (const value of [current, entry["aktuelleVeroeffentlichungsdatum"], entry["datumErsteVeroeffentlichung"], entry["ersteVeroeffentlichungsdatum"]]) {
    const iso = isoDate(value);
    if (iso !== null) return iso;
  }
  return null;
}
