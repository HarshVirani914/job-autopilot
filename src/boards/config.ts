// Reads the job_boards section of search.yml: which boards the logged-in browser reads
// and what it searches for there. A search.yml without the section reads no board.

import { z } from "zod";

import { SearchConfigError } from "../discovery/search.ts";
import { SITES, type BoardSearch, type Site } from "./sites.ts";
import { readDocument, type ConfigSource } from "../settings/source.ts";
import { errorMessage } from "../util/error.ts";

/** The boards to read and the searches to run on each. */
export interface BoardsConfig {
  /** The boards to read, in the order given. */
  sites: Site[];
  searches: BoardSearch[];
}

const schema = z.object({
  job_boards: z
    .object({
      sites: z.array(z.enum(SITES)).default([...SITES]),
      keywords: z.array(z.string().trim().min(1)).min(1),
      location: z.string().trim().min(1).default("Deutschland"),
      posted_within_days: z.number().int().min(1).max(30).default(7),
    })
    .optional(),
});

/** Reads job_boards from the search settings (or a search.yml); an absent section reads no board. Throws SearchConfigError on a bad file. */
export function loadBoards(source: ConfigSource): BoardsConfig {
  let read: { doc: unknown; where: string };
  try {
    read = readDocument(source, "search", "search config");
  } catch (error) {
    throw new SearchConfigError(`Cannot read the search config ${String(source)}: ${errorMessage(error)}`);
  }
  return parseBoards(read.doc, read.where);
}

/** Validates the job_boards of a search document as loadBoards does. */
export function parseBoards(doc: unknown, where: string): BoardsConfig {
  const parsed = schema.safeParse(doc ?? {});
  if (!parsed.success) {
    const issues = parsed.error.issues.map((i) => `${i.path.join(".") || "(root)"}: ${i.message}`).join("; ");
    throw new SearchConfigError(`The ${where} is invalid: ${issues}`);
  }
  const b = parsed.data.job_boards;
  if (b === undefined) return { sites: [], searches: [] };
  return {
    sites: [...new Set(b.sites)],
    searches: [...new Set(b.keywords)].map((keywords) => ({ keywords, location: b.location, postedWithinDays: b.posted_within_days })),
  };
}
