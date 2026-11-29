// Per-posting detail requests for adapters whose listing carries no description
// (SmartRecruiters, Workday). They run in parallel; the limiter keeps them to the
// host's concurrency and rate. A detail read recently is reused rather than read
// again, which keeps a nightly run to a few requests per unchanged board.

import type { HostLimiter, JsonRequest } from "./limiter.ts";
import type { AdapterContext, NormalisedPosting } from "./posting.ts";

export interface Details<T> {
  /** Each item with its detail body, or null when the source has no detail for it (404). */
  read: { item: T; detail: unknown }[];
  /**
   * The first failure other than a 404 (a bot wall, a stop, a refusal after the last
   * attempt, no response). Items whose detail failed so are left out, so a posting is
   * never stored without its description and evaluated on half its text; the board
   * then reads as incomplete.
   */
  error: string | null;
}

/** Requests each item's detail through the limiter. A 404 gives a null detail; any other failure drops the item and sets `error`. */
export async function fetchDetails<T>(
  limiter: HostLimiter,
  items: T[],
  urlOf: (item: T) => string,
  request: JsonRequest = {},
): Promise<Details<T>> {
  const results = await Promise.all(
    items.map(async (item) => ({ item, res: await limiter.json(urlOf(item), request) })),
  );
  const out: Details<T> = { read: [], error: null };
  for (const { item, res } of results) {
    if (res.ok) {
      out.read.push({ item, detail: res.body });
    } else if (res.status === 404) {
      out.read.push({ item, detail: null });
    } else {
      out.error ??= res.error;
    }
  }
  return out;
}

const DAY_MS = 86_400_000;

/**
 * The stored posting `id` as read last time, when its detail may be reused instead of
 * read again: the detail is younger than detailMaxAgeDays, the posting is still
 * listed, and the listing still shows the same title. A changed description inside
 * that window is picked up when the window ends.
 */
export function reusableDetail(ctx: AdapterContext, id: string, board: string, title: string): NormalisedPosting | null {
  if (ctx.detailMaxAgeDays <= 0) return null;
  const stored = ctx.stored(id);
  if (!stored || stored.removedAt !== null || stored.detailReadAt === undefined || stored.title !== title) return null;
  if (ctx.now.getTime() - Date.parse(stored.detailReadAt) >= ctx.detailMaxAgeDays * DAY_MS) return null;
  const { id: _, source, sourceId, company, location, description, postedAt, applyUrl, contentHash, detailReadAt } = stored;
  return { id, source, sourceId, board, company, title, location, description, postedAt, applyUrl, contentHash, detailReadAt };
}
