// Helpers for reading boards: the adapter context, the company override, and parallel fetching grouped by host.

import { type RunStore } from "../pipeline/store.ts";
import { titlePasses } from "./filters.ts";
import { HostLimiter } from "./limiter.ts";
import { contentHash, type AdapterContext, type BoardResult } from "./posting.ts";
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

/** Overrides the company the source gave with the one search.yml names for the board. */
export function withCompany(read: BoardResult, company: string | undefined): BoardResult {
  if (company === undefined) return read;
  return {
    ...read,
    postings: read.postings.map((p) => {
      const fields = { company, title: p.title, location: p.location, description: p.description };
      return { ...p, company, contentHash: contentHash(fields) };
    }),
  };
}

/**
 * Starts `fetch` for every item, grouped by key: up to `parallel` groups at a time,
 * the items of a group one after another in their given order. halt() starts no
 * further fetches; those running finish and are dropped.
 */
export function fetchInParallel<T, R>(
  items: T[],
  parallel: number,
  keyOf: (item: T) => string,
  fetch: (item: T) => Promise<R>,
): { results: Promise<R>[]; halt: () => void } {
  const pending = items.map(() => Promise.withResolvers<R>());
  // Results nobody awaits after a halt must not surface as unhandled rejections.
  for (const p of pending) p.promise.catch(() => undefined);
  const groups = new Map<string, number[]>();
  for (const [i, item] of items.entries()) {
    const key = keyOf(item);
    groups.set(key, [...(groups.get(key) ?? []), i]);
  }
  const queue = [...groups.values()];
  let halted = false;
  const worker = async (): Promise<void> => {
    for (let group = queue.shift(); group !== undefined && !halted; group = queue.shift()) {
      for (const i of group) {
        if (halted) return;
        const item = items[i] as T;
        await fetch(item).then(pending[i]?.resolve, pending[i]?.reject);
      }
    }
  };
  void Promise.all(Array.from({ length: Math.min(parallel, queue.length) }, worker));
  return {
    results: pending.map((p) => p.promise),
    halt: () => {
      halted = true;
    },
  };
}
