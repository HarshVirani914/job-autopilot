// One adapter per source system, each reading a board through the run's limiter.

import { ASHBY_API, fetchAshbyBoard } from "./ashby.ts";
import { fetchGreenhouseBoard, GREENHOUSE_API } from "./greenhouse.ts";
import { fetchLeverBoard, LEVER_API } from "./lever.ts";
import type { AdapterContext, BoardResult, Source, SourceApis } from "./posting.ts";
import { fetchSmartRecruitersBoard, SMARTRECRUITERS_API } from "./smartrecruiters.ts";
import { fetchWorkdayBoard } from "./workday.ts";

const ADAPTERS: Record<Source, (board: string, ctx: AdapterContext) => Promise<BoardResult>> = {
  greenhouse: fetchGreenhouseBoard,
  lever: fetchLeverBoard,
  ashby: fetchAshbyBoard,
  smartrecruiters: fetchSmartRecruitersBoard,
  workday: fetchWorkdayBoard,
};

export const DEFAULT_APIS: SourceApis = {
  greenhouse: GREENHOUSE_API,
  lever: LEVER_API,
  ashby: ASHBY_API,
  smartrecruiters: SMARTRECRUITERS_API,
  workday: null,
};

export function fetchBoard(system: Source, board: string, ctx: AdapterContext): Promise<BoardResult> {
  return ADAPTERS[system](board, ctx);
}
