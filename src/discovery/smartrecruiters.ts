// SmartRecruiters adapter: fetches a company's public postings and normalises them.
// Ported to TypeScript from the SmartRecruiters scraper in kalil0321/ats-scrapers (MIT).
//
// The listing, GET {api}/v1/companies/{slug}/postings?limit=100&offset=N, needs no
// login and pages by offset up to totalFound. It carries no description, so each
// posting's detail, GET {api}/v1/companies/{slug}/postings/{id}, is read for the
// jobAd sections (job description and qualifications first) and the posting URL,
// only for postings whose title passes the search titles and exclusions (the rest are
// filtered on the title whatever their detail says).
// A detail that answers 404 leaves the listing's fields; any other failed detail
// leaves the posting out and marks the board incomplete. SmartRecruiters is known to
// put up a bot wall after a few hundred requests from one IP, which the limiter turns
// into a stop for the host.

import { fetchDetails, reusableDetail } from "./details.ts";
import { boardError, normalised, stableId, type AdapterContext, type BoardResult, type NormalisedPosting } from "./posting.ts";
import { htmlToText, idOf, isoDate, preview, text, withWorkMode } from "./text.ts";
import { isRecord } from "../util/record.ts";

export const SMARTRECRUITERS_API = "https://api.smartrecruiters.com";
const PAGE = 100;
const MAX_PAGES = 50;
const SECTIONS = ["jobDescription", "qualifications", "additionalInformation", "companyDescription"];
const COUNTRY = new Intl.DisplayNames(["en"], { type: "region" });

interface Listed {
  id: string;
  title: string;
  company: string;
  location: string;
  postedAt: string | null;
}

/** Reads the board's postings. A failed or partial read is reported in the result's error, not thrown. */
export async function fetchSmartRecruitersBoard(board: string, ctx: AdapterContext): Promise<BoardResult> {
  const result: BoardResult = { board, postings: [], rejected: [], error: null };
  const base = `${ctx.apis.smartrecruiters}/v1/companies/${encodeURIComponent(board)}/postings`;
  /** The posting from its listing, completed by its detail when there is one. */
  const toPosting = (item: Listed, d: Record<string, unknown>): NormalisedPosting =>
    normalised(
      "smartrecruiters",
      item.id,
      board,
      { company: item.company, title: item.title, location: item.location, description: description(d) },
      item.postedAt,
      text(d["postingUrl"]) ?? `https://jobs.smartrecruiters.com/${encodeURIComponent(board)}/${encodeURIComponent(item.id)}`,
    );
  const listed: Listed[] = [];
  const seen = new Set<string>();

  for (let page = 0; page < MAX_PAGES; page++) {
    const res = await ctx.limiter.json(`${base}?limit=${PAGE}&offset=${page * PAGE}`);
    if (!res.ok) {
      result.error = boardError(res);
      return result;
    }
    if (!isRecord(res.body) || !Array.isArray(res.body["content"])) {
      result.error = "response has no content list";
      return result;
    }
    const content: unknown[] = res.body["content"];
    for (const entry of content) {
      const item = readListed(entry, board);
      if ("reason" in item) {
        result.rejected.push(item);
      } else if (!seen.has(item.id)) {
        seen.add(item.id);
        listed.push(item);
      }
    }
    if (ctx.probe) return result;
    const total = typeof res.body["totalFound"] === "number" ? res.body["totalFound"] : null;
    const received = (page + 1) * PAGE;
    if (content.length < PAGE || (total !== null && received >= total)) break;
  }

  // Details only for titles discovery would keep: the title filters read the listing's
  // title alone, so a posting they drop is stored from its listing without a request.
  const ready = new Map<string, NormalisedPosting>();
  const toRead = listed.filter((item) => {
    if (!ctx.search.relevant(item.title)) {
      ready.set(item.id, toPosting(item, {}));
      return false;
    }
    const reused = reusableDetail(ctx, stableId("smartrecruiters", item.id), board, item.title);
    if (reused) ready.set(item.id, reused);
    return !reused;
  });
  const details = await fetchDetails(ctx.limiter, toRead, (item) => `${base}/${encodeURIComponent(item.id)}`);
  for (const { item, detail } of details.read) {
    const posting = toPosting(item, isRecord(detail) ? detail : {});
    ready.set(item.id, isRecord(detail) ? { ...posting, detailReadAt: ctx.now.toISOString() } : posting);
  }
  result.postings = listed.flatMap((item) => ready.get(item.id) ?? []);
  result.error = details.error;
  return result;
}

function readListed(entry: unknown, board: string): Listed | { entry: string; reason: string } {
  if (!isRecord(entry)) return { entry: preview(entry), reason: "entry is not an object" };
  const id = idOf(entry["id"]);
  if (id === null) return { entry: preview(entry), reason: "missing id" };
  const title = text(entry["name"]);
  if (!title) return { entry: id, reason: "missing name" };
  const company = isRecord(entry["company"]) ? (text(entry["company"]["name"]) ?? board) : board;
  return { id, title, company, location: location(entry["location"]), postedAt: isoDate(entry["releasedDate"]) };
}

/** "City, Region, Country" without repeats, marked remote or hybrid from the flags. */
function location(value: unknown): string {
  if (!isRecord(value)) return "";
  const city = text(value["city"]);
  const region = text(value["region"]);
  const code = text(value["country"]);
  const remote = value["remote"] === true || code?.toLowerCase() === "remote";
  const hybrid = value["hybrid"] === true;
  let country = code;
  if (code && /^[a-z]{2}$/i.test(code)) {
    try {
      country = COUNTRY.of(code.toUpperCase()) ?? code;
    } catch {
      country = code;
    }
  }
  const parts = [city, region, country?.toLowerCase() === "remote" ? null : country].filter((p): p is string => p !== null);
  return withWorkMode([...new Set(parts)].join(", "), remote ? "remote" : hybrid ? "hybrid" : null);
}

function description(detail: Record<string, unknown>): string {
  const jobAd = isRecord(detail["jobAd"]) ? detail["jobAd"] : {};
  const sections = isRecord(jobAd["sections"]) ? jobAd["sections"] : {};
  return SECTIONS.map((key) => {
    const section = sections[key];
    const html = isRecord(section) ? text(section["text"]) : null;
    return html ? htmlToText(html) : null;
  })
    .filter((s): s is string => s !== null && s !== "")
    .join("\n\n");
}
