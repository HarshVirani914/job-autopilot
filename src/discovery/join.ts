// Join adapter: reads a company's public jobs on join.com and normalises them.
//
// Two requests, neither needing a login. GET {api}/companies/{slug} is the company's
// public page; the Next.js page data it embeds names the company's numeric id (and
// its first five jobs only), under `pageData` or `initialState` depending on which
// version of the page join.com serves. POST {api}/candidate-api/graphql with the publicJobs
// query, the one the page itself pages with, then lists the jobs 100 at a time with
// their descriptions. join.com has served another tenant's page for a slug it does
// not know yet, so the page's company must carry the slug asked for. A job that is
// not online, or has a closing date, is closed and left out; a page can hold null
// entries, which are skipped. A job's page is {api}/companies/{slug}/{idParam}.
// The request pattern follows the Join scraper in kalil0321/ats-scrapers (MIT).

import { boardError, normalised, type AdapterContext, type BoardResult, type NormalisedPosting } from "./posting.ts";
import { htmlToText, idOf, isoDate, joined, text, withWorkMode } from "./text.ts";
import { isRecord } from "../util/record.ts";

export const JOIN_API = "https://join.com";
const PAGE = 100;
const MAX_PAGES = 50;
const QUERY = `query PublicJobsList($input: PublicJobsQueryInput!) {
  publicJobs(input: $input) {
    items {
      id idParam title createdAt closedAt status descriptionHtml workplaceType remoteType
      city { cityName countryName }
      country { name }
    }
    pageInfo { pageCount rowCount }
  }
}`;

/** Reads the board's postings. A failed or partial read is reported in the result's error, not thrown. */
export async function fetchJoinBoard(board: string, ctx: AdapterContext): Promise<BoardResult> {
  const result: BoardResult = { board, postings: [], rejected: [], error: null };
  const slug = board.trim().toLowerCase();
  const page = await ctx.limiter.text(`${ctx.apis.join}/companies/${encodeURIComponent(slug)}`, "html");
  if (!page.ok) {
    result.error = boardError(page);
    return result;
  }
  const company = companyOf(page.body);
  if (company === null) {
    result.error = "company page names no company id";
    return result;
  }
  if (company.domain !== null && company.domain.toLowerCase() !== slug) {
    result.error = `company page is for another company (${company.domain})`;
    return result;
  }

  const seen = new Set<string>();
  for (let number = 1; number <= MAX_PAGES; number++) {
    const res = await ctx.limiter.json(`${ctx.apis.join}/candidate-api/graphql`, {
      method: "POST",
      // Names (countries, cities) come in the language of this header.
      headers: { "content-language": "en-us" },
      json: {
        query: QUERY,
        variables: {
          input: {
            companyId: company.id,
            paginationPage: { page: number, pageSize: PAGE },
            // The id breaks title ties, so pages keep a stable order.
            sort: [
              { name: "title", direction: "ASC" },
              { name: "id", direction: "ASC" },
            ],
          },
        },
      },
    });
    if (!res.ok) {
      result.error = boardError(res);
      return result;
    }
    const listing = isRecord(res.body) && isRecord(res.body["data"]) ? res.body["data"]["publicJobs"] : undefined;
    if (!isRecord(listing) || !Array.isArray(listing["items"])) {
      result.error = `response has no publicJobs list${graphqlError(res.body)}`;
      return result;
    }
    for (const entry of listing["items"] as unknown[]) {
      if (!isRecord(entry) || closed(entry)) continue;
      const posting = normalise(entry, board, slug, company.name ?? board);
      if ("reason" in posting) {
        result.rejected.push(posting);
      } else if (!seen.has(posting.id)) {
        seen.add(posting.id);
        result.postings.push(posting);
      }
    }
    const pageCount = isRecord(listing["pageInfo"]) && typeof listing["pageInfo"]["pageCount"] === "number" ? listing["pageInfo"]["pageCount"] : 1;
    if (number >= pageCount) break;
  }
  return result;
}

/** The company the page is for, from the Next.js page data it embeds. */
function companyOf(html: string): { id: number; name: string | null; domain: string | null } | null {
  const json = /<script id="__NEXT_DATA__"[^>]*>([\s\S]*?)<\/script>/.exec(html)?.[1];
  if (json === undefined) return null;
  let data: unknown;
  try {
    data = JSON.parse(json);
  } catch {
    return null;
  }
  let props: unknown = data;
  for (const key of ["props", "pageProps"]) props = isRecord(props) ? props[key] : undefined;
  if (!isRecord(props)) return null;
  // join.com serves two versions of the page, which keep the company in different places.
  for (const key of ["pageData", "initialState"]) {
    const company = isRecord(props[key]) ? props[key]["company"] : undefined;
    if (isRecord(company) && typeof company["id"] === "number") {
      return { id: company["id"], name: text(company["name"]), domain: text(company["domain"]) };
    }
  }
  return null;
}

function graphqlError(body: unknown): string {
  const first = isRecord(body) && Array.isArray(body["errors"]) ? (body["errors"] as unknown[])[0] : undefined;
  const message = isRecord(first) ? text(first["message"]) : null;
  return message ? `: ${message}` : "";
}

function closed(job: Record<string, unknown>): boolean {
  const status = text(job["status"]);
  return (status !== null && status !== "ONLINE") || text(job["closedAt"]) !== null;
}

function normalise(job: Record<string, unknown>, board: string, slug: string, company: string): NormalisedPosting | { entry: string; reason: string } {
  const id = idOf(job["id"]);
  if (id === null) return { entry: JSON.stringify(job).slice(0, 80), reason: "missing id" };
  const title = text(job["title"]);
  if (!title) return { entry: id, reason: "missing title" };
  const idParam = text(job["idParam"]);
  if (!idParam) return { entry: id, reason: "missing idParam" };

  const city = isRecord(job["city"]) ? job["city"] : {};
  const country = text(city["countryName"]) ?? (isRecord(job["country"]) ? text(job["country"]["name"]) : null);
  const workplace = text(job["workplaceType"])?.toLowerCase();
  const mode = workplace === "remote" ? "remote" : workplace === "hybrid" ? "hybrid" : null;
  const html = text(job["descriptionHtml"]);

  return normalised(
    "join",
    id,
    board,
    { company, title, location: withWorkMode(joined([text(city["cityName"]), country]), mode), description: html ? htmlToText(html) : "" },
    isoDate(job["createdAt"]),
    `${JOIN_API}/companies/${encodeURIComponent(slug)}/${encodeURIComponent(idParam)}`,
  );
}
