// Lever adapter: fetches a public posting board and normalises its postings.
// Ported to TypeScript from the Lever scraper in kalil0321/ats-scrapers (MIT).
//
// GET {api}/v0/postings/{slug}?mode=json&skip=S&limit=L needs no login and pages with
// skip and limit; the adapter reads 100 at a time until a page comes back short.
// Lever has two regions that do not share data: a board on jobs.lever.co is served
// by api.lever.co, one on jobs.eu.lever.co by api.eu.lever.co. A bare slug is the US
// region; for the EU region the board is given as its URL
// (https://jobs.eu.lever.co/{slug}). The description is the intro, each `lists`
// section under its heading and the closing text: `descriptionPlain` leaves the
// lists out, which is where requirements such as German usually sit.

import { boardError, normalised, type AdapterContext, type BoardResult, type NormalisedPosting } from "./posting.ts";
import { htmlToText, idOf, isoDate, preview, text, withWorkMode } from "./text.ts";
import { isRecord } from "../util/record.ts";

export const LEVER_API = { us: "https://api.lever.co", eu: "https://api.eu.lever.co" };
const BOARD_HOSTS: Record<string, "us" | "eu"> = { "jobs.lever.co": "us", "jobs.eu.lever.co": "eu" };
const PAGE = 100;
const MAX_PAGES = 50;

/** Reads the board's postings. A failed or partial read is reported in the result's error, not thrown. */
export async function fetchLeverBoard(board: string, ctx: AdapterContext): Promise<BoardResult> {
  const result: BoardResult = { board, postings: [], rejected: [], error: null };
  const parsed = parseBoard(board);
  if ("error" in parsed) {
    result.error = parsed.error;
    return result;
  }
  const seen = new Set<string>();

  for (let page = 0; page < MAX_PAGES; page++) {
    const url = `${ctx.apis.lever[parsed.region]}/v0/postings/${encodeURIComponent(parsed.slug)}?mode=json&skip=${page * PAGE}&limit=${PAGE}`;
    const res = await ctx.limiter.json(url);
    if (!res.ok) {
      result.error = boardError(res);
      return result;
    }
    if (!Array.isArray(res.body)) {
      result.error = "response is not a list of postings";
      return result;
    }
    const entries: unknown[] = res.body;
    let added = 0;
    for (const entry of entries) {
      const posting = normalise(entry, board, parsed.slug);
      if ("reason" in posting) {
        result.rejected.push(posting);
        continue;
      }
      if (seen.has(posting.id)) continue;
      seen.add(posting.id);
      result.postings.push(posting);
      added++;
    }
    if (entries.length < PAGE || added === 0) break;
  }
  return result;
}

function parseBoard(board: string): { slug: string; region: "us" | "eu" } | { error: string } {
  const raw = board.trim();
  if (!raw.includes("://")) return { slug: raw, region: "us" };
  const url = URL.canParse(raw) ? new URL(raw) : null;
  const region = url ? BOARD_HOSTS[url.hostname.toLowerCase()] : undefined;
  const slug = url?.pathname.split("/").find((s) => s !== "");
  if (url?.protocol !== "https:" || region === undefined || slug === undefined) {
    return { error: "board must be a slug or a URL like https://jobs.lever.co/{slug} or https://jobs.eu.lever.co/{slug}" };
  }
  return { slug: decodeURIComponent(slug), region };
}

function normalise(entry: unknown, board: string, slug: string): NormalisedPosting | { entry: string; reason: string } {
  if (!isRecord(entry)) return { entry: preview(entry), reason: "entry is not an object" };
  const id = idOf(entry["id"]);
  if (id === null) return { entry: preview(entry), reason: "missing id" };
  const title = text(entry["text"]);
  if (!title) return { entry: id, reason: "missing title" };
  const applyUrl = text(entry["hostedUrl"]);
  if (!applyUrl) return { entry: id, reason: "missing hostedUrl" };

  const categories = isRecord(entry["categories"]) ? entry["categories"] : {};
  const places = Array.isArray(categories["allLocations"])
    ? categories["allLocations"].map(text).filter((p): p is string => p !== null)
    : [];
  const primary = text(categories["location"]);
  const location = [...new Set(primary ? [primary, ...places] : places)].join("; ");
  const workplace = text(entry["workplaceType"])?.toLowerCase();
  const mode = workplace === "remote" ? "remote" : workplace === "hybrid" ? "hybrid" : null;

  return normalised(
    "lever",
    id,
    board,
    { company: slug, title, location: withWorkMode(location, mode), description: description(entry) },
    isoDate(entry["createdAt"]),
    applyUrl,
  );
}

function description(entry: Record<string, unknown>): string {
  const parts: string[] = [];
  const intro = text(entry["description"]);
  if (intro) parts.push(intro);
  for (const section of Array.isArray(entry["lists"]) ? entry["lists"] : []) {
    if (!isRecord(section)) continue;
    const content = text(section["content"]);
    if (!content) continue;
    const heading = text(section["text"]);
    parts.push(heading ? `<h3>${heading}</h3><ul>${content}</ul>` : `<ul>${content}</ul>`);
  }
  const closing = text(entry["additional"]);
  if (closing) parts.push(closing);
  if (parts.length > 0) return htmlToText(parts.join("\n"));
  return text(entry["descriptionPlain"]) ?? "";
}
