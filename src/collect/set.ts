// The collected set: what the scheduled collection (GitHub Actions) read from the
// public sources, as one gzip-compressed JSON file. It holds only normalised public
// posting data: no profile, tracker or score. Reading and the leak check live elsewhere.

import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { gunzipSync, gzipSync } from "node:zlib";

import { z } from "zod";

import { SOURCES, type NormalisedPosting, type Source } from "../discovery/posting.ts";
import { BOARD_SYSTEMS, type BoardRef } from "../discovery/registry.ts";
import { errorMessage } from "../util/error.ts";

export const COLLECTED_VERSION = 1;

/** A set older than this is stale: the nightly run reads every board itself. */
export const COLLECTED_MAX_AGE_HOURS = 12;

/** A posting as collected, with when the collection first and last saw it. */
export interface CollectedPosting extends NormalisedPosting {
  firstSeen: string;
  lastSeen: string;
}

/** What one read of a board or Bundesagentur search gave. */
export interface CollectedBoard {
  system: Source;
  board: string;
  /** The company named for the board (search.yml or companies.yml), or null. */
  company: string | null;
  /** Set when the board could not be read completely; the nightly run then reads it itself. */
  error: string | null;
  rejected: { entry: string; reason: string }[];
  postings: CollectedPosting[];
}

export interface CollectedSet {
  version: typeof COLLECTED_VERSION;
  collectedAt: string;
  boards: CollectedBoard[];
  /**
   * Boards the apply URLs of collected postings named, read by the next collection
   * (carried from one set to the next until a read finds the board gone).
   */
  discovered: BoardRef[];
}

const timestamp = z.iso.datetime({ offset: true });

const postingSchema = z
  .object({
    id: z.string().regex(/^job-[0-9a-f]{20}$/),
    source: z.enum(SOURCES),
    sourceId: z.string(),
    board: z.string(),
    company: z.string(),
    title: z.string(),
    location: z.string(),
    description: z.string(),
    postedAt: z.string().nullable(),
    applyUrl: z.string(),
    contentHash: z.string().regex(/^[0-9a-f]{64}$/),
    detailReadAt: timestamp.optional(),
    firstSeen: timestamp,
    lastSeen: timestamp,
  })
  .strict();

/** Every field the set may hold; anything else fails the leak check. */
export const collectedSetSchema = z
  .object({
    version: z.literal(COLLECTED_VERSION),
    collectedAt: timestamp,
    boards: z.array(
      z
        .object({
          system: z.enum(SOURCES),
          board: z.string(),
          company: z.string().nullable(),
          error: z.string().nullable(),
          rejected: z.array(z.object({ entry: z.string(), reason: z.string() }).strict()),
          postings: z.array(postingSchema),
        })
        .strict(),
    ),
    discovered: z.array(z.object({ system: z.enum(BOARD_SYSTEMS), board: z.string(), company: z.string().nullable() }).strict()),
  })
  .strict();

/** Writes the set as gzip-compressed JSON, creating the directory. */
export function writeCollectedSet(path: string, set: CollectedSet): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, gzipSync(JSON.stringify(set)));
}

/** Reads and validates a set file; throws with the reason when it is not one. */
export function readCollectedSet(path: string): CollectedSet {
  let doc: unknown;
  try {
    doc = JSON.parse(gunzipSync(readFileSync(path)).toString("utf8"));
  } catch (error) {
    throw new Error(`${path} is not a gzip-compressed JSON file: ${errorMessage(error)}`);
  }
  const parsed = collectedSetSchema.safeParse(doc);
  if (!parsed.success) {
    const issues = parsed.error.issues
      .slice(0, 5)
      .map((i) => `${i.path.join(".") || "(root)"}: ${i.message}`)
      .join("; ");
    throw new Error(`${path} is not a collected set: ${issues}`);
  }
  return parsed.data as CollectedSet;
}

/** Whether the nightly run may use the set at `path`, and why not when it may not. */
export type Collection =
  | { status: "fresh"; collectedAt: string; detail: null; set: CollectedSet }
  | { status: "missing" | "invalid" | "stale"; collectedAt: string | null; detail: string; set: null };

export function loadCollection(path: string, now: Date, maxAgeHours = COLLECTED_MAX_AGE_HOURS): Collection {
  if (!existsSync(path)) return { status: "missing", collectedAt: null, detail: `no collected set at ${path}`, set: null };
  let set: CollectedSet;
  try {
    set = readCollectedSet(path);
  } catch (error) {
    return { status: "invalid", collectedAt: null, detail: errorMessage(error), set: null };
  }
  const ageHours = (now.getTime() - Date.parse(set.collectedAt)) / 3_600_000;
  if (ageHours > maxAgeHours) {
    return {
      status: "stale",
      collectedAt: set.collectedAt,
      detail: `collected ${ageHours.toFixed(1)} hours ago, more than ${maxAgeHours}`,
      set: null,
    };
  }
  return { status: "fresh", collectedAt: set.collectedAt, detail: null, set };
}

/** The key a board is stored under: system and board, so equal boards of different systems stay apart. */
export function boardKeyOf(system: Source, board: string): string {
  return `${system}\u0000${board}`;
}
