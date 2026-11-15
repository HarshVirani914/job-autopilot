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

/**
 * The host a board's requests go to, so discovery can read boards on different hosts
 * at once and boards on one host in turn. Unparseable boards get a host of their own;
 * their adapter reports the error without a request.
 */
export function boardHost(system: Source, board: string, apis: SourceApis): string {
  const host = (url: string): string => (URL.canParse(url) ? new URL(url).host : url);
  switch (system) {
    case "greenhouse":
      return host(apis.greenhouse);
    case "lever":
      return host(/^https:\/\/jobs\.eu\.lever\.co\//i.test(board.trim()) ? apis.lever.eu : apis.lever.us);
    case "ashby":
      return host(apis.ashby);
    case "smartrecruiters":
      return host(apis.smartrecruiters);
    case "workday": {
      if (apis.workday !== null) return host(apis.workday);
      return URL.canParse(board.trim()) ? new URL(board.trim()).host.toLowerCase() : `workday:${board}`;
    }
  }
}
