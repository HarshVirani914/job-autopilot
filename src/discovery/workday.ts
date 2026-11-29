// Workday CXS adapter: reads a Workday career site through the JSON API behind it
// and normalises its postings.
// Ported to TypeScript from the Workday scraper in kalil0321/ats-scrapers (MIT).
//
// A board is the career site URL, https://{company}.wdN.myworkdayjobs.com/{site}
// (a locale segment such as /en-US/ before the site is allowed). The search,
// POST https://{company}.wdN.myworkdayjobs.com/wday/cxs/{company}/{site}/jobs with
// { appliedFacets, limit, offset, searchText }, needs no login; it accepts at most 20
// per page and reports at most 2,000 jobs per search (a capped site reports exactly
// 2,000), past which it loops back to the first page. The adapter reads up to that
// cap and marks a capped site incomplete; the upstream scraper's split of large sites by facet is not ported.
// The search carries no description, so each posting's detail,
// GET .../wday/cxs/{company}/{site}{externalPath}, is read for the description, the
// locations behind "2 Locations" and the posting date. Only postings whose title passes
// the search titles and exclusions are read: on large tenants nearly all titles fail
// them, and the title filter would drop those postings whatever their detail says. The company is the tenant name
// from the URL: the detail's hiringOrganization is often a legal entity code
// ("2100 NVIDIA USA") that would keep the job from matching the tracker.
//
// A posting's id is the tenant host and its path. A requisition posted on several
// sites gets a counter on later paths (..._R123-1); the counter is removed when a
// bullet field shows the path ends with the requisition id, so the reposts are one
// posting.

import { fetchDetails, reusableDetail } from "./details.ts";
import { boardError, normalised, stableId, type AdapterContext, type BoardResult, type NormalisedPosting } from "./posting.ts";
import { htmlToText, isoDate, preview, text, withWorkMode } from "./text.ts";
import { isRecord } from "../util/record.ts";

