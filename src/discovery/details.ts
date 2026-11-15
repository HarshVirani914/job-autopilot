// Per-posting detail requests for adapters whose listing carries no description
// (SmartRecruiters, Workday). They run in parallel; the limiter keeps them to the
// host's concurrency and rate.

import type { HostLimiter, JsonRequest } from "./limiter.ts";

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
