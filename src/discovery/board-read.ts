// The context the current pipeline reads boards with, built from its run store.

import { type RunStore } from "../pipeline/store.ts";
import { titlePasses } from "./filters.ts";
import { HostLimiter } from "./limiter.ts";
import type { AdapterContext } from "./posting.ts";
import { type SearchConfig } from "./search.ts";
import type { DiscoveryConfig } from "./discover.ts";

/** The context every adapter reads a board with, built from the run's store, search.yml and limiter. */
export function adapterContext(store: RunStore, search: SearchConfig, config: DiscoveryConfig, limiter: HostLimiter, now: Date): AdapterContext {
  return {
    limiter,
    apis: config.apis,
    now,
    stored: (id: string) => store.postings.posting(id),
    detailMaxAgeDays: search.detailMaxAgeDays,
    search: {
      relevant: (title: string) => titlePasses(title, search),
      // The Bundesagentur takes 0 to 100 days.
      publishedWithinDays: Math.min(100, search.freshnessDays),
      maxPages: search.bundesagenturMaxPages,
    },
  };
}
