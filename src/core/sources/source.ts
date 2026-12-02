// A source as sourcing sees it: one board, or one search, that can be read for postings.
// Owns the interface and the shape of what a read gives; each implementation is a file of its
// own and is held to test/core-sources.test.ts.

import { z } from "zod";

import { SOURCES, type AdapterContext, type BoardResult, type NormalisedPosting } from "../../discovery/posting.ts";

const postingShape = z.strictObject({
  id: z.string().min(1),
  source: z.enum(SOURCES),
  sourceId: z.string(),
  board: z.string(),
  company: z.string(),
  title: z.string(),
  location: z.string(),
  description: z.string(),
  postedAt: z.string().nullable(),
  applyUrl: z.string(),
  contentHash: z.string(),
  detailReadAt: z.string().optional(),
  /** Given by a source that saw the posting before this read. */
  firstSeen: z.string().optional(),
  lastSeen: z.string().optional(),
});
/** A posting as a source gives it. */
export type SourcedPosting = NormalisedPosting & { firstSeen?: string; lastSeen?: string };

export const sourceReadShape = z.strictObject({
  board: z.string(),
  postings: z.array(postingShape),
  /** Entries that could not be read as a posting, and why. */
  rejected: z.array(z.strictObject({ entry: z.string(), reason: z.string() })),
  /** Why the source could not be read completely; the postings read before are still given. */
  error: z.string().nullable(),
});
/** What a read of a source gives; sourceReadShape is what every implementation is held to. */
type SourceRead = Omit<BoardResult, "postings"> & { postings: SourcedPosting[] };

export interface Source {
  system: (typeof SOURCES)[number];
  board: string;
  /** `collected`: taken from the collected set, with nothing fetched. */
  origin: "collected" | "read";
  /** Reads the source. A source that cannot be read answers with an error, not a throw. */
  read(context: AdapterContext): Promise<SourceRead>;
}
