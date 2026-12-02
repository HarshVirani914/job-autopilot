// Preflight checks for the portals the user reads, one each: `otium login` saw it signed in
// recently. A portal that fails is left out of the run; none of them refuses it.

import { loadBoards } from "../../boards/config.ts";
import { ago, readSessions, SESSION_FRESH_HOURS, sessionAgeHours } from "../../boards/session.ts";
import type { Site } from "../../boards/sites.ts";
import type { SettingsReader } from "../../settings/source.ts";
import type { Check } from "./check.ts";

/** The check of one portal. */
export function portal(site: Site): Check {
  return {
    name: `portal ${site}`,
    required: false,
    fix: `Sign in with \`otium login ${site}\`.`,
    run({ sessionsPath, now }) {
      const record = readSessions(sessionsPath)[site];
      if (!record) throw new Error("Its session was never checked.");
      const age = sessionAgeHours(record, now);
      if (record.status !== "logged-in") throw new Error(`${record.status === "checkpoint" ? "It showed a security check" : "It was signed out"} when checked ${ago(age)}.`);
      if (age > SESSION_FRESH_HOURS) throw new Error(`It was last seen signed in ${ago(age)}, too long ago to rely on.`);
    },
  };
}

/** The portals the settings name for reading. */
export const portalsIn = (settings: SettingsReader): Site[] => loadBoards(settings).sites;
