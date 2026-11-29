// Workable adapter: reads an account's public jobs and normalises them.
//
// GET {api}/api/v1/widget/accounts/{account}?details=true needs no login and returns
// every published job of the account in one response, with descriptions. This is the
// JSON behind Workable's careers widget, not the XML feed: that feed
// (https://www.workable.com/boards/workable.xml) is a single file with the jobs of
// every Workable customer, more than 600 MB, and holds
// only jobs also published on Workable's own job board, so it cannot be read per
// company. A job open in several places can be listed once per place, under one
// shortcode: those entries are one posting with every place. Locations marked hidden
// are left out. An unknown account answers 404. Workable answered with a challenge
// page (HTTP 429) after about 900 accounts read from one IP in a scan,
// which the limiter turns into a stop for the host, so the list of Workable boards
// should stay short.

import { boardError, normalised, type AdapterContext, type BoardResult, type NormalisedPosting } from "./posting.ts";
import { htmlToText, idOf, isoDate, joined, preview, text, withWorkMode } from "./text.ts";
import { isRecord } from "../util/record.ts";

export const WORKABLE_API = "https://apply.workable.com";

/** Reads the board's postings. A failed or partial read is reported in the result's error, not thrown. */
export async function fetchWorkableBoard(board: string, ctx: AdapterContext): Promise<BoardResult> {
  const result: BoardResult = { board, postings: [], rejected: [], error: null };
  const res = await ctx.limiter.json(`${ctx.apis.workable}/api/v1/widget/accounts/${encodeURIComponent(board)}?details=true`);
  if (!res.ok) {
    result.error = boardError(res);
    return result;
  }
  if (!isRecord(res.body) || !Array.isArray(res.body["jobs"])) {
    result.error = "response has no jobs list";
    return result;
  }
  const company = text(res.body["name"]) ?? board;
  const entries: unknown[] = res.body["jobs"];
  const places = new Map<string, string[]>();
  for (const entry of entries.filter(isRecord)) {
    const id = idOf(entry["shortcode"]);
    if (id !== null) places.set(id, [...(places.get(id) ?? []), ...placesOf(entry)]);
  }
  const seen = new Set<string>();
  for (const entry of entries) {
    const posting = normalise(entry, board, company, places);
    if ("reason" in posting) {
      result.rejected.push(posting);
    } else if (!seen.has(posting.id)) {
      seen.add(posting.id);
      result.postings.push(posting);
    }
  }
  return result;
}

/** The places one entry names: its shown locations, or its own city, state and country. */
function placesOf(entry: Record<string, unknown>): string[] {
  const shown = Array.isArray(entry["locations"]) ? entry["locations"].filter(isRecord).filter((l) => l["hidden"] !== true) : [];
  if (shown.length > 0) return shown.map((l) => joined([text(l["city"]), text(l["region"]), text(l["country"])]));
  return [joined([text(entry["city"]), text(entry["state"]), text(entry["country"])])];
}

function normalise(
  entry: unknown,
  board: string,
  company: string,
  places: Map<string, string[]>,
): NormalisedPosting | { entry: string; reason: string } {
  if (!isRecord(entry)) return { entry: preview(entry), reason: "entry is not an object" };
  const id = idOf(entry["shortcode"]);
  if (id === null) return { entry: preview(entry), reason: "missing shortcode" };
  const title = text(entry["title"]);
  if (!title) return { entry: id, reason: "missing title" };

  const location = joined(places.get(id) ?? [], "; ");
  const html = text(entry["description"]);

  return normalised(
    "workable",
    id,
    board,
    { company, title, location: withWorkMode(location, entry["telecommuting"] === true ? "remote" : null), description: html ? htmlToText(html) : "" },
    isoDate(entry["published_on"]) ?? isoDate(entry["created_at"]),
    text(entry["url"]) ?? `${WORKABLE_API}/j/${encodeURIComponent(id)}`,
  );
}
