// One adapter per source system, each reading a board through the run's limiter.

import { ASHBY_API, fetchAshbyBoard } from "./ashby.ts";
import { BUNDESAGENTUR_API, fetchBundesagenturSearch } from "./bundesagentur.ts";
import { DVINCI_API, fetchDvinciBoard } from "./dvinci.ts";
import { fetchGreenhouseBoard, GREENHOUSE_API } from "./greenhouse.ts";
import { fetchJoinBoard, JOIN_API } from "./join.ts";
import { fetchLeverBoard, LEVER_API } from "./lever.ts";
import { fetchPersonioBoard, PERSONIO_API } from "./personio.ts";
import { accountBase, type AdapterContext, type BoardResult, type Source, type SourceApis } from "./posting.ts";
import { fetchRecruiteeBoard, RECRUITEE_API } from "./recruitee.ts";
import { fetchSmartRecruitersBoard, SMARTRECRUITERS_API } from "./smartrecruiters.ts";
import { fetchSoftgardenBoard, SOFTGARDEN_API } from "./softgarden.ts";
import { fetchWorkableBoard, WORKABLE_API } from "./workable.ts";
import { fetchWorkdayBoard } from "./workday.ts";

const ADAPTERS: Record<Source, (board: string, ctx: AdapterContext) => Promise<BoardResult>> = {
  greenhouse: fetchGreenhouseBoard,
  lever: fetchLeverBoard,
  ashby: fetchAshbyBoard,
  smartrecruiters: fetchSmartRecruitersBoard,
  workday: fetchWorkdayBoard,
  personio: fetchPersonioBoard,
  recruitee: fetchRecruiteeBoard,
  join: fetchJoinBoard,
  workable: fetchWorkableBoard,
  softgarden: fetchSoftgardenBoard,
  dvinci: fetchDvinciBoard,
  bundesagentur: fetchBundesagenturSearch,
};

export const DEFAULT_APIS: SourceApis = {
  greenhouse: GREENHOUSE_API,
  lever: LEVER_API,
  ashby: ASHBY_API,
  smartrecruiters: SMARTRECRUITERS_API,
  workday: null,
  personio: PERSONIO_API,
  recruitee: RECRUITEE_API,
  join: JOIN_API,
  workable: WORKABLE_API,
  softgarden: SOFTGARDEN_API,
  dvinci: DVINCI_API,
  bundesagentur: BUNDESAGENTUR_API,
};

/** Reads one board through the adapter of its system. An unparseable board gives an error result, not a throw. */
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
    case "join":
    case "workable":
    case "bundesagentur":
      return host(apis[system]);
    case "personio":
    case "recruitee":
    case "softgarden":
    case "dvinci": {
      const base = accountBase(apis[system], board);
      return base === null ? `${system}:${board}` : host(base);
    }
  }
}

/** The source API base URLs, with the environment's overrides applied (tests point them at fixture servers). Settings: see docs/reference.md. */
export function apisFromEnv(env: NodeJS.ProcessEnv): SourceApis {
  const d = DEFAULT_APIS;
  return {
    greenhouse: env["AUTOPILOT_GREENHOUSE_API"] ?? d.greenhouse,
    lever: env["AUTOPILOT_LEVER_API"] ? { us: env["AUTOPILOT_LEVER_API"], eu: env["AUTOPILOT_LEVER_API"] } : d.lever,
    ashby: env["AUTOPILOT_ASHBY_API"] ?? d.ashby,
    smartrecruiters: env["AUTOPILOT_SMARTRECRUITERS_API"] ?? d.smartrecruiters,
    workday: env["AUTOPILOT_WORKDAY_API"] ?? d.workday,
    personio: env["AUTOPILOT_PERSONIO_API"] ?? d.personio,
    recruitee: env["AUTOPILOT_RECRUITEE_API"] ?? d.recruitee,
    join: env["AUTOPILOT_JOIN_API"] ?? d.join,
    workable: env["AUTOPILOT_WORKABLE_API"] ?? d.workable,
    softgarden: env["AUTOPILOT_SOFTGARDEN_API"] ?? d.softgarden,
    dvinci: env["AUTOPILOT_DVINCI_API"] ?? d.dvinci,
    bundesagentur: env["AUTOPILOT_BUNDESAGENTUR_API"] ?? d.bundesagentur,
  };
}

/** The clock; the environment can fix it, for tests and replays. Throws when the fixed value is not an ISO timestamp. */
export function clockFromEnv(env: NodeJS.ProcessEnv): () => Date {
  const fixed = env["AUTOPILOT_NOW"];
  if (fixed === undefined) return () => new Date();
  if (Number.isNaN(Date.parse(fixed))) throw new Error(`AUTOPILOT_NOW is not an ISO timestamp: ${fixed}`);
  return () => new Date(fixed);
}
