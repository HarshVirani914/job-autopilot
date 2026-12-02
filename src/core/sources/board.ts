// A source read now through its adapter: a company board on an applicant tracking system, or
// one search of the Agentur für Arbeit. Owns calling the adapter; the parsing is the adapter's.

import { fetchBoard } from "../../discovery/adapters.ts";
import { withCompany } from "../../discovery/parallel.ts";
import type { Source as System } from "../../discovery/posting.ts";
import type { Source } from "./source.ts";

export interface Board {
  system: System;
  board: string;
  /** The company's name where the source gives only the board's. */
  company?: string | undefined;
}

export function boardSource({ system, board, company }: Board): Source {
  return { system, board, origin: "read", read: async (context) => withCompany(await fetchBoard(system, board, context), company) };
}
