// A source taken from the collected set: a board the scheduled collection read completely,
// with the times it first and last saw each posting. Owns no reading of the set file.

import type { CollectedBoard } from "../../collect/set.ts";
import { withCompany } from "../../discovery/parallel.ts";
import type { Source } from "./source.ts";

export function collectedSource({ system, board, error, rejected, postings }: CollectedBoard, company?: string): Source {
  return { system, board, origin: "collected", read: async () => withCompany({ board, postings, rejected, error }, company) };
}
