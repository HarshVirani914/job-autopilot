// Greenhouse adapter: fetches a public job board and normalises its postings.
// Ported to TypeScript from the Greenhouse scraper in kalil0321/ats-scrapers (MIT).
//
// The public board API (GET /v1/boards/{board}/jobs?content=true) needs no login.
// Today it returns every job in one response with meta.total; the adapter still
// follows `page` while the board reports more jobs than it has received, and stops
// as soon as a page brings nothing new, so a board that starts paging is covered.

import { boardError, normalised, type AdapterContext, type BoardResult, type NormalisedPosting } from "./posting.ts";
import { htmlToText, idOf, isoDate, preview, text } from "./text.ts";
import { isRecord } from "../util/record.ts";

export { htmlToText } from "./text.ts";

export const GREENHOUSE_API = "https://boards-api.greenhouse.io/v1";
const MAX_PAGES = 20;

/** Reads the board's postings. A failed or partial read is reported in the result's error, not thrown. */
export async function fetchGreenhouseBoard(board: string, ctx: AdapterContext): Promise<BoardResult> {
  const result: BoardResult = { board, postings: [], rejected: [], error: null };
  const seen = new Set<string>();

  for (let page = 1; page <= MAX_PAGES; page++) {
    const url = `${ctx.apis.greenhouse}/boards/${encodeURIComponent(board)}/jobs?content=true${page > 1 ? `&page=${page}` : ""}`;
    const res = await ctx.limiter.json(url);
    if (!res.ok) {
      result.error = boardError(res);
      return result;
    }
    const body = res.body;
    if (!isRecord(body) || !Array.isArray(body["jobs"])) {
      result.error = "response has no jobs list";
      return result;
    }
    const jobs: unknown[] = body["jobs"];
    let added = 0;
    for (const entry of jobs) {
      const parsed = normaliseJob(entry, board);
      if ("reason" in parsed) {
        result.rejected.push(parsed);
        continue;
      }
      if (seen.has(parsed.id)) continue;
      seen.add(parsed.id);
      result.postings.push(parsed);
      added++;
    }

    const meta = body["meta"];
    const total = isRecord(meta) && typeof meta["total"] === "number" ? meta["total"] : null;
    const received = result.postings.length + result.rejected.length;
    if (jobs.length === 0 || added === 0 || total === null || received >= total) break;
  }
  return result;
}

function normaliseJob(entry: unknown, board: string): NormalisedPosting | { entry: string; reason: string } {
  if (!isRecord(entry)) return { entry: preview(entry), reason: "entry is not an object" };
  const id = idOf(entry["id"]);
  if (id === null) return { entry: preview(entry), reason: "missing id" };
  const title = text(entry["title"]);
  if (!title) return { entry: id, reason: "missing title" };
  const applyUrl = text(entry["absolute_url"]);
  if (!applyUrl) return { entry: id, reason: "missing absolute_url" };

  const location = isRecord(entry["location"]) ? (text(entry["location"]["name"]) ?? "") : "";
  const company = text(entry["company_name"]) ?? board;
  // Greenhouse escapes the HTML in `content` once more; htmlToText unescapes it first.
  const description = htmlToText(typeof entry["content"] === "string" ? entry["content"] : "");
  // first_published is when the posting went live; updated_at changes with internal edits.
  const postedAt = isoDate(entry["first_published"]) ?? isoDate(entry["updated_at"]);
  return normalised("greenhouse", id, board, { company, title, location, description }, postedAt, applyUrl);
}
