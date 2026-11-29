// Scraped postings: adding or updating one (merged with its twin), reading it, and marking it removed.
// RunStore delegates here.

import { type Change, type NormalisedPosting, type Posting } from "../../discovery/posting.ts";
import { type PostingRow, toPosting } from "./rows.ts";
import type { StoreCore } from "./core.ts";

/** Stored postings, merged across boards by their twin key. */
export class PostingStore {
  readonly core: StoreCore;

  constructor(core: StoreCore) {
    this.core = core;
  }

  /**
   * Stores a posting found by discovery and says how it compares with the stored
   * version. A new posting gets first seen = last seen = now, or the times `seen` gives
   * (a posting from the collected set); a known one keeps the earlier first seen and
   * the later last seen, and its fields are updated. A posting that was gone
   * from its board and is listed again counts as changed.
   *
   * A new posting whose merge key matches a listed posting already stored merges into
   * that posting's job (canonicalId). The link is kept from then on, so the job id
   * stays the same across runs.
   */
  upsertPosting(
    p: NormalisedPosting,
    mergeKey: string,
    seen?: { firstSeen: string; lastSeen: string },
  ): { posting: Posting; change: Change } {
    const prev = this.posting(p.id);
    const change: Change = !prev
      ? "new"
      : prev.contentHash !== p.contentHash || prev.removedAt !== null
        ? "changed"
        : "unchanged";
    const ts = this.core.timestamp();
    this.core.db
      .prepare(
        `INSERT INTO postings (id, source, source_id, board, company, title, location, description, posted_at, apply_url, content_hash, merge_key, first_seen, last_seen, detail_read_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT (id) DO UPDATE SET board = excluded.board, company = excluded.company, title = excluded.title,
           location = excluded.location, description = excluded.description, posted_at = excluded.posted_at,
           apply_url = excluded.apply_url, content_hash = excluded.content_hash, merge_key = excluded.merge_key,
           first_seen = min(first_seen, excluded.first_seen), last_seen = max(last_seen, excluded.last_seen),
           removed_at = NULL, detail_read_at = excluded.detail_read_at`,
      )
      .run(
        p.id,
        p.source,
        p.sourceId,
        p.board,
        p.company,
        p.title,
        p.location,
        p.description,
        p.postedAt,
        p.applyUrl,
        p.contentHash,
        mergeKey,
        seen?.firstSeen ?? ts,
        seen?.lastSeen ?? ts,
        p.detailReadAt ?? null,
      );
    if (!prev && mergeKey !== "") {
      const twin = this.core.db
        .prepare(
          `SELECT id FROM postings WHERE merge_key = ? AND id != ? AND canonical_id IS NULL AND removed_at IS NULL
           ORDER BY first_seen, id LIMIT 1`,
        )
        .get(mergeKey, p.id) as { id: string } | undefined;
      if (twin)
        this.core.db
          .prepare("UPDATE postings SET canonical_id = ? WHERE id = ?")
          .run(twin.id, p.id);
    }
    const posting = this.posting(p.id);
    if (!posting) throw new Error(`Posting ${p.id} vanished from the store.`);
    return { posting, change };
  }

  posting(id: string): Posting | undefined {
    const row = this.core.db
      .prepare("SELECT * FROM postings WHERE id = ?")
      .get(id) as PostingRow | undefined;
    return row && toPosting(row);
  }

  /**
   * Marks the listed postings of a board that a complete read of it no longer
   * returned as removed, and returns their ids.
   */
  markRemoved(source: string, board: string, seen: Set<string>): string[] {
    const rows = this.core.db
      .prepare(
        "SELECT id FROM postings WHERE source = ? AND board = ? AND removed_at IS NULL",
      )
      .all(source, board) as unknown as { id: string }[];
    const gone = rows.map((r) => r.id).filter((id) => !seen.has(id));
    const ts = this.core.timestamp();
    const mark = this.core.db.prepare(
      "UPDATE postings SET removed_at = ? WHERE id = ?",
    );
    for (const id of gone) mark.run(ts, id);
    return gone;
  }

  /** Whether every posting merged into this job is gone from its board. */
  jobRemoved(jobId: string): boolean {
    const live = this.core.db
      .prepare(
        "SELECT 1 FROM postings WHERE (id = ? OR canonical_id = ?) AND removed_at IS NULL",
      )
      .get(jobId, jobId);
    return live === undefined;
  }
}