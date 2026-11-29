// softgarden adapter: reads an account's public job feed and normalises it.
//
// GET https://{account}.career.softgarden.de/jobs.feed.json needs no API key or login
// (softgarden's REST API at api.softgarden.io does need a
// key and is not used). It returns every active job ad in one schema.org DataFeed,
// one JobPosting per element, and follows the account's redirect when its careers
// site runs on a domain of its own. Address parts softgarden fills with "-" are left
// out. A posting past its validThrough date is closed and left out. An account
// softgarden does not know answers 400 ("No such client for domain").

import { accountBase, boardError, normalised, type AdapterContext, type BoardResult, type NormalisedPosting } from "./posting.ts";
import { htmlToText, idOf, isPast, isoDate, joined, preview, text, withWorkMode } from "./text.ts";
import { isRecord } from "../util/record.ts";

export const SOFTGARDEN_API = "https://{board}.career.softgarden.de";

/** Reads the board's postings. A failed or partial read is reported in the result's error, not thrown. */
export async function fetchSoftgardenBoard(board: string, ctx: AdapterContext): Promise<BoardResult> {
  const result: BoardResult = { board, postings: [], rejected: [], error: null };
  const base = accountBase(ctx.apis.softgarden, board);
  if (base === null) {
    result.error = "board must be the account name, as in https://{account}.career.softgarden.de";
    return result;
  }
  const res = await ctx.limiter.json(`${base}/jobs.feed.json`);
  if (!res.ok) {
    result.error = res.status === 400 ? "board not found (HTTP 400)" : boardError(res);
    return result;
  }
  if (!isRecord(res.body) || !Array.isArray(res.body["dataFeedElement"])) {
    result.error = "response has no dataFeedElement list";
    return result;
  }
  const seen = new Set<string>();
  for (const element of res.body["dataFeedElement"] as unknown[]) {
    const item = isRecord(element) ? element["item"] : undefined;
    if (isRecord(item) && isPast(item["validThrough"], ctx.now)) continue;
    const posting = isRecord(element) && !isRecord(item) ? { entry: preview(element), reason: "entry has no item" } : normalise(item ?? element, board);
    if ("reason" in posting) {
      result.rejected.push(posting);
    } else if (!seen.has(posting.id)) {
      seen.add(posting.id);
      result.postings.push(posting);
    }
  }
  return result;
}

function normalise(item: unknown, board: string): NormalisedPosting | { entry: string; reason: string } {
  if (!isRecord(item)) return { entry: preview(item), reason: "entry is not an object" };
  const id = isRecord(item["identifier"]) ? idOf(item["identifier"]["value"]) : null;
  if (id === null) return { entry: preview(item), reason: "missing identifier" };
  const title = text(item["title"]);
  if (!title) return { entry: id, reason: "missing title" };
  const applyUrl = text(item["url"]);
  if (!applyUrl) return { entry: id, reason: "missing url" };

  const places = (Array.isArray(item["jobLocation"]) ? item["jobLocation"] : [item["jobLocation"]]).map((place) => {
    const address = isRecord(place) && isRecord(place["address"]) ? place["address"] : {};
    return joined([part(address["addressLocality"]), part(address["addressRegion"]), part(address["addressCountry"])]);
  });
  const organisation = isRecord(item["hiringOrganization"]) ? text(item["hiringOrganization"]["name"]) : null;
  const html = text(item["description"]);

  return normalised(
    "softgarden",
    id,
    board,
    {
      company: organisation ?? board,
      title,
      location: withWorkMode(joined(places, "; "), item["jobLocationType"] === "TELECOMMUTE" ? "remote" : null),
      description: html ? htmlToText(html) : "",
    },
    isoDate(item["datePosted"]),
    applyUrl,
  );
}

/** An address part, or null for the "-" softgarden writes where the account gave none. */
function part(value: unknown): string | null {
  const s = text(value);
  return s === null || /^-+$/.test(s) ? null : s;
}
