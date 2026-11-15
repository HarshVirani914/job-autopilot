// The single job shape every discovery adapter normalises into
// (docs/spec/job-autopilot-v1.md, "Discovery adapters").

import { createHash } from "node:crypto";

export const SOURCES = ["greenhouse"] as const;
export type Source = (typeof SOURCES)[number];

/** A posting as an adapter returns it, before the store adds first seen and last seen. */
export interface NormalisedPosting {
  /** Stable id: a hash of the source and the source's own posting id. */
  id: string;
  source: Source;
  /** The source's own id for the posting (Greenhouse: the job id). */
  sourceId: string;
  /** The board or feed the posting was read from (Greenhouse: the board token). */
  board: string;
  company: string;
  title: string;
  location: string;
  /** Plain text, tags stripped. */
  description: string;
  /** ISO timestamp, or null when the source gives none. */
  postedAt: string | null;
  applyUrl: string;
  /** Hash of the fields that matter to Harsh, so a changed posting can be detected. */
  contentHash: string;
}

/** A stored posting: the normalised posting plus when discovery first and last saw it. */
export interface Posting extends NormalisedPosting {
  firstSeen: string;
  lastSeen: string;
  /** Normalised company, title and city; postings sharing it are one job (spec 17a). */
  mergeKey: string;
  /** The posting whose job this one merged into, or null when it is its own job. */
  canonicalId: string | null;
  /** When discovery found the posting gone from its board, or null while it is listed. */
  removedAt: string | null;
}

/** How a posting compares with what the store held before this read. */
export type Change = "new" | "changed" | "unchanged";

export function stableId(source: Source, sourceId: string): string {
  return `job-${sha256(`${source}:${sourceId}`).slice(0, 20)}`;
}

export function contentHash(p: Pick<NormalisedPosting, "company" | "title" | "location" | "description">): string {
  return sha256([p.company, p.title, p.location, p.description].map((s) => s.trim()).join("\u0000"));
}

function sha256(text: string): string {
  return createHash("sha256").update(text).digest("hex");
}
