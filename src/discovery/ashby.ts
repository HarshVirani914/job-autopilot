// Ashby adapter: fetches a public job board and normalises its postings.
// Ported to TypeScript from the Ashby scraper in kalil0321/ats-scrapers (MIT).
//
// GET {api}/posting-api/job-board/{slug}?includeCompensation=true needs no login and
// returns every job in one response (Ashby does not page). Postings with isListed
// false are hidden from the board and skipped. The upstream scraper falls back to the
// hosted board's embed view when the API answers 404; that fallback is not ported, so
// a board whose API is off reads as not found.

import { boardError, normalised, type AdapterContext, type BoardResult, type NormalisedPosting } from "./posting.ts";
import { htmlToText, idOf, isoDate, preview, text, withWorkMode } from "./text.ts";
import { isRecord } from "../util/record.ts";

export const ASHBY_API = "https://api.ashbyhq.com";

/** Reads the board's postings. A failed or partial read is reported in the result's error, not thrown. */
export async function fetchAshbyBoard(board: string, ctx: AdapterContext): Promise<BoardResult> {
  const result: BoardResult = { board, postings: [], rejected: [], error: null };
  const res = await ctx.limiter.json(`${ctx.apis.ashby}/posting-api/job-board/${encodeURIComponent(board)}?includeCompensation=true`);
  if (!res.ok) {
    result.error = boardError(res);
    return result;
  }
  if (!isRecord(res.body) || !Array.isArray(res.body["jobs"])) {
    result.error = "response has no jobs list";
    return result;
  }
  const seen = new Set<string>();
  for (const entry of res.body["jobs"] as unknown[]) {
    if (isRecord(entry) && entry["isListed"] === false) continue;
    const posting = normalise(entry, board);
    if ("reason" in posting) {
      result.rejected.push(posting);
      continue;
    }
    if (seen.has(posting.id)) continue;
    seen.add(posting.id);
    result.postings.push(posting);
  }
  return result;
}

function normalise(entry: unknown, board: string): NormalisedPosting | { entry: string; reason: string } {
  if (!isRecord(entry)) return { entry: preview(entry), reason: "entry is not an object" };
  const id = idOf(entry["id"]);
  if (id === null) return { entry: preview(entry), reason: "missing id" };
  const title = text(entry["title"]);
  if (!title) return { entry: id, reason: "missing title" };
  const applyUrl = text(entry["jobUrl"]) ?? text(entry["applyUrl"]);
  if (!applyUrl) return { entry: id, reason: "missing jobUrl" };

  const secondary = Array.isArray(entry["secondaryLocations"])
    ? entry["secondaryLocations"].map((l) => (isRecord(l) ? text(l["location"]) : null))
    : [];
  const places = [text(entry["location"]), ...secondary].filter((p): p is string => p !== null);
  const location = [...new Set(places)].join("; ");
  // isRemote is set only for fully remote roles; workplaceType fills the gap.
  const workplace = (text(entry["workplaceType"]) ?? "").toLowerCase().replace(/[-\s]/g, "");
  const mode = entry["isRemote"] === true || workplace === "remote" ? "remote" : workplace === "hybrid" ? "hybrid" : null;
  const html = text(entry["descriptionHtml"]);
  const description = html ? htmlToText(html) : (text(entry["descriptionPlain"]) ?? "");

  return normalised(
    "ashby",
    id,
    board,
    { company: board, title, location: withWorkMode(location, mode), description },
    isoDate(entry["publishedAt"]),
    applyUrl,
  );
}