const BOARD_URL = /^https:\/\/([a-z0-9-]+)\.(wd\d+)\.myworkdayjobs\.com\/(?:[a-z]{2}-[A-Z]{2}\/)?([^/?#]+)\/?(?:[?#].*)?$/i;
const PAGE = 20;
const SEARCH_CAP = 2_000;
const DAY_MS = 86_400_000;
const LOCATION_ROLLUP = /^\s*\d+\s+Locations?\s*$/i;

interface Listed {
  sourceId: string;
  externalPath: string;
  title: string;
  location: string;
  postedOn: string | null;
  remoteType: string | null;
}

/** Reads the board's postings. A failed or partial read is reported in the result's error, not thrown. */
export async function fetchWorkdayBoard(board: string, ctx: AdapterContext): Promise<BoardResult> {
  const result: BoardResult = { board, postings: [], rejected: [], error: null };
  const match = BOARD_URL.exec(board.trim());
  if (!match) {
    result.error = "board must be a careers URL like https://{company}.wdN.myworkdayjobs.com/{site}";
    return result;
  }
  const [, company = "", instance = "", site = ""] = match;
  const host = `${company}.${instance}.myworkdayjobs.com`.toLowerCase();
  const careers = `https://${host}/${site}`;
  const cxs = `${ctx.apis.workday ?? `https://${host}`}/wday/cxs/${company}/${site}`;

  /** The posting from its listing, completed by its detail when there is one. */
  const toPosting = (item: Listed, detail: Record<string, unknown> | null): NormalisedPosting => {
    const info = detail !== null && isRecord(detail["jobPostingInfo"]) ? detail["jobPostingInfo"] : {};
    const remote = workMode(text(info["remoteType"]) ?? item.remoteType);
    return normalised(
      "workday",
      item.sourceId,
      board,
      {
        company,
        title: item.title,
        location: withWorkMode(location(item.location, info), remote),
        description: htmlToText(text(info["jobDescription"]) ?? text(info["externalJobDescription"]) ?? ""),
      },
      isoDate(info["startDate"]) ?? postedOn(item.postedOn, ctx.now),
      text(info["externalUrl"]) ?? `${careers}${item.externalPath}`,
    );
  };

  const listed: Listed[] = [];
  const seen = new Set<string>();
  let total = 0;
  for (let offset = 0; offset < SEARCH_CAP; offset += PAGE) {
    const res = await ctx.limiter.json(`${cxs}/jobs`, {
      method: "POST",
      json: { appliedFacets: {}, limit: PAGE, offset, searchText: "" },
    });
    if (!res.ok) {
      result.error = boardError(res);
      return result;
    }
    if (!isRecord(res.body) || !Array.isArray(res.body["jobPostings"])) {
      result.error = "response has no jobPostings list";
      return result;
    }
    if (ctx.probe) return result;
    // Later pages may report a total of 0; the first page's total counts.
    if (offset === 0 && typeof res.body["total"] === "number") total = res.body["total"];
    const postings: unknown[] = res.body["jobPostings"];
    for (const entry of postings) {
      const item = readListed(entry, host);
      if ("reason" in item) {
        result.rejected.push(item);
      } else if (!seen.has(item.sourceId)) {
        seen.add(item.sourceId);
        listed.push(item);
      }
    }
    if (postings.length < PAGE || offset + PAGE >= total) break;
  }

  // Details only for titles discovery would keep: the title filters read the listing's
  // title alone, so a posting they drop is stored from its listing without a request.
  const ready = new Map<string, NormalisedPosting>();
  const toRead = listed.filter((item) => {
    if (!ctx.search.relevant(item.title)) {
      ready.set(item.sourceId, toPosting(item, null));
      return false;
    }
    const reused = reusableDetail(ctx, stableId("workday", item.sourceId), board, item.title);
    if (reused) ready.set(item.sourceId, reused);
    return !reused;
  });
  const details = await fetchDetails(ctx.limiter, toRead, (item) => `${cxs}${item.externalPath}`);
  for (const { item, detail } of details.read) {
    const posting = toPosting(item, isRecord(detail) ? detail : null);
    ready.set(item.sourceId, isRecord(detail) ? { ...posting, detailReadAt: ctx.now.toISOString() } : posting);
  }
  result.postings = listed.flatMap((item) => ready.get(item.sourceId) ?? []);
  result.error =
    details.error ??
    (total >= SEARCH_CAP ? `the site reports ${SEARCH_CAP} or more jobs, the most a Workday search returns; any beyond were not read` : null);
  return result;
}

function readListed(entry: unknown, host: string): Listed | { entry: string; reason: string } {
  if (!isRecord(entry)) return { entry: preview(entry), reason: "entry is not an object" };
  const externalPath = text(entry["externalPath"]);
  if (!externalPath || !externalPath.startsWith("/job/")) return { entry: preview(entry), reason: "missing externalPath" };
  const title = text(entry["title"]);
  if (!title) return { entry: externalPath, reason: "missing title" };
  return {
    sourceId: `${host}${canonicalPath(externalPath, entry["bulletFields"])}`,
    externalPath,
    title,
    location: text(entry["locationsText"]) ?? "",
    postedOn: text(entry["postedOn"]),
    remoteType: text(entry["remoteType"]),
  };
}

/**
 * The path without a repost counter. Workday ends a path with {title}_{requisition};
 * a requisition posted again gets _{requisition}-N. The counter is removed only when
 * a bullet field is the requisition id the path ends with, since an id such as
 * R-2026-12 can end in a dash and digits of its own.
 */
function canonicalPath(externalPath: string, bulletFields: unknown): string {
  const path = externalPath.replace(/\/+$/, "");
  if (!Array.isArray(bulletFields)) return path;
  const last = (path.split("/").pop() ?? "").toLowerCase();
  let counted: string | null = null;
  for (const value of bulletFields) {
    const id = text(value);
    if (!id || id.length > 64 || !/\d/.test(id) || !/^[A-Za-z0-9._-]+$/.test(id)) continue;
    const marker = id.toLowerCase();
    if (last.endsWith(`_${marker}`)) return path;
    if (new RegExp(`_${marker.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}-\\d{1,3}$`).test(last)) {
      counted = counted === null || id.length > counted.length ? id : counted;
    }
  }
  return counted === null ? path : path.replace(/-\d{1,3}$/, "");
}

/** The listing's place, or the detail's places when the listing says only "N Locations". */
function location(listed: string, info: Record<string, unknown>): string {
  if (listed !== "" && !LOCATION_ROLLUP.test(listed)) return listed;
  const extra = Array.isArray(info["additionalLocations"]) ? info["additionalLocations"].map(text) : [];
  const places = [text(info["location"]), ...extra].filter((p): p is string => p !== null);
  return places.length > 0 ? [...new Set(places)].join(" | ") : listed;
}

function workMode(remoteType: string | null): "remote" | "hybrid" | null {
  const value = remoteType?.toLowerCase() ?? "";
  if (value.includes("hybrid")) return "hybrid";
  if (value.includes("remote") || value.includes("home")) return "remote";
  return null;
}

/** "Posted Today", "Posted Yesterday", "Posted 5 Days Ago", "Posted 30+ Days Ago" as a date. */
function postedOn(value: string | null, now: Date): string | null {
  if (value === null) return null;
  const days = /today/i.test(value) ? 0 : /yesterday/i.test(value) ? 1 : Number(/(\d+)\+?\s*days?\s+ago/i.exec(value)?.[1] ?? NaN);
  if (!Number.isFinite(days)) return null;
  const day = new Date(now.getTime() - days * DAY_MS);
  return new Date(Date.UTC(day.getUTCFullYear(), day.getUTCMonth(), day.getUTCDate())).toISOString();
}
