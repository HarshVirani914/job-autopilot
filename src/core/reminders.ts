// What decides when an application is due: today in the user's time zone and the days without a
// reply the settings allow. Owns reading the two; the rules that use them are the ledger's.

import { loadPipelineConfig } from "../pacing/config.ts";
import { Settings } from "../settings/store.ts";
import type { Reminders } from "./ledger.ts";

/** The reminders as set now; throws when the pipeline settings are invalid. */
export function remindersFor(dataDir: string, now: Date): Reminders {
  const settings = Settings.open(dataDir);
  try {
    const { timezone, followUpDays } = loadPipelineConfig(settings);
    // The Canadian English date form is year-month-day.
    return { today: new Intl.DateTimeFormat("en-CA", { timeZone: timezone }).format(now), followUpDays };
  } finally {
    settings.close();
  }
}
