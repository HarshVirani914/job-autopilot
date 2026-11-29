// d.vinci adapter: reads an account's public job publications and normalises them.
//
// GET https://{account}.dvinci-hr.com/jobPublication/list.json needs no API key or
// login; it is the list behind d.vinci's own job-list
// widget and returns every publication of the application portal in one response.
// d.vinci numbers publications per account, starting at 1, so the source id is
// "{account}/{id}". The description is the introduction, tasks, profile, offer and
// closing text. The posted date is the publication's start date, where it has one:
// the opening's creation date is not used, since it can be years before a
// publication that is still live. A publication past its end date is closed and left out. An account
// d.vinci does not know has no host, so its request fails without a response.

import { accountBase, boardError, normalised, type AdapterContext, type BoardResult, type NormalisedPosting } from "./posting.ts";
import { htmlToText, idOf, isPast, isoDate, joined, preview, text } from "./text.ts";
import { isRecord } from "../util/record.ts";

export const DVINCI_API = "https://{board}.dvinci-hr.com";
const SECTIONS = ["introduction", "tasks", "profile", "weOffer", "closingText"];

/** Reads the board's postings. A failed or partial read is reported in the result's error, not thrown. */
export async function fetchDvinciBoard(board: string, ctx: AdapterContext): Promise<BoardResult> {
  const result: BoardResult = { board, postings: [], rejected: [], error: null };
  const base = accountBase(ctx.apis.dvinci, board);
  if (base === null) {
    result.error = "board must be the account name, as in https://{account}.dvinci-hr.com";
    return result;
  }
  const res = await ctx.limiter.json(`${base}/jobPublication/list.json`);
  if (!res.ok) {
    result.error = boardError(res);
    return result;
  }
  if (!Array.isArray(res.body)) {
    result.error = "response is not a list of publications";
    return result;
  }
  const account = board.trim().toLowerCase();
  const seen = new Set<string>();
  for (const entry of res.body as unknown[]) {
    if (isRecord(entry) && isPast(entry["endDate"], ctx.now)) continue;
    const posting = normalise(entry, board, account);
    if ("reason" in posting) {
      result.rejected.push(posting);
    } else if (!seen.has(posting.id)) {
      seen.add(posting.id);
      result.postings.push(posting);
    }
  }
  return result;
}

function normalise(entry: unknown, board: string, account: string): NormalisedPosting | { entry: string; reason: string } {
  if (!isRecord(entry)) return { entry: preview(entry), reason: "entry is not an object" };
  const id = idOf(entry["id"]);
  if (id === null) return { entry: preview(entry), reason: "missing id" };
  const position = text(entry["position"]);
  if (!position) return { entry: id, reason: "missing position" };
  const applyUrl = text(entry["jobPublicationURL"]);
  if (!applyUrl) return { entry: id, reason: "missing jobPublicationURL" };

  const opening = isRecord(entry["jobOpening"]) ? entry["jobOpening"] : {};
  const places = (Array.isArray(opening["locations"]) ? opening["locations"] : []).filter(isRecord).map((place) => {
    const country = isRecord(place["country"]) ? text(place["country"]["name"]) : null;
    return joined([text(place["name"]), country]);
  });
  const location = joined(places, "; ") || (text(opening["location"]) ?? "");
  const company = isRecord(opening["company"]) ? text(opening["company"]["name"]) : null;
  const subtitle = text(entry["subtitle"]);
  const html = SECTIONS.map((key) => text(entry[key])).filter((part) => part !== null).join("\n");

  return normalised(
    "dvinci",
    `${account}/${id}`,
    board,
    { company: company ?? board, title: subtitle ? `${position} - ${subtitle}` : position, location, description: htmlToText(html) },
    isoDate(entry["startDate"]),
    applyUrl,
  );
}
