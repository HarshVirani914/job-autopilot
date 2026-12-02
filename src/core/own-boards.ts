// The user's own company boards: recognises the application system behind a pasted address,
// reads that board once for a preview, and says what to change in the settings to list or
// unlist it. Owns the recognition; the commands save the change.

import { z } from "zod";

import { apisFromEnv } from "../discovery/adapters.ts";
import { HostLimiter } from "../discovery/limiter.ts";
import { BOARD_SYSTEMS, boardFromUrl, canonicalBoard, isBoardSystem, type BoardSystem } from "../discovery/registry.ts";
import { loadSearch } from "../discovery/search.ts";
import { Settings } from "../settings/store.ts";
import { errorMessage } from "../util/error.ts";
import { environmentOf } from "./preflight/preflight.ts";
import { Refusal } from "./refusal.ts";
import { boardSource } from "./sources/board.ts";
import { sourceKey } from "./sources/list.ts";
import { readContext, type SourcingPlaces } from "./sourcing.ts";

const NAMES: Record<BoardSystem, string> = {
  greenhouse: "Greenhouse",
  lever: "Lever",
  ashby: "Ashby",
  smartrecruiters: "SmartRecruiters",
  workday: "Workday",
  personio: "Personio",
  recruitee: "Recruitee",
  join: "JOIN",
  workable: "Workable",
  softgarden: "softgarden",
  dvinci: "d.vinci",
};

/** A career page larger than this is not searched to its end. */
const PAGE_LIMIT = 2_000_000;
const PAGE_TIMEOUT_MS = 15_000;
const SAMPLE = 10;

export const previewShape = z.strictObject({
  /** The name the board has in list_sources. */
  source: z.string(),
  system: z.enum(BOARD_SYSTEMS),
  board: z.string(),
  /** Whether the settings already list the board. */
  listed: z.boolean(),
  postings: z.number(),
  sample: z.array(z.strictObject({ title: z.string(), location: z.string(), url: z.string() })),
});
export type Preview = z.infer<typeof previewShape>;

export interface Found {
  system: BoardSystem;
  board: string;
}

const unknown = (why: string): Refusal => new Refusal(`Otium does not know this address. It reads: ${BOARD_SYSTEMS.map((s) => NAMES[s]).join(", ")}.${why}`);

async function pageText(url: string): Promise<string> {
  const response = await fetch(url, { signal: AbortSignal.timeout(PAGE_TIMEOUT_MS) });
  if (!response.ok) throw new Error(`HTTP ${response.status}`);
  const chunks: Uint8Array[] = [];
  let size = 0;
  for await (const chunk of response.body ?? []) {
    chunks.push(chunk);
    if ((size += chunk.length) >= PAGE_LIMIT) break;
  }
  return Buffer.concat(chunks).toString("utf8");
}

/** The board an address names, or that the page at the address links to or embeds. Refused when neither is a known system. */
export async function findBoard(address: string): Promise<Found> {
  const url = address.trim();
  const direct = boardFromUrl(url);
  if (direct) return direct;
  if (!/^https?:\/\//i.test(url) || !URL.canParse(url)) throw unknown("");
  let page: string;
  try {
    page = await pageText(url);
  } catch (error) {
    throw unknown(` The page could not be opened: ${errorMessage(error)}.`);
  }
  for (const [link] of page.replaceAll("&amp;", "&").matchAll(/https?:\/\/[^\s"'<>\\)]+/g)) {
    const found = boardFromUrl(link);
    if (found) return found;
  }
  throw unknown(" The page links to none of them.");
}

const settingsOf = <T>(places: SourcingPlaces, work: (settings: Settings) => T): T => {
  const settings = Settings.open(places.dataDir);
  try {
    return work(settings);
  } finally {
    settings.close();
  }
};

type Entry = { system: string; board: string; company?: string };
const LISTS = ["companies.companies", "search.sources"] as const;

const entriesOf = (settings: Settings, key: (typeof LISTS)[number]): Entry[] => (settings.get(key) as Entry[] | null) ?? [];

const keyOfEntry = (e: Entry): string => sourceKey({ system: e.system as BoardSystem, board: isBoardSystem(e.system) ? (canonicalBoard(e.system, e.board) ?? e.board) : e.board });

/** The names of the sources the settings list, which are the ones the user can remove. */
export const listedBoards = (places: SourcingPlaces): Set<string> => settingsOf(places, (s) => new Set(LISTS.flatMap((list) => entriesOf(s, list).map(keyOfEntry))));

/** Reads a recognised board once. Nothing is saved; refused when the board cannot be read. */
export async function previewBoard(places: SourcingPlaces, found: Found, now: Date): Promise<Preview> {
  const { search, apis } = settingsOf(places, (settings) => ({ search: loadSearch(settings), apis: apisFromEnv(environmentOf(places, settings)) }));
  const source = sourceKey(found);
  const read = await boardSource(found).read(readContext(search, new HostLimiter(search.limits), apis, now, () => undefined));
  if (read.error !== null && read.postings.length === 0) throw new Refusal(`${source} could not be read: ${read.error}`);
  return {
    source,
    ...found,
    listed: listedBoards(places).has(source),
    postings: read.postings.length,
    sample: read.postings.slice(0, SAMPLE).map((p) => ({ title: p.title, location: p.location, url: p.applyUrl })),
  };
}

/** Lists a board among the user's companies. Refused when the settings already list it. */
export function addBoard(places: SourcingPlaces, found: Found, company: string | undefined, by: string): string {
  const source = sourceKey(found);
  if (listedBoards(places).has(source)) throw new Refusal(`${source} is already listed.`);
  settingsOf(places, (s) => s.apply({ set: { "companies.companies": [...entriesOf(s, "companies.companies"), { ...found, ...(company ? { company } : {}) }] } }, by));
  return source;
}

/** Takes a board out of the settings. Refused for a source the settings do not list. */
export function removeBoard(places: SourcingPlaces, source: string, by: string): void {
  settingsOf(places, (s) => {
    const set: Record<string, unknown> = {};
    for (const list of LISTS) {
      const entries = entriesOf(s, list);
      const kept = entries.filter((e) => keyOfEntry(e) !== source);
      if (kept.length < entries.length) set[list] = kept;
    }
    if (Object.keys(set).length === 0) throw new Refusal(`There is no source ${source}.`);
    s.apply({ set }, by);
  });
}
