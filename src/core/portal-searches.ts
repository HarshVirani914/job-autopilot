// The searches saved per job portal, which is what reading a portal means. Owns the list and
// its changes; it is a setting, and until the user first changes it, it is every keyword of the
// job board settings on every portal named there.

import { z } from "zod";

import { loadBoards } from "../boards/config.ts";
import { SITES } from "../pacing/config.ts";
import { Settings } from "../settings/store.ts";
import { Refusal } from "./refusal.ts";

const KEY = "search.job_boards.searches";

export const savedSearchShape = z.strictObject({
  /** The name set_search and remove_search take. */
  id: z.string(),
  site: z.enum(SITES),
  keywords: z.string(),
  location: z.string(),
  on: z.boolean(),
});
export type SavedSearch = z.infer<typeof savedSearchShape>;

const storedShape = z.array(savedSearchShape.omit({ id: true }));
type Stored = z.infer<typeof storedShape>[number];

const idOf = (s: Omit<Stored, "on">): string => `${s.site}: ${s.keywords} in ${s.location}`;

function stored(settings: Settings): Stored[] {
  if (settings.isSet(KEY)) return storedShape.parse(settings.get(KEY));
  const { sites, searches } = loadBoards(settings);
  return sites.flatMap((site) => searches.map((s) => ({ site, keywords: s.keywords, location: s.location, on: true })));
}

/** Every saved search. */
export const savedSearches = (settings: Settings): SavedSearch[] => stored(settings).map((s) => ({ id: idOf(s), ...s }));

/** The portals that have a search switched on, in the order of their first one. */
export const portalSites = (settings: Settings): Stored["site"][] => [...new Set(stored(settings).filter((s) => s.on).map((s) => s.site))];

/** Saves a search; refused when it is saved already. */
export function addSearch(settings: Settings, search: Omit<Stored, "on">, by: string): SavedSearch {
  const all = stored(settings);
  if (all.some((s) => idOf(s) === idOf(search))) throw new Refusal("That search is already saved.");
  const added = { ...search, on: true };
  settings.set(KEY, [...all, added], by);
  return { id: idOf(added), ...added };
}

/** Switches a saved search, or removes it with `on` null; refused when there is none by that name. */
export function changeSearch(settings: Settings, id: string, on: boolean | null, by: string): void {
  const all = stored(settings);
  if (!all.some((s) => idOf(s) === id)) throw new Refusal(`There is no search ${id}.`);
  settings.set(KEY, on === null ? all.filter((s) => idOf(s) !== id) : all.map((s) => (idOf(s) === id ? { ...s, on } : s)), by);
}

/** Runs `work` on the settings of a user data directory. */
export function withSettings<T>(dataDir: string, work: (settings: Settings) => T): T {
  const settings = Settings.open(dataDir);
  try {
    return work(settings);
  } finally {
    settings.close();
  }
}
