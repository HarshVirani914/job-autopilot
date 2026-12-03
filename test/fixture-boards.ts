// The fixture boards and user files the tests read: where they are, the systems there are
// fixtures for, and the fixed clock they are written against.

import { createHash } from "node:crypto";

export const PROFILE = new URL("./fixtures/profile.yml", import.meta.url).pathname;
export const SEARCH = new URL("./fixtures/search.yml", import.meta.url).pathname;
export const TRACKER = new URL("./fixtures/tracker.yml", import.meta.url).pathname;
export const SEEDS = new URL("./fixtures/registry/seeds/", import.meta.url).pathname;
export const COMPANIES = new URL("./fixtures/registry/companies.yml", import.meta.url).pathname;
// Sunday 15 November 2026: the earliest start is 29 November (14 days' notice,
// before the cutoff day 21), and enrolment ends 31 May 2027.
export const NOW = "2026-11-15T20:00:00.000Z";

export const SYSTEMS = [
  "greenhouse",
  "lever",
  "ashby",
  "smartrecruiters",
  "workday",
  "personio",
  "recruitee",
  "join",
  "workable",
  "softgarden",
  "dvinci",
  "bundesagentur",
] as const;
export type System = (typeof SYSTEMS)[number];

/** The job id: a hash of the source and the source's own posting id (Greenhouse). */
export function expectedId(sourceId: string): string {
  return idIn("greenhouse", sourceId);
}

/** The job id for a posting of any system. */
export function idIn(system: System, sourceId: string): string {
  return `job-${createHash("sha256").update(`${system}:${sourceId}`).digest("hex").slice(0, 20)}`;
}

/** The environment variable that points each system's adapter at its fixture server. */
export const API_ENV: Record<System, [string, string]> = {
  greenhouse: ["AUTOPILOT_GREENHOUSE_API", "/v1"],
  lever: ["AUTOPILOT_LEVER_API", ""],
  ashby: ["AUTOPILOT_ASHBY_API", ""],
  smartrecruiters: ["AUTOPILOT_SMARTRECRUITERS_API", ""],
  workday: ["AUTOPILOT_WORKDAY_API", ""],
  // Each account of these has a host of its own; the fixture server takes it as a path.
  personio: ["AUTOPILOT_PERSONIO_API", "/tenant/{board}"],
  recruitee: ["AUTOPILOT_RECRUITEE_API", "/tenant/{board}"],
  softgarden: ["AUTOPILOT_SOFTGARDEN_API", "/tenant/{board}"],
  dvinci: ["AUTOPILOT_DVINCI_API", "/tenant/{board}"],
  join: ["AUTOPILOT_JOIN_API", ""],
  workable: ["AUTOPILOT_WORKABLE_API", ""],
  bundesagentur: ["AUTOPILOT_BUNDESAGENTUR_API", ""],
};
