// Greenhouse adapter: fetches a public job board and normalises its postings.
// Ported to TypeScript from the Greenhouse scraper in kalil0321/ats-scrapers (MIT).
//
// The public board API (GET /v1/boards/{board}/jobs?content=true) needs no login.
// Today it returns every job in one response with meta.total; the adapter still
// follows `page` while the board reports more jobs than it has received, and stops
// as soon as a page brings nothing new, so a board that starts paging is covered.

import { contentHash, stableId, type NormalisedPosting } from "./posting.ts";

export const GREENHOUSE_API = "https://boards-api.greenhouse.io/v1";
const MAX_PAGES = 20;
const TIMEOUT_MS = 30_000;

export interface BoardResult {
  board: string;
  postings: NormalisedPosting[];
  /** Entries the board returned that could not be normalised, with the reason. */
  rejected: { entry: string; reason: string }[];
  /** Set when the board could not be read at all; postings read before it are kept. */
  error: string | null;
}

export async function fetchGreenhouseBoard(
  board: string,
  apiBase: string = GREENHOUSE_API,
): Promise<BoardResult> {
  const result: BoardResult = { board, postings: [], rejected: [], error: null };
  const seen = new Set<string>();

  for (let page = 1; page <= MAX_PAGES; page++) {
    const url = `${apiBase}/boards/${encodeURIComponent(board)}/jobs?content=true${page > 1 ? `&page=${page}` : ""}`;
    let body: unknown;
    try {
      const res = await fetch(url, { signal: AbortSignal.timeout(TIMEOUT_MS) });
      if (!res.ok) {
        result.error = res.status === 404 ? "board not found (HTTP 404)" : `HTTP ${res.status}`;
        return result;
      }
      body = await res.json();
    } catch (error) {
      result.error = `request failed: ${error instanceof Error ? error.message : String(error)}`;
      return result;
    }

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
  const rawId = entry["id"];
  const id = typeof rawId === "number" || (typeof rawId === "string" && rawId.trim() !== "") ? String(rawId) : null;
  if (id === null) return { entry: preview(entry), reason: "missing id" };
  const title = text(entry["title"]);
  if (!title) return { entry: id, reason: "missing title" };
  const applyUrl = text(entry["absolute_url"]);
  if (!applyUrl) return { entry: id, reason: "missing absolute_url" };

  const location = isRecord(entry["location"]) ? (text(entry["location"]["name"]) ?? "") : "";
  const company = text(entry["company_name"]) ?? board;
  const description = htmlToText(typeof entry["content"] === "string" ? entry["content"] : "");
  // first_published is when the posting went live; updated_at changes with internal edits.
  const postedAt = isoDate(entry["first_published"]) ?? isoDate(entry["updated_at"]);

  const fields = { company, title, location, description };
  return {
    id: stableId("greenhouse", id),
    source: "greenhouse",
    sourceId: id,
    board,
    ...fields,
    postedAt,
    applyUrl,
    contentHash: contentHash(fields),
  };
}

/** Greenhouse escapes the HTML in `content` once more: unescape, then strip tags. */
export function htmlToText(value: string): string {
  const html = decodeEntities(value);
  return decodeEntities(
    html
      .replace(/<(script|style)[^>]*>[\s\S]*?<\/\1>/gi, " ")
      .replace(/<\s*(br|\/p|\/div|\/li|\/h[1-6]|\/tr)\s*\/?>/gi, "\n")
      .replace(/<[^>]+>/g, " "),
  )
    .replace(/[ \t ]+/g, " ")
    .replace(/ *\n */g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

const NAMED_ENTITIES: Record<string, string> = {
  amp: "&",
  lt: "<",
  gt: ">",
  quot: '"',
  apos: "'",
  nbsp: " ",
  ndash: "–",
  mdash: "—",
  auml: "ä",
  ouml: "ö",
  uuml: "ü",
  Auml: "Ä",
  Ouml: "Ö",
  Uuml: "Ü",
  szlig: "ß",
};

function decodeEntities(value: string): string {
  return value.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (match, code: string) => {
    if (code[0] === "#") {
      const n = code[1] === "x" || code[1] === "X" ? parseInt(code.slice(2), 16) : parseInt(code.slice(1), 10);
      return Number.isFinite(n) ? String.fromCodePoint(n) : match;
    }
    return NAMED_ENTITIES[code] ?? match;
  });
}

function isoDate(value: unknown): string | null {
  if (typeof value !== "string" || value === "") return null;
  const ms = Date.parse(value);
  return Number.isNaN(ms) ? null : new Date(ms).toISOString();
}

function text(value: unknown): string | null {
  return typeof value === "string" && value.trim() !== "" ? value.trim() : null;
}

function preview(value: unknown): string {
  return JSON.stringify(value)?.slice(0, 80) ?? String(value);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
