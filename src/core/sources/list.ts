// Which sources a run reads: the company boards of the settings, the Agentur für Arbeit
// searches and every board of the collected set. Owns that list and its order.

import { boardKeyOf, type CollectedBoard, type CollectedSet } from "../../collect/set.ts";
import { boardKey, isBoardSystem, type BoardRef } from "../../discovery/registry.ts";
import type { SearchConfig } from "../../discovery/search.ts";
import { boardSource, type Board } from "./board.ts";
import { collectedSource } from "./collected.ts";
import type { Source } from "./source.ts";

export const sourceKey = (s: { system: Source["system"]; board: string }): string =>
  isBoardSystem(s.system) ? boardKey(s.system, s.board) : boardKeyOf(s.system, s.board);

/**
 * The sources of a run, each once. A board the collected set read completely is taken from
 * it; every other one the settings name is read now. The collected ones come first, since
 * there is nothing to wait for.
 */
export function runSources(search: SearchConfig, companies: BoardRef[], collected: CollectedSet | null): Source[] {
  const complete = new Map<string, CollectedBoard>();
  for (const b of collected?.boards ?? []) if (b.error === null) complete.set(sourceKey(b), b);

  const configured: Board[] = [
    ...search.sources,
    ...companies.map((c) => ({ system: c.system, board: c.board, company: c.company ?? undefined })),
    ...search.bundesagenturSearches.map((board) => ({ system: "bundesagentur" as const, board })),
  ];
  const sources = new Map<string, Source>();
  for (const b of configured) {
    const key = sourceKey(b);
    const set = complete.get(key);
    if (!sources.has(key)) sources.set(key, set ? collectedSource(set, b.company) : boardSource(b));
  }
  for (const [key, set] of complete) if (!sources.has(key)) sources.set(key, collectedSource(set, set.company ?? undefined));
  return [...sources.values()].sort((a, b) => Number(a.origin === "read") - Number(b.origin === "read"));
}
