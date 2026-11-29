// Recruitee adapter: reads an account's public offers and normalises them.
//
// GET https://{account}.recruitee.com/api/offers/ needs no login and returns every
// offer in one response, also for accounts whose careers site runs on a domain of
// their own. An offer whose status is not "published", or whose closing date has
// passed, is closed and left out. The description is `description` followed by
// `requirements`, which is where a language requirement usually sits.

import { accountBase, boardError, normalised, type AdapterContext, type BoardResult, type NormalisedPosting } from "./posting.ts";
import { htmlToText, idOf, isPast, isoDate, joined, preview, text, withWorkMode } from "./text.ts";
import { isRecord } from "../util/record.ts";

export const RECRUITEE_API = "https://{board}.recruitee.com";

/** Reads the board's postings. A failed or partial read is reported in the result's error, not thrown. */
export async function fetchRecruiteeBoard(board: string, ctx: AdapterContext): Promise<BoardResult> {
  const result: BoardResult = { board, postings: [], rejected: [], error: null };
  const base = accountBase(ctx.apis.recruitee, board);
  const pages = accountBase(RECRUITEE_API, board);
  if (base === null || pages === null) {
    result.error = "board must be the account name, as in https://{account}.recruitee.com";
    return result;
  }
  const res = await ctx.limiter.json(`${base}/api/offers/`);
  if (!res.ok) {
    result.error = boardError(res);
    return result;
  }
  if (!isRecord(res.body) || !Array.isArray(res.body["offers"])) {
    result.error = "response has no offers list";
    return result;
  }
  const seen = new Set<string>();
  for (const entry of res.body["offers"] as unknown[]) {
    if (isRecord(entry) && closed(entry, ctx.now)) continue;
    const posting = normalise(entry, board, pages);
    if ("reason" in posting) {
      result.rejected.push(posting);
    } else if (!seen.has(posting.id)) {
      seen.add(posting.id);
      result.postings.push(posting);
    }
  }
  return result;
}

function closed(offer: Record<string, unknown>, now: Date): boolean {
  const status = text(offer["status"]);
  return (status !== null && status !== "published") || isPast(offer["close_at"], now);
}

function normalise(entry: unknown, board: string, pages: string): NormalisedPosting | { entry: string; reason: string } {
  if (!isRecord(entry)) return { entry: preview(entry), reason: "entry is not an object" };
  const id = idOf(entry["id"]);
  if (id === null) return { entry: preview(entry), reason: "missing id" };
  const title = text(entry["title"]);
  if (!title) return { entry: id, reason: "missing title" };
  const slug = text(entry["slug"]);
  const applyUrl = text(entry["careers_url"]) ?? (slug ? `${pages}/o/${encodeURIComponent(slug)}` : null);
  if (!applyUrl) return { entry: id, reason: "missing careers_url" };

  const place = (value: Record<string, unknown>): string => joined([text(value["city"]) ?? text(value["name"]), text(value["country"])]);
  const places = Array.isArray(entry["locations"]) ? entry["locations"].filter(isRecord).map(place) : [];
  const location = joined(places.length > 0 ? places : [place(entry)], "; ");
  const mode = entry["remote"] === true ? "remote" : entry["hybrid"] === true ? "hybrid" : null;
  const html = [text(entry["description"]), text(entry["requirements"])].filter((part) => part !== null).join("\n");

  return normalised(
    "recruitee",
    id,
    board,
    { company: text(entry["company_name"]) ?? board, title, location: withWorkMode(location, mode), description: htmlToText(html) },
    isoDate(entry["published_at"]) ?? isoDate(entry["created_at"]),
    applyUrl,
  );
}
